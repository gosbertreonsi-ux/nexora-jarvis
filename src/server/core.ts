import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { timingSafeEqual } from 'node:crypto';
import os from 'node:os';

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
    return { status: 'SUCCESS', action: 'HELP', text: 'Available commands: system status, current time, and help. Native actions are disabled in this recovery release.' };
  }
  return { status: 'DENIED', action: 'NONE', text: 'This command is not enabled. Try help. No operating system action was performed.' };
}

export async function buildCore(token: string) {
  if (!/^[a-f0-9]{64}$/i.test(token)) throw new Error('JARVIS_TOKEN must be 64 hexadecimal characters.');
  const secret = Buffer.from(token, 'hex');
  const app = Fastify({ logger: false, disableRequestLogging: true });
  await app.register(websocket, { options: { maxPayload: 4096, perMessageDeflate: false } });
  let clients = 0;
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
    socket.on('message', (raw, binary) => {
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
      send(commandReply(packet.command));
    });
  });
  return app;
}
