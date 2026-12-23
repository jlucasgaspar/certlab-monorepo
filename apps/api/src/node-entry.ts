import { createMemoryTransport } from './infrastructure/email/transport';
import { createLogger } from './infrastructure/observability/logger';
import { loadAuth } from './modules/auth/runtime';
import { startNodeServer } from './node-server';

// Local development. Auth is off unless AUTH_ENABLED=true; then AUTH_SECRET and DATABASE_URL come
// from the environment (a Git-ignored apps/api/.env.local, see docs/api.md#run-locally-with-auth).
// Emails stay in memory: nothing is sent from a local run.
const auth = await loadAuth({
  env: process.env,
  logger: createLogger(),
  readSecret: (setting) => Promise.resolve(process.env[setting]),
  createEmailTransport: () => createMemoryTransport(),
});

const port = Number(process.env.PORT ?? 3000);
const { port: listening } = await startNodeServer(port, '127.0.0.1', auth?.mount);

console.log(`API listening on http://localhost:${String(listening)}`);
console.log(`Swagger UI on http://localhost:${String(listening)}/docs`);
if (auth !== undefined) console.log(`Auth mounted on http://localhost:${String(listening)}/auth`);
