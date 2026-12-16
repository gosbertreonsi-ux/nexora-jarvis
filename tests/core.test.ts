import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';
import { buildCore, commandReply } from '../src/server/core';

const token = 'a'.repeat(64);
test('rejects weak token', async () => {
  await assert.rejects(buildCore('weak'));
});
test('commands are read-only and unknown actions denied', () => {
  assert.equal(commandReply('system status').status, 'SUCCESS');
  assert.equal(commandReply('help').status, 'SUCCESS');
  assert.equal(commandReply('open chrome').status, 'DENIED');
  assert.equal(commandReply('unlock vault').status, 'DENIED');
  assert.equal(commandReply('delete files').status, 'DENIED');
});
test('origin, authentication and command protocol', { timeout: 15000 }, async () => {
  const app = await buildCore(token);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'ws://127.0.0.1:' + address.port + '/jarvis-core';
  const open = async (origin: string) => {
    const s = new WebSocket(url, { origin });
    await once(s, 'open');
    return s;
  };
  try {
    assert.equal((await app.inject('/health')).statusCode, 200);
    const wrongOrigin = new WebSocket(url, { origin: 'https://example.com' });
    await assert.rejects(once(wrongOrigin, 'open'));
    const unauth = await open('http://localhost:3010');
    const closed = once(unauth, 'close');
    unauth.send(JSON.stringify({ command: 'system status' }));
    assert.equal((await closed)[0], 1008);
    const badToken = await open('http://localhost:3010');
    const badClosed = once(badToken, 'close');
    badToken.send(JSON.stringify({ type: 'auth', token: 'b'.repeat(64) }));
    assert.equal((await badClosed)[0], 1008);
    const socket = await open('http://localhost:3010');
    const messages: Record<string, unknown>[] = [];
    socket.on('message', raw => {
      const p = JSON.parse(raw.toString());
      messages.push(p);
      if (p.status === 'READY') socket.send(JSON.stringify({ command: 'system status' }));
      if (p.status === 'SUCCESS') socket.close();
    });
    socket.send(JSON.stringify({ type: 'auth', token }));
    await once(socket, 'close');
    assert.ok(messages.some(p => p.status === 'READY'));
    assert.ok(messages.some(p => p.status === 'TELEMETRY'));
    assert.ok(messages.some(p => p.action === 'SYSTEM_READOUT'));
  } finally {
    for (const s of app.websocketServer.clients) s.terminate();
    await app.close();
  }
});

test('AI API requires token and returns only model text', async () => {
  let calls = 0;
  const app = await buildCore(token, async q => { calls++; return 'Answer: ' + q; });
  try {
    const request = { method: 'POST' as const, url: '/v1/ask', payload: { question: 'Hello' } };
    assert.equal((await app.inject(request)).statusCode, 401);
    assert.equal((await app.inject({ ...request, headers: { authorization: 'Bearer ' + token, origin: 'https://example.com' } })).statusCode, 403);
    assert.equal(calls, 0);
    const response = await app.inject({ ...request, headers: { authorization: 'Bearer ' + token } });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().text, 'Answer: Hello');
    assert.equal(calls, 1);
  } finally { await app.close(); }
});
test('AI failure is reported without pretending success', async () => {
  const app = await buildCore(token, async () => { throw new Error('offline'); });
  try {
    const response = await app.inject({ method: 'POST', url: '/v1/ask', headers: { authorization: 'Bearer ' + token }, payload: {question: 'Hello'} });
    assert.equal(response.statusCode, 503);
    assert.equal(response.json().status, 'ERROR');
  } finally { await app.close(); }
});
test('Ollama adapter uses only the fixed local endpoint and model', async () => {
  const { askOllama } = await import('../src/server/ollama');
  const mock: typeof fetch = async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:11434/api/generate');
    assert.equal(init?.redirect, 'error');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, 'qwen2.5:3b');
    assert.equal(body.stream, false);
    assert.equal(body.prompt, 'Hello');
    return new Response(JSON.stringify({ response: ' Local answer. ' }));
  };
  assert.equal(await askOllama('Hello', mock), 'Local answer.');
});
