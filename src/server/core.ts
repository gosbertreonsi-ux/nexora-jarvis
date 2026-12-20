import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { timingSafeEqual } from 'node:crypto';
import os from 'node:os';
import { askOllama, type AskModel } from './ollama';
import { ConversationMemory } from './memory';
import { TaskStore, TaskError } from './tasks';
import { capabilities, readCapability } from './capabilities';
import { AppLauncher } from './app-launcher';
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

export async function buildCore(token: string, askModel: AskModel = askOllama, memory?: ConversationMemory, planModel: PlanModel = planWithOllama, tasks?: TaskStore, launcher = new AppLauncher(false)) {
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
  function canManageMemory(request: { headers: { origin?: string | undefined; authorization?: string | undefined } }) {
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
  function taskFailure(error: unknown, reply: import('fastify').FastifyReply) {
    if (error instanceof TaskError) return reply.code(error.statusCode).send({ error: error.message });
    return reply.code(503).send({ error: 'Local task storage unavailable' });
  }
  app.get('/v1/tasks', async (request, reply) => {
    if (!canManageMemory(request)) return reply.code(401).send({error:'Unauthorized'});
    if (!tasks) return reply.code(503).send({error:'Task storage disabled'});
    try { return { tasks: tasks.list() }; } catch (error) { return taskFailure(error,reply); }
  });
  app.post('/v1/tasks', {bodyLimit:32768}, async (request,reply) => {
    if (!canManageMemory(request)) return reply.code(401).send({error:'Unauthorized'});
    if (!tasks) return reply.code(503).send({error:'Task storage disabled'});
    try { return reply.code(201).send(tasks.create(request.body)); } catch (error) { return taskFailure(error,reply); }
  });
  app.get<{Params:{id:string}}>('/v1/tasks/:id', async (request,reply) => {
    if (!canManageMemory(request)) return reply.code(401).send({error:'Unauthorized'});
    if (!tasks) return reply.code(503).send({error:'Task storage disabled'});
    try { return tasks.get(request.params.id); } catch (error) { return taskFailure(error,reply); }
  });
  app.post<{Params:{id:string}}>('/v1/tasks/:id/transition', {bodyLimit:4096}, async (request,reply) => {
    if (!canManageMemory(request)) return reply.code(401).send({error:'Unauthorized'});
    if (!tasks) return reply.code(503).send({error:'Task storage disabled'});
    try { return tasks.transition(request.params.id, request.body); } catch (error) { return taskFailure(error,reply); }
  });
  app.delete<{Params:{id:string};Querystring:{version?:string}}>('/v1/tasks/:id', async (request,reply) => {
    if (!canManageMemory(request)) return reply.code(401).send({error:'Unauthorized'});
    if (!tasks) return reply.code(503).send({error:'Task storage disabled'});
    const version = Number(request.query.version);
    if (!Number.isSafeInteger(version) || version < 1) return reply.code(400).send({error:'Invalid version'});
    try { tasks.remove(request.params.id,version); return {removed:true}; } catch (error) { return taskFailure(error,reply); }
  });
  app.get('/v1/capabilities', async (request,reply) => {
    if (!canManageMemory(request)) return reply.code(401).send({error:'Unauthorized'});
    return {capabilities:capabilities.map(c=>c.id==='apps.launch'?{...c,available:launcher.enabled,access:launcher.enabled?'confirmation-required':'disabled',description:'Open approved Windows apps only after explicit confirmation.'}:c), nativeExecution:false, applicationLaunch:launcher.enabled};
  });
  app.post<{Body:{id?:unknown}}>('/v1/capabilities/read', {bodyLimit:2048}, async (request,reply) => {
    if (!canManageMemory(request)) return reply.code(401).send({error:'Unauthorized'});
    const id = request.body?.id;
    if (typeof id !== 'string' || id.length > 64) return reply.code(400).send({error:'Invalid capability ID'});
    if (!capabilities.some(c => c.id === id && c.available)) return reply.code(403).send({error:'Capability unavailable'});
    const result = readCapability(id);
    return {id,access:'read-only',result};
  });
  app.get('/v1/apps', async (request,reply) => {
    if (!canManageMemory(request)) return reply.code(401).send({error:'Unauthorized'});
    return launcher.status();
  });
  app.post<{Body:{appId?:unknown}}>('/v1/apps/prepare', {bodyLimit:2048}, async (request,reply) => {
    if (!canManageMemory(request)) return reply.code(401).send({error:'Unauthorized'});
    const ticket=launcher.prepare(request.body?.appId);
    return ticket || reply.code(403).send({error:'Application unavailable'});
  });
  app.post<{Body:{ticketId?:unknown;approved?:unknown}}>('/v1/apps/confirm', {bodyLimit:2048}, async (request,reply) => {
    if (!canManageMemory(request)) return reply.code(401).send({error:'Unauthorized'});
    const result=await launcher.confirm(request.body?.ticketId,request.body?.approved);
    if(result.status==='denied')return reply.code(403).send({error:'Confirmation missing, invalid or expired'});
    if(result.status==='busy')return reply.code(429).send({error:'Launch limit reached'});
    if(result.status==='failed')return reply.code(503).send({error:'Windows could not start the application'});
    return {status:'requested',appId:result.appId,text:'Windows launch requested. Check the desktop for the application.'};
  });
  app.post<{Body:{ticketId?:unknown}}>('/v1/apps/cancel', {bodyLimit:2048}, async (request,reply) => {
    if (!canManageMemory(request)) return reply.code(401).send({error:'Unauthorized'});
    return {cancelled:launcher.cancel(request.body?.ticketId)};
  });
  // Phase 8 stays as the API compatibility version for the existing dashboard.
  app.get('/health', async () => ({ status: 'ok', service: 'nexora-jarvis', mode: 'manual-task-tracking', phase: 8, implementationPhase: 11, features: { planning: true, tasks: !!tasks, memory: !!memory, diagnostics: true, nativeExecution: false, applicationLaunch: launcher.enabled } }));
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
    let processing = false;
    let windowStart = Date.now();
    const send = (packet: Packet) => {
      if (socket.readyState === 1) {
        if (socket.bufferedAmount > 65536) { socket.terminate(); return; }
        socket.send(JSON.stringify(packet));
      }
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
      if (processing) { send({ status: 'DENIED', text: 'Another command is running.', action: 'NONE' }); return; }
      processing = true;
      try {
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
      } catch {
        send({ status: 'DENIED', text: 'Command failed.', action: 'NONE' });
      } finally { processing = false; }
    });
  });
  return app;
}
