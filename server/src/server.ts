import { buildApp } from './app.js';
import { loadConfig } from './config.js';

const cfg = loadConfig();
const { app, ctx } = await buildApp(cfg);

const queued = ctx.processor.catchUp();
if (queued) app.log.info({ queued }, 'queued unprocessed days');

let closing = false;
const shutdown = async (signal: string) => {
  if (closing) return;
  closing = true;
  // Pending processing is not flushed: catchUp() redoes it on the next start.
  app.log.info({ signal }, 'shutting down');
  await app.close();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ port: cfg.port, host: cfg.host });
