import http from 'http';
import { config } from './config';
import { createApp } from './app';
import { attachRealtime } from './core/realtime';
import { migrate } from './db/migrate';
import { closePool } from './db/pool';
import { syncRbac } from './core/rbacSync';

async function main() {
  // Pending migrations are applied at start so an offline upgrade is a copy-and-restart.
  await migrate((m) => console.log(`[migrate] ${m}`));
  await syncRbac((m) => console.log(`[rbac] ${m}`));
  const app = createApp();
  const server = http.createServer(app);
  attachRealtime(server);
  server.listen(config.port, config.host, () => {
    console.log(`ILWMS listening on http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port} (API at /api/v1)`);
  });
  const stop = () => {
    console.log('Shutting down');
    server.close(() => closePool().then(() => process.exit(0)));
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((err) => {
  console.error('Startup failed:', err && err.message ? err.message : err);
  process.exit(1);
});
