import 'dotenv/config';
import { buildCore } from './core';

async function start() {
  const port = Number(process.env.PORT || '8080');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
  const app = await buildCore(process.env.JARVIS_TOKEN || '');
  await app.listen({ host: '127.0.0.1', port });
  console.log('JARVIS read-only core listening on 127.0.0.1:' + port);
  const stop = () => {
    for (const socket of app.websocketServer.clients) socket.terminate();
    void app.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

start().catch(error => {
  console.error(error instanceof Error ? error.message : 'JARVIS startup failed');
  process.exitCode = 1;
});
