import 'dotenv/config';
import { buildCore } from './core';
import { ConversationMemory } from './memory';
import { TaskStore } from './tasks';
import { AppLauncher } from './app-launcher';
import { resolve } from 'node:path';

async function start() {
  const port = Number(process.env.PORT || '8082');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
  const memory = process.env.JARVIS_MEMORY_ENABLED === '1' ? new ConversationMemory(resolve('.jarvis-data', 'history.json')) : undefined;
  const tasks = new TaskStore(resolve('.jarvis-data','tasks.json'));
  const launcher = new AppLauncher(process.platform === 'win32' && process.env.JARVIS_APP_LAUNCH_ENABLED === '1');
  const app = await buildCore(process.env.JARVIS_TOKEN || '', undefined, memory, undefined, tasks, launcher);
  await app.listen({ host: '127.0.0.1', port });
  console.log('JARVIS phase 11 core listening on 127.0.0.1:' + port);
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    for (const socket of app.websocketServer.clients) socket.terminate();
    void app.close().catch(() => { console.error('JARVIS shutdown failed'); process.exitCode = 1; });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

start().catch(error => {
  console.error(error instanceof Error ? error.message : 'JARVIS startup failed');
  process.exitCode = 1;
});
