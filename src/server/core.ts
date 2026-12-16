import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { timingSafeEqual } from 'node:crypto';
import os from 'node:os';
import { askOllama, type AskModel } from './ollama';

export const allowedOrigins = new Set([
  'http://localhost:3010',
  'http://127.0.0.1:3010',
]);

type Packet = { status: string; protocol?: string; text?: string; action?: string; metrics?: Record<string, unknown> };

export function metrics() {
  return {
    freeMemoryGiB: Number((os.freemem() / 1024 ** 3).toFixed(2)),
    totalMemoryGiB: Number((os.totalmem() / 1024 ** 3).toFixed(2)),
    cpuCores: os.cpus().length,
    uptimeSeconds: Math.floor(os.uptime()),
    platform: os.platform(),
  };
}

export function commandReply(command: string): Packet {
  const normalized = command.trim().toLowerCase().replace(/[.!?]+$/, '');
  if (['status', 'system status', 'check system status', 'system', 'system information'].includes(normalized)) {
    const m = metrics();
    return { status: 'SUCCESS', action: 'SYSTEM_READOUT', text: 'System online. ' + m.cpuCores + ' CPU cores; ' + m.freeMemoryGiB + ' of ' + m.totalMemoryGiB + ' GiB memory available.' };
  }
  if (['time', 'what time is it', 'current time'].includes(normalized)) {
    return { status: 'SUCCESS', action: 'TIME', text: 'Local time: ' + new Date().toLocaleTimeString() };
  }
  if (['help', 'what can you do', 'commands'].includes(normalized)) {
    return { status: 'SUCCESS', action: 'HELP', text: 'Available commands: system status, current time, help, and ask followed by a question. Native actions are disabled in this recovery release.' };
  }
  return { status: 'DENIED', action: 'NONE', text: 'This command is not enabled. Try help. No operating system action was performed.' };
}

export async function buildCore(token: string, askModel: AskModel = askOllama) {
  if (!/^[a-f0-9]{64}$/i.test(token)) throw new Error('JARVIS_TOKEN must be 64 hexadecimal characters.');
  const secret = Buffer.from(token, 'hex');
  const app = Fastify({ logger: false, disableRequestLogging: true });
  await app.register(websocket, { options: { maxPayload: 4096, perMessageDeflate: false } });
  let clients = 0;
  let modelBusy = false;
  async function ask(question: string): Promise<Packet> {
    if (modelBusy) return { status: 'BUSY', action: 'NONE', text: 'Local AI is busy. Try again after the current response.' };
    if (!question.trim() || question.length > 1000) return { status: 'DENIED', action: 'NONE', text: 'Provide a question of 1–1000 characters.' };
    modelBusy = true;
    try {
      return { status: 'SUCCESS', action: 'AI_RESPONSE', text: await askModel(question.trim()) };
    } catch {
      return { status: 'ERROR', action: 'NONE', text: 'Local AI unavailable. Check Ollama and the qwen2.5:3b model.' };
    } finally { modelBusy = false; }
  }
  app.post<{Body: {question?: unknown}}>('/v1/ask', { bodyLimit: 8192 }, async (request, reply) => {
    const origin = request.headers.origin;
    if (origin && !allowedOrigins.has(origin)) return reply.code(403).send({ error: 'Forbidden origin' });
    const match = /^Bearer ([a-f0-9]{64})$/i.exec(request.headers.authorization || '');
    if (!match || !timingSafeEqual(Buffer.from(match[1]!, 'hex'), secret)) return reply.code(401).send({ error: 'Unauthorized' });
    const question = request.body?.question;
    if (typeof question !== 'string' || !question.trim() || question.length > 1000) return reply.code(400).send({ error: 'Invalid question' });
    const result = await ask(question);
    return reply.code(result.status === 'BUSY' ? 429 : result.status === 'ERROR' ? 503 : 200).send(result);
  });
  app.get('/health', async () => ({ status: 'ok', service: 'nexora-jarvis', mode: 'read-only' }));
  app.get('/jarvis-core', {
    websocket: true,
    preValidation: async (request, reply) => {
      if (!allowedOrigins.has(request.headers.origin ?? '')) return reply.code(403).send({ error: 'Forbidden origin' });
      if (clients >= 8) return reply.code(429).send({ error: 'Too many connections' });
    },
  }, (socket) => {
    clients++;
    let authenticated = false;
    let telemetry: ReturnType<typeof setInterval> | undefined;
    let commands = 0;
    let windowStart = Date.now();
    const send = (packet: Packet) => {
      if (socket.readyState === 1) socket.send(JSON.stringify(packet));
    };
    const timeout = setTimeout(() => socket.close(1008, 'Authentication required'), 5000);
    socket.on('error', () => socket.close());
    socket.on('close', () => {
      clearTimeout(timeout);
      if (telemetry) clearInterval(telemetry);
      clients--;
    });
    send({ status: 'AUTH_REQUIRED', protocol: 'nexora-local-v1' });
    socket.on('message', async (raw, binary) => {
      if (binary) { socket.close(1003, 'Text only'); return; }
      let packet: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(raw.toString());
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid packet');
        packet = parsed as Record<string, unknown>;
      } catch {
        socket.close(1008, 'Invalid message'); return;
      }
      if (!authenticated) {
        const value = packet.token;
        if (packet.type !== 'auth' || typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value) ||
          !timingSafeEqual(Buffer.from(value, 'hex'), secret)) {
          socket.close(1008, 'Authentication failed'); return;
        }
        authenticated = true;
        clearTimeout(timeout);
        send({ status: 'READY', protocol: 'nexora-local-v1', action: 'STANDBY', text: 'Authenticated local JARVIS core online. Read-only mode.' });
        send({ status: 'TELEMETRY', metrics: metrics() });
        telemetry = setInterval(() => send({ status: 'TELEMETRY', metrics: metrics() }), 4000);
        return;
      }
      if (Date.now() - windowStart >= 10000) { windowStart = Date.now(); commands = 0; }
      if (++commands > 10) { socket.close(1008, 'Rate limit'); return; }
      if (typeof packet.command !== 'string' || !packet.command.trim() || packet.command.length > 500) {
        send({ status: 'DENIED', text: 'Invalid command.', action: 'NONE' }); return;
      }
      const command = packet.command.trim();
      if (/^ask\s+/i.test(command)) {
        send(await ask(command.replace(/^ask\s+/i, '')));
        return;
      }
      send(commandReply(command));
    });
  });
  return app;
}
