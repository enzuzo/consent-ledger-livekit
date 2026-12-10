import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startFakeLedgerServer } from '../../tests/support/fake-ledger-server.js';
import { createDemoApp } from './app.js';
import { createDemoClient } from './schema.js';
import { createDemoServices, type DemoServices } from './sessions.js';
import { openSqlite, type DemoConfig, type LiveKitConfig } from './context.js';
import { LOCAL_TEST_NOTICE } from '../shared/contracts.js';

/**
 * Isolated, loopback-only browser testing. Never reads .env or uses real credentials, except the
 * LiveKit settings passed in `livekit` (meeting-demo:local-media), for live audio and video only.
 */
export async function startLocalDemo(options: { port?: number; staticDir?: string; livekit?: LiveKitConfig } = {}) {
  // An in-memory SQLite database with the same tables as the server's file: it lasts as long as this process.
  const sqlite = openSqlite(':memory:');
  let ledger: Awaited<ReturnType<typeof startFakeLedgerServer>> | undefined;
  let services: DemoServices | undefined;
  const server = createServer();
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => closing ??= (async () => {
    // Stop accepting requests, then drain decisions before closing their dependencies.
    const stopped = server.listening ? new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections();
    }) : Promise.resolve();
    try {
      await services?.close();
      server.closeAllConnections();
      await stopped;
    } finally {
      try { await ledger?.close(); } finally { sqlite.close(); }
    }
  })();

  try {
    const ledgerId = randomUUID();
    const readToken = randomUUID();
    ledger = await startFakeLedgerServer({ ledgerId, readToken });
    const config: DemoConfig = {
      customerId: 'local-test', ledgerId, ledgerUrl: ledger.baseUrl, readToken,
      sqlitePath: ':memory:',
      noticeVersion: LOCAL_TEST_NOTICE.version, noticeFile: 'unused',
      origin: 'http://127.0.0.1', host: '127.0.0.1', port: options.port ?? 8787,
      livekit: options.livekit ?? null, recordingEnabled: false, recordingStorage: null, bucketReader: null, trustProxy: false,
    };
    // Local test mode has no recording notice: it shows a labeled placeholder, never notice wording.
    services = createDemoServices({ config, client: createDemoClient(sqlite), notice: { ...LOCAL_TEST_NOTICE } });
    await services.start();
    // Only the host is invited here. The host creates a guest link for each person on the host
    // page, and each guest types their own name.
    const host = await services.access.createInvitation({ role: 'host', displayName: 'Host' });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const port = (server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}`;
    config.origin = url;
    server.on('request', createDemoApp(services, { staticDir: options.staticDir, localTest: true }));
    return { url, hostCode: host.code, close };
  } catch (error) {
    await close();
    throw error;
  }
}
