import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConversationMemory } from '../src/server/memory';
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
    assert.equal(url, 'http://127.0.0.1:11434/api/chat');
    assert.equal(init?.redirect, 'error');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, 'qwen2.5:3b');
    assert.equal(body.stream, false);
    assert.deepEqual(body.messages.at(-1), { role: 'user', content: 'Hello' });
    return new Response(JSON.stringify({ message: { content: ' Local answer. ' } }));
  };
  assert.equal(await askOllama('Hello', [], mock), 'Local answer.');
});

test('memory is opt-in, persisted across restarts, authenticated and erasable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-memory-'));
  const file = join(dir, 'history.json');
  const headers = { authorization: 'Bearer ' + token };
  let app = await buildCore(token, async (q, history) => 'Previous messages: ' + (history?.length ?? 0), new ConversationMemory(file));
  const ask = (question: string, remember?: boolean) => app.inject({ method: 'POST', url: '/v1/ask', headers, payload: { question, remember } });
  try {
    assert.equal((await ask('Private question')).json().text, 'Previous messages: 0');
    assert.equal((await app.inject({ url: '/v1/memory', headers })).json().messages, 0);
    assert.equal((await ask('Remember Nexora', true)).json().text, 'Previous messages: 0');
    await app.close();
    app = await buildCore(token, async (q, history) => 'Previous messages: ' + (history?.length ?? 0), new ConversationMemory(file));
    assert.equal((await ask('Follow up', true)).json().text, 'Previous messages: 2');
    assert.equal((await ask('Private again')).json().text, 'Previous messages: 0');
    assert.equal((await app.inject('/v1/memory')).statusCode, 401);
    assert.equal((await app.inject({ method: 'DELETE', url: '/v1/memory', headers })).json().cleared, true);
    assert.equal((await app.inject({ url: '/v1/memory', headers })).json().messages, 0);
  } finally { await app.close(); rmSync(dir, { recursive: true, force: true }); }
});
test('memory unavailable by default', async () => {
  const app = await buildCore(token, async () => 'unused');
  try {
    const result = await app.inject({ method: 'POST', url: '/v1/ask', headers: { authorization: 'Bearer ' + token }, payload: { question: 'hello', remember: true } });
    assert.equal(result.statusCode, 403);
  } finally { await app.close(); }
});

test('planner authenticates and returns draft only', async () => {
  let calls = 0;
  const app = await buildCore(token, async () => 'unused', undefined, async () => {
    calls++;
    return { executionEnabled: true, steps: [{title: 'Review', description: 'Read requirements', successCriteria: 'Requirements listed', status: 'complete', command: 'not executed'}] };
  });
  try {
    const req = { method: 'POST' as const, url: '/v1/plan', payload: {goal: 'Study project'} };
    assert.equal((await app.inject(req)).statusCode, 401);
    assert.equal(calls, 0);
    const headers = { authorization: 'Bearer ' + token };
    const result = await app.inject({...req, headers});
    assert.equal(result.statusCode, 200);
    assert.deepEqual(result.json().plan, {goal: 'Study project', status: 'draft', executionEnabled: false, steps: [{id: 1, title: 'Review', description: 'Read requirements', successCriteria: 'Requirements listed', status: 'pending'}]});
    assert.equal((await app.inject({...req, headers, payload: {goal: ''}})).statusCode, 400);
    assert.equal(calls, 1);
  } finally { await app.close(); }
});
test('planner rejects invalid model output', async () => {
  const app = await buildCore(token, async () => 'unused', undefined, async () => ({steps: []}));
  try {
    const result = await app.inject({method: 'POST', url: '/v1/plan', headers: {authorization: 'Bearer ' + token}, payload: {goal: 'Study'}});
    assert.equal(result.statusCode, 503);
    assert.equal(result.json().plan, undefined);
  } finally { await app.close(); }
});
test('planner uses structured local Ollama request', async () => {
  const { planWithOllama, validatePlan } = await import('../src/server/planner');
  const mock: typeof fetch = async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:11434/api/chat');
    assert.equal(init?.redirect, 'error');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, 'qwen2.5:3b');
    assert.equal(body.format.type, 'object');
    return new Response(JSON.stringify({message: {content: JSON.stringify({steps: [{title: 'Read', description: 'Read notes', successCriteria: 'Notes reviewed'}]})}}));
  };
  const plan = validatePlan(await planWithOllama('Study', mock), 'Study');
  assert.equal(plan.steps.length, 1);
  assert.equal(plan.executionEnabled, false);
});

test('persistent task lifecycle enforces explicit manual transitions', async () => {
  const { TaskStore } = await import('../src/server/tasks');
  const dir = mkdtempSync(join(tmpdir(),'jarvis-tasks-'));
  const file = join(dir,'tasks.json');
  const headers = {authorization:'Bearer '+token};
  let app = await buildCore(token, undefined, undefined, undefined, new TaskStore(file));
  const payload = {goal:'Test Nexora',executionEnabled:true,status:'completed',steps:[
    {title:'Review',description:'Review requirements',successCriteria:'Requirements checked',status:'completed'},
    {title:'Verify',description:'Verify results',successCriteria:'Results recorded'}
  ]};
  try {
    assert.equal((await app.inject('/v1/tasks')).statusCode,401);
    const req = {method:'POST' as const,url:'/v1/tasks',headers,payload};
    const saved = await app.inject(req);
    assert.equal(saved.statusCode,201);
    let task = saved.json();
    assert.equal(task.status,'draft');
    assert.equal(task.executionEnabled,false);
    assert.equal(task.steps[0].status,'pending');
    const url = '/v1/tasks/'+task.id+'/transition';
    const change = (action:string, expectedVersion:number,stepId?:number) => app.inject({method:'POST',url,headers,payload:{action,expectedVersion,stepId}});
    assert.equal((await change('start',1)).statusCode,409);
    task = (await change('approve',1)).json();
    assert.equal(task.status,'approved');
    assert.equal((await change('start',1)).statusCode,409);
    task = (await change('start',2)).json();
    assert.equal(task.status,'in_progress');
    assert.equal((await change('complete-step',3,2)).statusCode,409);
    task = (await change('complete-step',3,1)).json();
    assert.equal(task.steps[0].status,'completed');
    await app.close();
    app = await buildCore(token,undefined,undefined,undefined,new TaskStore(file));
    assert.equal((await app.inject({url:'/v1/tasks/'+task.id,headers})).json().version,4);
    task = (await change('complete-step',4,2)).json();
    assert.equal(task.status,'completed');
    assert.equal(task.completionSource,'manual');
    assert.equal((await change('cancel',5)).statusCode,409);
    assert.equal((await app.inject({method:'DELETE',url:'/v1/tasks/'+task.id+'?version=5',headers})).json().removed,true);
    assert.equal((await app.inject({url:'/v1/tasks',headers})).json().tasks.length,0);
  } finally { await app.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('capabilities require authentication and expose only fixed read-only diagnostics', async () => {
  const app = await buildCore(token);
  const headers = {authorization:'Bearer '+token};
  try {
    assert.equal((await app.inject('/v1/capabilities')).statusCode,401);
    const listing = await app.inject({url:'/v1/capabilities',headers});
    assert.equal(listing.statusCode,200);
    assert.equal(listing.json().nativeExecution,false);
    const read = (id:string) => app.inject({method:'POST',url:'/v1/capabilities/read',headers,payload:{id}});
    const resources = await read('system.resources');
    assert.equal(resources.statusCode,200);
    assert.ok(resources.json().result.cpuCores >= 1);
    assert.equal(typeof resources.json().result.freeMemoryGiB,'number');
    assert.equal((await read('system.platform')).statusCode,200);
    assert.equal((await read('system.clock')).statusCode,200);
    assert.equal((await read('apps.launch')).statusCode,403);
    assert.equal((await read('files.manage')).statusCode,403);
    assert.equal((await read('unknown')).statusCode,403);
    assert.equal((await app.inject({method:'POST',url:'/v1/capabilities/read',payload:{id:'system.clock'}})).statusCode,401);
  } finally {await app.close();}
});

test('application launch is opt-in, allowlisted and requires single-use confirmation', async () => {
  const {AppLauncher}=await import('../src/server/app-launcher');
  let now=10000; const launched:string[]=[];
  const launcher=new AppLauncher(true,async id=>{launched.push(id);},()=>now);
  const app=await buildCore(token,undefined,undefined,undefined,undefined,launcher);
  const headers={authorization:'Bearer '+token};
  const post=(path:string,payload:object)=>app.inject({method:'POST',url:'/v1/apps/'+path,headers,payload});
  try {
    assert.equal((await app.inject('/v1/apps')).statusCode,401);
    assert.equal((await post('prepare',{appId:'unknown'})).statusCode,403);
    assert.equal((await post('confirm',{approved:true,ticketId:'invalid'})).statusCode,403);
    const first=(await post('prepare',{appId:'notepad'})).json();
    assert.equal(launched.length,0);
    assert.equal((await post('confirm',{ticketId:first.ticketId,approved:false})).statusCode,403);
    assert.equal((await post('confirm',{ticketId:first.ticketId,approved:true})).statusCode,200);
    assert.deepEqual(launched,['notepad']);
    assert.equal((await post('confirm',{ticketId:first.ticketId,approved:true})).statusCode,403);
    const second=(await post('prepare',{appId:'calculator'})).json();
    now+=31000;
    assert.equal((await post('confirm',{ticketId:second.ticketId,approved:true})).statusCode,403);
    const third=(await post('prepare',{appId:'calculator'})).json();
    assert.equal((await post('cancel',{ticketId:third.ticketId})).json().cancelled,true);
    assert.equal((await post('confirm',{ticketId:third.ticketId,approved:true})).statusCode,403);
    assert.equal(launched.length,1);
    assert.equal((await app.inject({url:'/v1/apps',headers})).json().recent.length,1);
  } finally {await app.close();}
});
test('application launch is disabled by default',async()=>{
  const app=await buildCore(token);
  const headers={authorization:'Bearer '+token};
  try {
    assert.equal((await app.inject({url:'/v1/apps',headers})).json().enabled,false);
    assert.equal((await app.inject({method:'POST',url:'/v1/apps/prepare',headers,payload:{appId:'notepad'}})).statusCode,403);
  } finally {await app.close();}
});

test('launcher rate limit and absent ticket cancellation',async()=>{
  const {AppLauncher}=await import('../src/server/app-launcher');
  let count=0;
  const launcher=new AppLauncher(true,async()=>{count++;},()=>1000);
  assert.equal(launcher.cancel(undefined),false);
  for(let i=0;i<3;i++){
    const ticket=launcher.prepare('notepad')!;
    assert.equal((await launcher.confirm(ticket.ticketId,true)).status,'requested');
  }
  const extra=launcher.prepare('notepad')!;
  assert.equal((await launcher.confirm(extra.ticketId,true)).status,'busy');
  assert.equal(count,3);
});
