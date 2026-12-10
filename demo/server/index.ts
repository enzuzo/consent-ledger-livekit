import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createDemoApp } from './app.js';
import { ConfigError, loadDemoConfig, openDatabase, readNotice } from './context.js';
import { DemoError, createDemoServices } from './sessions.js';

// The Consent Ledger LiveKit Meeting Application server: one long-running process that owns the SQLite database,
// serves the API and the built page on one origin, and follows up Consent Ledger receipts.
const STATIC_DIR = fileURLToPath(new URL('../dist/client/', import.meta.url));
const SHUTDOWN_MS = 25_000;

async function main(): Promise<void> {
  const config = loadDemoConfig(process.env);
  const notice = await readNotice(config);
  const database = openDatabase(config);
  const services = createDemoServices({ config, client: database.client, notice });
  try {
    await services.start();
  } catch (error) {
    await services.close();
    database.close();
    throw error;
  }

  const server = createServer(createDemoApp(services, { staticDir: existsSync(STATIC_DIR) ? STATIC_DIR : undefined }));
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => resolve());
  });
  console.log(`Consent Ledger LiveKit server listening on ${config.host}:${config.port} for ${config.origin}. `
    + `Live media is ${config.livekit ? 'enabled' : 'disabled'}. Recording is ${config.recordingEnabled ? 'enabled (host-controlled)' : 'disabled'}.`);
  if (!['127.0.0.1', '::1', 'localhost'].includes(config.host)) {
    console.log('It listens beyond this computer. Expose it only through your HTTPS reverse proxy.');
  }

  let stopping = false;
  async function stop(reason: string): Promise<void> {
    // npm forwards Ctrl+C a second time; a repeated signal must not cut cleanup short.
    if (stopping) {
      console.log('Shutdown is already in progress; let it finish.');
      return;
    }
    stopping = true;
    console.log(`Stopping (${reason}). New requests are refused; work in progress gets up to ${SHUTDOWN_MS / 1_000} seconds.`);
    const deadline = setTimeout(() => {
      console.error('Shutdown timed out. Choices still being saved show as not saved after the next start; '
        + 'receipts still being written to Consent Ledger may stay unconfirmed.');
      process.exit(1);
    }, SHUTDOWN_MS);
    deadline.unref();
    server.close();
    server.closeIdleConnections();
    for (const line of await services.close()) console.log(line);
    database.close();
    clearTimeout(deadline);
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    console.log('Stopped.');
  }
  const onSignal = (signal: NodeJS.Signals) => { void stop(signal); };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
}

try {
  await main();
} catch (error: unknown) {
  console.error(error instanceof ConfigError || error instanceof DemoError ? error.message
    : 'The Consent Ledger LiveKit server could not start. Errors from services are not printed, because they can contain settings.');
  process.exitCode = 1;
}
