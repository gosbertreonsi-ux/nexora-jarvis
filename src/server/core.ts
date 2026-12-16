import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { timingSafeEqual } from 'node:crypto';
import os from 'node:os';
import { askOllama, type AskModel } from './ollama';
import { ConversationMemory } from './memory';
import { planWithOllama, validatePlan, type Plan, type PlanModel } from './planner';

export const allowedOrigins = new Set([
  'http://localhost:3010',
  'http://127.0.0.1:3010',
]);

type Packet = { status: string; protocol?: string; text?: string; action?: string; metrics?: Record<string, unknown>; plan?: Plan };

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
    return { status: 'SUCCESS', action: 'HELP', text: 'Available commands: system status, current time, help, ask followed by a question, and plan followed by a goal. Native actions are disabled in this recovery release.' };
  }
  return { status: 'DENIED', action: 'NONE', text: 'This command is not enabled. Try help. No operating system action was performed.' };
}

export async function buildCore(token: string, askModel: AskModel = askOllama, memory?: ConversationMemory, planModel: PlanModel = planWithOllama) {
  if (!/^[a-f0-9]{64}$/i.test(token)) throw new Error('JARVIS_TOKEN must be 64 hexadecimal characters.');
  const secret = Buffer.from(token, 'hex');
  const app = Fastify({ logger: false, disableRequestLogging: true });
  await app.register(websocket, { options: { maxPayload: 4096, perMessageDeflate: false } });
  let clients = 0;
  let modelBusy = false;
  async function ask(question: string, remember = false): Promise<Packet> {
    if (modelBusy) return { status: 'BUSY', action: 'NONE', text: 'Local AI is busy. Try again after the current response.' };
    if (!question.trim() || question.length > 1000) return { status: 'DENIED', action: 'NONE', text: 'Provide a question of 1–1000 characters.' };
    if (remember && !memory) return { status: 'DENIED', action: 'NONE', text: 'Persistent memory is disabled.' };
    modelBusy = true;
    try {
      const history = remember ? memory!.read() : [];
      const text = await askModel(question.trim(), history);
      if (remember) memory!.append(history, question.trim(), text);
      return { status: 'SUCCESS', action: 'AI_RESPONSE', text };
    } catch {
      return { status: 'ERROR', action: 'NONE', text: 'Local AI or memory storage unavailable. Check Ollama and the local memory configuration.' };
    } finally { modelBusy = false; }
  }
  app.post<{Body: {question?: unknown; remember?: unknown}}>('/v1/ask', { bodyLimit: 8192 }, async (request, reply) => {
    const origin = request.headers.origin;
    if (origin && !allowedOrigins.has(origin)) return reply.code(403).send({ error: 'Forbidden origin' });
    const match = /^Bearer ([a-f0-9]{64})$/i.exec(request.headers.authorization || '');
    if (!match || !timingSafeEqual(Buffer.from(match[1]!, 'hex'), secret)) return reply.code(401).send({ error: 'Unauthorized' });
    const question = request.body?.question;
    if (typeof question !== 'string' || !question.trim() || question.length > 1000) return reply.code(400).send({ error: 'Invalid question' });
    if (request.body.remember !== undefined && typeof request.body.remember !== 'boolean') return reply.code(400).send({ error: 'Invalid remember flag' });
    const result = await ask(question, request.body.remember === true);
    return reply.code(result.status === 'BUSY' ? 429 : result.status === 'ERROR' ? 503 : result.status === 'DENIED' ? 403 : 200).send(result);
  });
  function canManageMemory(request: { headers: { origin?: string; authorization?: string } }) {
    const origin = request.headers.origin;
    const match = /^Bearer ([a-f0-9]{64})$/i.exec(request.headers.authorization || '');
    return (!origin || allowedOrigins.has(origin)) && !!match && timingSafeEqual(Buffer.from(match[1]!, 'hex'), secret);
  }
  async function plan(goal: string): Promise<Packet> {
    if (modelBusy) return { status: 'BUSY', action: 'NONE', text: 'Local AI is busy.' };
    if (!goal.trim() || goal.length > 1000) return { status: 'DENIED', action: 'NONE', text: 'Provide a goal of 1–1000 characters.' };
    modelBusy = true;
    try {
      const result = validatePlan(await planModel(goal.trim()), goal.trim());
      return { status: 'SUCCESS', action: 'PLAN_DRAFT', text: 'Draft plan created for your review. No tasks were executed.', plan: result };
    } catch {
      return { status: 'ERROR', action: 'NONE', text: 'Local planner unavailable or returned an invalid plan. No tasks were executed.' };
    } finally { modelBusy = false; }
  }
  app.post<{Body: {goal?: unknown}}>('/v1/plan', { bodyLimit: 8192 }, async (request, reply) => {
    if (!canManageMemory(request)) return reply.code(401).send({ error: 'Unauthorized' });
    const goal = request.body?.goal;
    if (typeof goal !== 'string' || !goal.trim() || goal.length > 1000) return reply.code(400).send({ error: 'Invalid goal' });
    const result = await plan(goal);
    return reply.code(result.status === 'BUSY' ? 429 : result.status === 'ERROR' ? 503 : 200).send(result);
  });
  app.get('/v1/memory', async (request, reply) => {
    if (!canManageMemory(request)) return reply.code(401).send({ error: 'Unauthorized' });
    try { return { enabled: !!memory, messages: memory?.read().length ?? 0 }; }
    catch { return reply.code(503).send({ error: 'Memory unavailable' }); }
  });
  app.delete('/v1/memory', async (request, reply) => {
    if (!canManageMemory(request)) return reply.code(401).send({ error: 'Unauthorized' });
    if (!memory) return reply.code(403).send({ error: 'Memory disabled' });
    if (modelBusy) return reply.code(409).send({ error: 'AI busy; retry after completion' });
    try { memory.clear(); return { cleared: true }; }
    catch { return reply.code(503).send({ error: 'Memory unavailable' }); }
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
      if (/^plan\s+/i.test(command)) {
        send(await plan(command.replace(/^plan\s+/i, '')));
        return;
      }
      if (/^remember ask\s+/i.test(command)) {
        send(await ask(command.replace(/^remember ask\s+/i, ''), true));
        return;
      }
      if (/^ask\s+/i.test(command)) {
        send(await ask(command.replace(/^ask\s+/i, '')));
        return;
      }
      send(commandReply(command));
    });
  });
  return app;
}
