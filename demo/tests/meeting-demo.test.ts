import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { createDemoApp, WEBHOOK_PATH } from '../server/app.js';
import { createDemoClient, meetingDemoSchemaSql, prepareDatabase, type DemoClient } from '../server/schema.js';
import {
  ConfigError,
  DEFAULT_SQLITE_PATH,
  consentStoreFor,
  loadDemoConfig,
  loadStorageConfig,
  openDatabase,
  openSqlite,
  readNotice,
  type DemoConfig,
  type LiveKitConfig,
} from '../server/context.js';
import { createAccess } from '../server/access.js';
import { confirmationState, createDemoServices, type DemoServices } from '../server/sessions.js';
import {
  CSRF_HEADER,
  LOCAL_TEST_NOTICE,
  MAX_PARTICIPANTS,
  NAME_RULE_TEXT,
  RECORDING_TEXT,
  type Choice,
  type GuestInvitation,
  type GuestList,
  type MeetingSnapshot,
} from '../shared/contracts.js';
import { startLocalDemo } from '../server/local-context.js';
import { runPreflight } from '../server/preflight.js';
import { checkReadAccess, listRecordings, objectUrl, presign, recordingLink, BucketError, type BucketReader } from '../server/bucket.js';
import { consentLedgerMigrations } from '../../src/drizzle/index.js';
import { startFakeLedgerServer, type FakeLedgerServerOptions } from '../../tests/support/fake-ledger-server.js';
import { startFakeLiveKitServer } from '../../tests/support/fake-livekit-server.js';
import { AccessToken, EgressStatus, EncodedFileType, ParticipantInfo, Room, TokenVerifier, WebhookEvent } from 'livekit-server-sdk';
import { recordingOutput } from '../server/media.js';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The Consent Ledger LiveKit Meeting Application server (demo/) over HTTP: the real integration with the real Ledger
// HTTP client and adapter against the local Ledger stand-in, and SQLite in memory.
const ledgerId = '55555555-5555-4555-8555-555555555555';
const readToken = 'synthetic-read-token';
const origin = 'http://localhost:5173';
const elsewhere = 'https://elsewhere.invalid';
const unknownCode = 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG-HHHH';

type Reply = { status: number; headers: IncomingHttpHeaders; body: any; text: string };

function send(port: number, method: string, path: string, options: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
    const headers: Record<string, string | number> = { ...options.headers };
    if (payload !== undefined) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
    if (options.cookie) headers.Cookie = options.cookie;
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { text += chunk; });
      res.on('end', () => {
        let body: unknown;
        try { body = JSON.parse(text); } catch { body = undefined; }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, text });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

// A browser: it keeps the session cookie and sends the CSRF token and its origin, as the page does.
function browser(port: () => number) {
  let cookie: string | undefined;
  let csrf = '';
  const self = {
    cookie: () => cookie ?? '',
    get: (path: string) => send(port(), 'GET', path, { cookie }),
    post: (path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
      send(port(), 'POST', path, { cookie, body, headers: { Origin: origin, [CSRF_HEADER]: csrf, ...headers } }),
    /** With a name only for a guest link, as the page sends it. */
    async signIn(code: string, displayName?: string): Promise<Reply> {
      const body = displayName === undefined ? { code } : { code, displayName };
      const reply = await send(port(), 'POST', '/api/demo/access', { body, headers: { Origin: origin } });
      const set = reply.headers['set-cookie']?.[0];
      if (reply.status === 200 && set) {
        cookie = set.split(';')[0];
        csrf = (await self.get('/api/demo/me')).body.csrfToken;
      }
      return reply;
    },
    decide: (sessionId: string, choice: string, expectedRevision: number, requestId: string = randomUUID()) =>
      self.post(`/api/demo/sessions/${sessionId}/decisions`, { choice, expectedRevision, requestId }),
    async snapshot(sessionId: string): Promise<MeetingSnapshot> {
      const reply = await self.get(`/api/demo/sessions/${sessionId}`);
      assert.equal(reply.status, 200, reply.text);
      return reply.body;
    },
  };
  return self;
}

async function eventually(check: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail(`Timed out waiting for ${what}.`);
}

// Retries `check` until its assertions pass; after the deadline its last failure explains what differs.
async function settles(check: () => Promise<void>): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
    await delay(50);
  }
}

// The demo's database client, with failures injected as a lost or hung database would cause them.
// A failure is injected where SQLite prepares a statement, so it reaches the integration's Drizzle
// stores as well as the demo's own queries; a stall holds one of the demo's queries before it runs.
function withFaults(base: DemoClient) {
  const failing: RegExp[] = [];
  let lostCommitReplies = 0;
  let stalling: RegExp | undefined;
  let released = Promise.resolve();
  const { sqlite } = base;
  const prepare = sqlite.prepare.bind(sqlite);
  (sqlite as { prepare: unknown }).prepare = (source: string) => {
    const index = failing.findIndex((pattern) => pattern.test(source));
    if (index >= 0) {
      failing.splice(index, 1);
      throw new Error('Injected failure: the database could not be read.');
    }
    return prepare(source);
  };
  const stalled = (query: DemoClient['query']): DemoClient['query'] => async (text, values) => {
    if (stalling?.test(text)) await released;
    return query(text, values);
  };
  const client: DemoClient = {
    ...base,
    query: stalled(base.query),
    async transaction<T>(task: (tx: DemoClient) => Promise<T>): Promise<T> {
      const result = await base.transaction((tx) => task({ ...tx, query: stalled(tx.query) }));
      if (lostCommitReplies > 0) {
        lostCommitReplies -= 1;
        throw new Error('Injected failure: an error was reported after COMMIT.');
      }
      return result;
    },
  };
  return {
    client,
    /** The next statement matching `pattern` fails without running. */
    failNext(pattern: RegExp): void {
      failing.push(pattern);
    },
    /** The next transaction commits, but the server sees an error instead. */
    loseNextCommitReply(): void {
      lostCommitReplies += 1;
    },
    /** Statements matching `pattern` wait, as if the database stopped answering, until the returned function is called. */
    stall(pattern: RegExp): () => void {
      let release!: () => void;
      released = new Promise<void>((resolve) => { release = resolve; });
      stalling = pattern;
      return () => { stalling = undefined; release(); };
    },
    /** Failures injected but not yet triggered. */
    armed: () => failing.length + lostCommitReplies,
  };
}

// SQL the demo runs, for injecting failures into exactly that statement.
const INSTALL_DECISION = /insert into "consent_decisions"/;
const LINK_REQUEST = /meeting_demo_requests SET state = 'saved'/;
const RECORD_NOT_SAVED = /meeting_demo_requests SET state = 'not-saved'/;
// The read of a request after an error was reported for its installation's COMMIT.
const COMMITTED_READ = /SELECT state, submission_id FROM meeting_demo_requests/;

async function startDemo(
  ledgerOptions: Partial<FakeLedgerServerOptions> = {},
  extra: { livekit?: LiveKitConfig; recording?: boolean; staticDir?: string; bucketReader?: BucketReader } = {},
) {
  const sqlite = openSqlite(':memory:');
  const db = createDemoClient(sqlite);
  const faults = withFaults(db);
  const logs: string[] = [];
  const ledger = await startFakeLedgerServer({ ledgerId, readToken, ...ledgerOptions });
  const config: DemoConfig = {
    customerId: 'demo-customer',
    ledgerId,
    ledgerUrl: ledger.baseUrl,
    readToken,
    sqlitePath: ':memory:',
    noticeVersion: 'demo-notice-1',
    noticeFile: 'unused',
    origin,
    host: '127.0.0.1',
    port: 0,
    livekit: extra.livekit ?? null,
    recordingEnabled: extra.recording === true,
    // LiveKit uploads here; the local LiveKit stand-in only reads the file name.
    recordingStorage: extra.recording ? { bucket: 'synthetic-bucket', region: 'synthetic-region', accessKey: 'synthetic', secret: 'synthetic', endpoint: '' } : null,
    bucketReader: extra.bucketReader ?? null,
    trustProxy: false,
  };
  let services: DemoServices;
  let server: Server;
  let port = 0;
  async function boot(): Promise<void> {
    services = createDemoServices({
      config,
      client: faults.client,
      notice: { version: 'demo-notice-1', text: 'Synthetic notice for tests.' },
      // A short Ledger wait, so a slow first receipt is left pending for the follow-up loop.
      timings: {
        confirmationTimeoutMs: 1_000, readBackIntervalMs: 50, followUpIntervalMs: 50, followUpBaseDelayMs: 50, drainMs: 2_000,
        mediaTickMs: 50, reconcileMs: 200, permissionTimeoutMs: 500,
      },
      log: (message) => { logs.push(message); },
    });
    await services.start();
    server = createServer(createDemoApp(services, { log: () => {}, staticDir: extra.staticDir }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  }
  async function shutdown(): Promise<void> {
    await services.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await boot();
  return {
    /** The database without injected failures, for setting up rows directly. */
    db,
    ledger,
    faults,
    /** What the backend logged, across restarts. */
    logs,
    get port() { return port; },
    invite: (role: 'host' | 'participant', displayName: string) => services.access.createInvitation({ role, displayName }),
    revoke: (participantId: string) => services.access.revoke({ participantId }),
    browser: () => browser(() => port),
    writes: () => ledger.requests.filter((item) => item.method === 'POST').length,
    /** Stops the server and starts it again, with these settings changed. */
    async restart(changes: Partial<DemoConfig> = {}) {
      await shutdown();
      Object.assign(config, changes);
      await boot();
    },
    async close() {
      await shutdown();
      await ledger.close();
      sqlite.close();
    },
  };
}

type Demo = Awaited<ReturnType<typeof startDemo>>;

test('the admin commands need the storage settings, and the real server still requires a Ledger ID', async () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('LEDGER_') || key.startsWith('CONSENT_LEDGER_')) delete env[key];
  }
  await assert.rejects(promisify(execFile)(process.execPath,
    ['--import', 'tsx', 'demo/server/admin.ts', '--list-invitations'],
    { cwd: new URL('../../', import.meta.url), env }), (error: Error & { stderr?: string }) => {
    assert.match(error.stderr ?? '', /CONSENT_LEDGER_CUSTOMER_ID is required/);
    return true;
  });
  assert.throws(() => loadDemoConfig({ CONSENT_LEDGER_CUSTOMER_ID: 'real-customer' }), /LEDGER_ID is required/);
  assert.equal(loadStorageConfig({ CONSENT_LEDGER_CUSTOMER_ID: 'real-customer', LEDGER_ID: ledgerId }).sqlitePath, DEFAULT_SQLITE_PATH);
});

test('the server database is a SQLite file: its tables are created on open, one backend uses it at a time, and data persists', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'consent-ledger-demo-'));
  try {
    const storage = { customerId: 'demo-customer', ledgerId, sqlitePath: join(dir, 'nested', 'demo.sqlite3') };
    const first = openDatabase(storage);
    try {
      assert.throws(() => openDatabase(storage), (error: Error) => error instanceof ConfigError && /Run only one/.test(error.message));
      assert.equal(first.client.sqlite.pragma('journal_mode', { simple: true }), 'wal');
      assert.equal(first.client.sqlite.pragma('foreign_keys', { simple: true }), 1);
      await createAccess(first.client, storage).createInvitation({ role: 'host', displayName: 'Host' });
      // The admin commands work beside the running server, on the same file.
      const env = { ...process.env, CONSENT_LEDGER_CUSTOMER_ID: 'demo-customer', LEDGER_ID: ledgerId, CONSENT_LEDGER_SQLITE_PATH: storage.sqlitePath };
      const invited = await promisify(execFile)(process.execPath,
        ['--import', 'tsx', 'demo/server/admin.ts', '--invite', 'participant', '--name', 'Alice', '--participant-id', 'alice'],
        { cwd: new URL('../../', import.meta.url), env });
      assert.match(invited.stdout, /participant ID alice/);
    } finally {
      first.close();
    }
    const second = openDatabase(storage);
    try {
      assert.deepEqual((await createAccess(second.client, storage).list()).map((item) => item.role), ['host', 'participant']);
    } finally {
      second.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the single-backend lock fails closed for simultaneous starts, is released when the owner is killed, and the files are owner-only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'consent-ledger-demo-'));
  const root = new URL('../../', import.meta.url);
  const storage = { customerId: 'demo-customer', ledgerId, sqlitePath: join(dir, 'data', 'demo.sqlite3') };
  // A separate backend process that opens the database, reports whether it got it, and then holds it.
  const holder = () => spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { openDatabase } from './demo/server/context.ts';
    try { openDatabase(${JSON.stringify(storage)}); console.log('owner'); setInterval(() => {}, 1000); }
    catch (error) { console.log(/Run only one/.test(error.message) ? 'refused' : 'error ' + error.message); process.exit(0); }
  `], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
  const firstLine = (child: ReturnType<typeof holder>) => new Promise<string>((resolve) => {
    let out = '';
    child.stdout!.on('data', (chunk) => { out += chunk; if (out.includes('\n')) resolve(out.trim()); });
  });
  const children: ReturnType<typeof holder>[] = [];
  try {
    // Two backends started at the same moment: exactly one owns the file, the other is refused.
    const [a, b] = [holder(), holder()];
    children.push(a, b);
    const results = await Promise.all([firstLine(a), firstLine(b)]);
    assert.deepEqual([...results].sort(), ['owner', 'refused']);
    const owner = results[0] === 'owner' ? a : b;
    assert.throws(() => openDatabase(storage), (error: Error) => error instanceof ConfigError && /Run only one/.test(error.message));
    // Killed without any chance to clean up: the operating system releases the lock.
    const exited = new Promise((resolve) => owner.once('exit', resolve));
    owner.kill('SIGKILL');
    await exited;
    const next = openDatabase(storage);
    next.close();
    assert.equal((await stat(join(dir, 'data'))).mode & 0o777, 0o700);
    assert.equal((await stat(storage.sqlitePath)).mode & 0o777, 0o600);
  } finally {
    for (const child of children) child.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});

test('local browser testing supplies its own Ledger and database and labels simulated receipts in the API and reports', async () => {
  const demo = await startLocalDemo({ port: 0 });
  try {
    const port = Number(new URL(demo.url).port);
    assert.deepEqual((await send(port, 'GET', '/api/demo/me')).body, { signedIn: false, localTest: true });
    // The local server requires its own origin, even for test invitations.
    const signIn = async (code: string, displayName?: string) => {
      const body = displayName === undefined ? { code } : { code, displayName };
      const reply = await send(port, 'POST', '/api/demo/access', { body, headers: { Origin: demo.url } });
      assert.equal(reply.status, 200, reply.text);
      const cookie = reply.headers['set-cookie']![0].split(';')[0];
      const me = await send(port, 'GET', '/api/demo/me', { cookie });
      assert.equal(me.body.localTest, true);
      return { cookie, headers: { Origin: demo.url, [CSRF_HEADER]: me.body.csrfToken } };
    };
    // Only the host is invited. The host creates a guest link, and the guest signs in with their own name.
    const host = await signIn(demo.hostCode);
    const link = await send(port, 'POST', '/api/demo/guests', { ...host, body: {} });
    assert.equal(link.status, 201, link.text);
    assert.equal(link.body.link, `${demo.url}/#guest=${link.body.code}`, 'the link uses the address the server listens on');
    const alice = await signIn(link.body.code, 'Alice');
    const created = await send(port, 'POST', '/api/demo/sessions', { ...host, body: { label: 'Local test' } });
    assert.equal(created.status, 201, created.text);
    const path = `/api/demo/sessions/${created.body.sessionId}`;
    const snapshot = async () => (await send(port, 'GET', path, alice)).body as MeetingSnapshot;
    // Local mode has no recording notice: it serves a labeled placeholder, never notice wording.
    assert.deepEqual((await snapshot()).notice, { version: 'local-test-placeholder', text: LOCAL_TEST_NOTICE.text });
    assert.match(LOCAL_TEST_NOTICE.text, /^\[Local test mode\] No recording notice is configured\./);
    const hostView = (await send(port, 'GET', path, host)).body as MeetingSnapshot;
    assert.equal(hostView.notice.version, 'local-test-placeholder');
    for (const [choice, expectedRevision] of [['accept', 0], ['withdraw', 1]] as const) {
      const result = await send(port, 'POST', `${path}/decisions`, {
        ...alice, body: { choice, expectedRevision, requestId: randomUUID() },
      });
      assert.equal(result.status, 200, result.text);
      await eventually(async () => {
        const self = (await snapshot()).participants[0];
        return self.decision?.choice === choice && self.confirmation?.state === 'confirmed';
      }, `local ${choice} confirmation`);
    }
    const final = await snapshot();
    assert.equal(final.participants[0].permission.allowed, false);
    assert.equal(final.participants[0].recording.state, 'disabled');
    const report = await send(port, 'GET', `${path}/report`, alice);
    assert.equal(report.body.localTest, true);
    assert.match(report.body.notes[0], /simulated Consent Ledger/);
    assert.deepEqual(report.body.decisionHistory.map((entry: { choice: string }) => entry.choice), ['accept', 'withdraw']);
    assert.equal((await send(port, 'POST', `${path}/end`, { ...host, body: {} })).status, 200);
  } finally {
    await demo.close();
  }
});

async function meetingWith(demo: Demo, ...names: string[]) {
  const host = demo.browser();
  assert.equal((await host.signIn((await demo.invite('host', 'Host')).code)).status, 200);
  const people = [];
  for (const name of names) {
    const invitation = await demo.invite('participant', name);
    const person = demo.browser();
    assert.equal((await person.signIn(invitation.code)).status, 200);
    people.push({ ...person, id: invitation.participantId!, code: invitation.code });
  }
  const created = await host.post('/api/demo/sessions', { label: 'Meeting A' });
  assert.equal(created.status, 201, created.text);
  return { host, people, sessionId: created.body.sessionId as string };
}

// As a participant using the page: choose with the revision the server shows, and choose again,
// with a new request ID, until the server shows the choice saved.
async function choose(person: ReturnType<typeof browser>, sessionId: string, choice: Choice): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const saved = (await person.snapshot(sessionId)).participants[0].decision;
    await person.decide(sessionId, choice, saved?.revision ?? 0);
    if ((await person.snapshot(sessionId)).participants[0].decision?.choice === choice) return;
  }
  assert.fail(`${choice} was not saved after three attempts.`);
}

test('only an invitation code opens a session; each code works once, and changes need this origin and the CSRF token', async () => {
  const demo = await startDemo();
  try {
    const hostCode = (await demo.invite('host', 'Host')).code;
    await demo.invite('participant', 'Alice');
    const visitor = demo.browser();
    assert.deepEqual((await visitor.get('/api/demo/me')).body, { signedIn: false });
    const meeting = `/api/demo/sessions/consent-ledger-meeting-${randomUUID()}`;
    assert.equal((await visitor.get(meeting)).status, 401);
    assert.equal((await visitor.get(`${meeting}/report`)).status, 401);
    assert.equal((await visitor.decide(meeting.split('/').pop()!, 'accept', 0)).status, 401);
    assert.equal((await visitor.post('/api/demo/sessions')).status, 401);

    const crossSite = await send(demo.port, 'POST', '/api/demo/access', { body: { code: hostCode }, headers: { Origin: elsewhere } });
    assert.equal(crossSite.status, 403, 'another site cannot sign a visitor in');
    assert.equal((await visitor.signIn(unknownCode)).status, 401);

    const host = demo.browser();
    const signedIn = await host.signIn(hostCode.toLowerCase());
    assert.equal(signedIn.status, 200);
    const cookie = signedIn.headers['set-cookie']![0];
    assert.match(cookie, /; HttpOnly/);
    assert.match(cookie, /; SameSite=Strict/);
    assert.doesNotMatch(cookie, /Secure/, 'http://localhost has no TLS; an https origin gets Secure and __Host-');
    assert.equal((await demo.browser().signIn(hostCode)).status, 401, 'a code works once');
    assert.equal((await host.get('/api/demo/me')).body.role, 'host');

    assert.equal((await host.post('/api/demo/sessions', {}, { [CSRF_HEADER]: 'wrong' })).status, 403);
    assert.equal((await host.post('/api/demo/sessions', {}, { Origin: elsewhere })).status, 403);
    assert.equal((await host.post('/api/demo/sessions', {}, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.deepEqual((await host.get('/api/demo/me')).body.meetings, [], 'refused requests changed nothing');
    const created = await host.post('/api/demo/sessions', { label: 'Meeting A' });
    assert.equal(created.status, 201);
    assert.equal(created.headers['cache-control'], 'no-store');

    // Signing out ends the session on the server, not only in this browser.
    const token = host.cookie();
    assert.equal((await host.post('/api/demo/logout')).status, 200);
    assert.deepEqual((await send(demo.port, 'GET', '/api/demo/me', { cookie: token })).body, { signedIn: false });

    let limited = 0;
    for (let attempt = 0; attempt < 32; attempt += 1) {
      if ((await visitor.signIn(unknownCode)).status === 429) limited += 1;
    }
    assert.ok(limited > 0, 'guessing codes is rate-limited');
  } finally {
    await demo.close();
  }
});

test('participants decide and export only as themselves; only the host creates, ends, or exports a meeting', async () => {
  const demo = await startDemo();
  try {
    const { host, people: [alice, bob], sessionId } = await meetingWith(demo, 'Alice', 'Bob');
    // Invited after the meeting was created, so not part of it.
    const carolInvitation = await demo.invite('participant', 'Carol');
    const carol = demo.browser();
    await carol.signIn(carolInvitation.code);

    assert.equal((await alice.post('/api/demo/sessions')).status, 403);
    assert.equal((await alice.post(`/api/demo/sessions/${sessionId}/end`)).status, 403);
    assert.equal((await host.decide(sessionId, 'accept', 0)).status, 403, 'the host has no decision to make');
    assert.equal((await carol.get(`/api/demo/sessions/${sessionId}`)).status, 404);
    assert.equal((await carol.decide(sessionId, 'accept', 0)).status, 404);
    assert.equal((await carol.get(`/api/demo/sessions/${sessionId}/report`)).status, 404);

    // The body cannot name a participant: the server uses the signed-in one.
    const smuggled = await alice.post(`/api/demo/sessions/${sessionId}/decisions`,
      { choice: 'accept', expectedRevision: 0, requestId: randomUUID(), participantId: bob.id });
    assert.equal(smuggled.status, 400);
    const saved = await alice.decide(sessionId, 'accept', 0);
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.body.outcome, 'saved');

    const bobView = await bob.snapshot(sessionId);
    assert.deepEqual(bobView.participants.map((person) => person.participantId), [bob.id]);
    assert.equal(bobView.participants[0].decision, null);
    assert.equal(bobView.participants[0].recording.state, 'disabled');
    assert.deepEqual(bobView.history, []);

    const bobReport = await bob.get(`/api/demo/sessions/${sessionId}/report`);
    assert.equal(bobReport.status, 200);
    assert.match(bobReport.headers['content-type']!, /^application\/json/);
    assert.match(bobReport.headers['content-disposition']!, /^attachment; filename="consent-ledger-livekit-report-[0-9a-f-]{36}\.json"$/);
    assert.equal(bobReport.headers['cache-control'], 'no-store');
    assert.deepEqual(bobReport.body.coverage, { kind: 'participant', participant: { participantId: bob.id, displayName: 'Bob' } });
    assert.deepEqual(bobReport.body.decisionHistory, []);

    const aliceReport = (await alice.get(`/api/demo/sessions/${sessionId}/report`)).body;
    assert.deepEqual(aliceReport.decisionHistory.map((entry: any) => [entry.participantId, entry.choice, entry.revision, entry.noticeVersion]),
      [[alice.id, 'accept', 1, 'demo-notice-1']]);

    const hostReport = await host.get(`/api/demo/sessions/${sessionId}/report`);
    assert.equal(hostReport.body.coverage.kind, 'meeting');
    assert.deepEqual(hostReport.body.coverage.participants.map((person: any) => person.displayName).sort(), ['Alice', 'Bob']);
    assert.deepEqual(hostReport.body.recording, { enabled: false, jobs: [],
      note: 'Recording was disabled for this meeting, so this application started no recordings.' });
    for (const secret of [alice.code, bob.code, alice.cookie().split('=')[1], readToken]) {
      assert.ok(!hostReport.text.includes(secret), 'reports hold no codes, session tokens, or credentials');
    }
  } finally {
    await demo.close();
  }
});

test('a withdrawal saved while the acceptance waits for Ledger stays current, and the history keeps both', async () => {
  // Ledger makes the first write readable after 1.5 s, longer than the demo's read-back wait.
  const demo = await startDemo({ firstIngestionDelayMs: 1_500 });
  try {
    const { people: [alice], sessionId } = await meetingWith(demo, 'Alice');
    assert.equal((await alice.decide(sessionId, 'accept', 0)).status, 200);
    let view = await alice.snapshot(sessionId);
    assert.equal(view.participants[0].decision?.choice, 'accept');
    assert.equal(view.participants[0].confirmation?.state, 'pending');
    assert.deepEqual(view.participants[0].permission, { allowed: false, because: 'unconfirmed' });

    // The withdrawal does not wait for the acceptance's receipt.
    const started = Date.now();
    const withdrawal = randomUUID();
    const withdrawn = await alice.decide(sessionId, 'withdraw', 1, withdrawal);
    assert.equal(withdrawn.status, 200, withdrawn.text);
    assert.ok(Date.now() - started < 1_000, 'saved without waiting for Ledger');
    view = await alice.snapshot(sessionId);
    assert.equal(view.participants[0].decision?.choice, 'withdraw');
    assert.deepEqual(view.participants[0].permission, { allowed: false, because: 'withdrawn' });

    // A retried click returns its first result; a stale page saves nothing.
    const repeated = await alice.decide(sessionId, 'withdraw', 1, withdrawal);
    assert.equal(repeated.status, 200);
    assert.equal(repeated.body.submissionId, withdrawn.body.submissionId);
    assert.equal((await alice.decide(sessionId, 'accept', 1)).status, 409);
    assert.equal((await alice.decide(sessionId, 'withdraw', 2)).status, 409, 'there is no acceptance to withdraw');
    assert.equal(demo.writes(), 2);

    // The acceptance is confirmed late, and the withdrawal stays current throughout.
    await eventually(async () => {
      const latest = await alice.snapshot(sessionId);
      assert.equal(latest.participants[0].decision?.choice, 'withdraw');
      return latest.history.every((entry) => entry.confirmation === 'confirmed');
    }, 'both receipts to be confirmed');
    view = await alice.snapshot(sessionId);
    assert.deepEqual(view.history.map((entry) => [entry.choice, entry.revision, entry.outcome, entry.confirmation]),
      [['accept', 1, 'saved', 'confirmed'], ['withdraw', 2, 'saved', 'confirmed']]);
    assert.deepEqual(view.participants[0].permission, { allowed: false, because: 'withdrawn' });
    const report = (await alice.get(`/api/demo/sessions/${sessionId}/report`)).body;
    assert.deepEqual(report.decisionHistory.map((entry: any) => [entry.choice, entry.ledgerConfirmation]),
      [['accept', 'confirmed'], ['withdraw', 'confirmed']]);
    assert.ok(report.decisionHistory.every((entry: any) => typeof entry.ledgerRecordId === 'string'));
    assert.equal(report.availability.complete, false, 'the meeting has not ended');
    assert.equal(demo.writes(), 2, 'nothing was sent to Ledger again');
  } finally {
    await demo.close();
  }
});

test('an ended meeting refuses new choices, and the next meeting starts with no decisions', async () => {
  const demo = await startDemo();
  try {
    const { host, people: [alice], sessionId: meetingA } = await meetingWith(demo, 'Alice');
    assert.equal((await alice.decide(meetingA, 'accept', 0)).status, 200);
    await eventually(async () => (await alice.snapshot(meetingA)).participants[0].permission.allowed, 'the acceptance to permit recording');

    const ended = await host.post(`/api/demo/sessions/${meetingA}/end`);
    assert.equal(ended.body.status, 'closed', ended.text);
    assert.equal((await alice.decide(meetingA, 'withdraw', 1)).status, 409);
    const closed = await alice.snapshot(meetingA);
    assert.equal(closed.meeting.status, 'closed');
    assert.equal(closed.participants[0].decision?.choice, 'accept', 'the last saved choice, from the history');
    assert.deepEqual(closed.participants[0].permission, { allowed: false, because: 'meeting-ended' });

    const meetingB = (await host.post('/api/demo/sessions', { label: 'Meeting B' })).body.sessionId;
    assert.notEqual(meetingB, meetingA);
    assert.equal((await host.post('/api/demo/sessions', {})).status, 409, 'one meeting runs at a time');
    assert.equal((await alice.get('/api/demo/me')).body.meetings[0].sessionId, meetingB);
    const fresh = await alice.snapshot(meetingB);
    assert.equal(fresh.participants[0].decision, null);
    assert.deepEqual(fresh.participants[0].permission, { allowed: false, because: 'missing' });
    assert.deepEqual(fresh.history, []);

    const reportA = (await alice.get(`/api/demo/sessions/${meetingA}/report`)).body;
    assert.deepEqual(reportA.decisionHistory.map((entry: any) => entry.choice), ['accept']);
    assert.deepEqual(reportA.availability, { complete: true, issues: [] });
  } finally {
    await demo.close();
  }
});

// Guest links: the host creates them on the host page, and each guest signs in once with the name
// they type. Every sign-in here counts toward the limit of ten tries per address.

async function signedInHost(demo: Demo) {
  const host = demo.browser();
  assert.equal((await host.signIn((await demo.invite('host', 'Host')).code)).status, 200);
  return host;
}

async function newGuestLink(host: ReturnType<typeof browser>): Promise<GuestInvitation> {
  const created = await host.post('/api/demo/guests');
  assert.equal(created.status, 201, created.text);
  return created.body;
}

test('guest links: only the host creates one, and the guest signs in once with the name they type', async () => {
  const demo = await startDemo();
  try {
    const host = await signedInHost(demo);
    const alice = demo.browser();
    const aliceInvitation = await demo.invite('participant', 'Alice');
    assert.equal((await alice.signIn(aliceInvitation.code)).status, 200);
    assert.equal((await alice.post('/api/demo/guests')).status, 403);
    assert.equal((await alice.get('/api/demo/guests')).status, 403);
    assert.equal((await alice.post('/api/demo/guests/revoke', { participantId: aliceInvitation.participantId })).status, 403);
    const visitor = demo.browser();
    assert.equal((await visitor.post('/api/demo/guests')).status, 401);
    assert.equal((await visitor.get('/api/demo/guests')).status, 401);
    const withoutCsrf = await send(demo.port, 'POST', '/api/demo/guests', { cookie: host.cookie(), body: {}, headers: { Origin: origin } });
    assert.equal(withoutCsrf.status, 403);
    assert.equal(withoutCsrf.body.error.code, 'csrf');
    assert.equal((await host.post('/api/demo/guests', { displayName: 'Zoë' })).status, 400, 'the host does not choose the name');
    assert.deepEqual((await host.get('/api/demo/guests')).body, { guests: [], limit: MAX_PARTICIPANTS }, 'refused requests created nothing');

    const link = await newGuestLink(host);
    assert.equal(link.link, `${origin}/#guest=${link.code}`);
    assert.match(link.participantId, /^p-[0-9a-f]{12}$/);
    assert.equal(link.joinsOpenMeeting, false);
    assert.ok(Date.parse(link.expiresAt) > Date.now() + 23 * 3_600_000, 'a link lasts a day');

    // Without a name the code is refused but not used up.
    const zoe = demo.browser();
    for (const displayName of [undefined, '   ']) {
      const reply = await zoe.signIn(link.code, displayName);
      assert.equal(reply.status, 400, reply.text);
      assert.equal(reply.body.error.code, 'name-required');
      assert.equal(reply.headers['set-cookie'], undefined);
    }
    for (const displayName of ['<b>', 'x'.repeat(41)]) {
      const reply = await zoe.signIn(link.code, displayName);
      assert.equal(reply.status, 400, reply.text);
      assert.deepEqual(reply.body.error, { code: 'invalid-name', message: NAME_RULE_TEXT });
    }
    const signedIn = await zoe.signIn(link.code, '  Zoë   Ng ');
    assert.equal(signedIn.status, 200, signedIn.text);
    const me = (await zoe.get('/api/demo/me')).body;
    assert.deepEqual([me.signedIn, me.role, me.displayName, me.participantId], [true, 'participant', 'Zoë Ng', link.participantId]);
    const reused = await demo.browser().signIn(link.code, 'Someone Else');
    assert.equal(reused.status, 401);
    assert.equal(reused.body.error.code, 'invalid-code');

    // An operator's invitation keeps the name the operator gave.
    const bob = demo.browser();
    assert.equal((await bob.signIn((await demo.invite('participant', 'Bob')).code, 'Robert')).status, 200);
    assert.equal((await bob.get('/api/demo/me')).body.displayName, 'Bob');
    assert.ok(demo.logs.every((line) => !line.includes(link.code)), 'codes are never logged');
  } finally {
    await demo.close();
  }
});

test('a meeting can start with nobody invited, and a guest who signs in while it is open joins it at once', async () => {
  const demo = await startDemo();
  try {
    const host = await signedInHost(demo);
    const created = await host.post('/api/demo/sessions', { label: 'Open call' });
    assert.equal(created.status, 201, created.text);
    const sessionId: string = created.body.sessionId;
    const empty = await host.snapshot(sessionId);
    assert.deepEqual([empty.participants, empty.history], [[], []]);
    const emptyReport = await host.get(`/api/demo/sessions/${sessionId}/report`);
    assert.equal(emptyReport.status, 200, emptyReport.text);
    assert.deepEqual(emptyReport.body.coverage, { kind: 'meeting', participants: [] });

    const link = await newGuestLink(host);
    assert.equal(link.joinsOpenMeeting, true);
    const guest = demo.browser();
    assert.equal((await guest.signIn(link.code, 'Zoë Ng')).status, 200);
    assert.deepEqual((await host.snapshot(sessionId)).participants.map((person) => [person.participantId, person.displayName]),
      [[link.participantId, 'Zoë Ng']]);
    assert.deepEqual((await guest.get('/api/demo/me')).body.meetings.map((meeting: { sessionId: string }) => meeting.sessionId), [sessionId]);

    assert.equal((await guest.decide(sessionId, 'accept', 0)).status, 200);
    await eventually(async () => (await guest.snapshot(sessionId)).participants[0].confirmation?.state === 'confirmed', 'the guest\'s receipt');
    const report = await host.get(`/api/demo/sessions/${sessionId}/report`);
    assert.deepEqual(report.body.coverage.participants, [{ participantId: link.participantId, displayName: 'Zoë Ng' }]);
    assert.deepEqual(report.body.decisionHistory.map((entry: any) => [entry.participantId, entry.choice, entry.ledgerConfirmation]),
      [[link.participantId, 'accept', 'confirmed']]);
    assert.ok(!report.text.includes(link.code), 'reports hold no codes');
  } finally {
    await demo.close();
  }
});

test('a guest who misses the open meeting while signing in, as when they sign in just as it opens, is added at their next check', async () => {
  const demo = await startDemo();
  try {
    const host = await signedInHost(demo);
    const sessionId: string = (await host.post('/api/demo/sessions', {})).body.sessionId;
    const link = await newGuestLink(host);
    const guest = demo.browser();
    assert.equal((await guest.signIn(link.code, 'Late Lark')).status, 200);
    // As if the sign-in and the meeting's opening crossed: the meeting does not list the guest.
    await demo.db.query(`UPDATE meeting_demo_meetings SET roster = '[]' WHERE session_id = $1`, [sessionId]);
    assert.deepEqual((await host.snapshot(sessionId)).participants, []);

    const me = await guest.get('/api/demo/me');
    assert.deepEqual(me.body.meetings.map((meeting: { sessionId: string }) => meeting.sessionId), [sessionId]);
    assert.deepEqual((await host.snapshot(sessionId)).participants.map((person) => [person.participantId, person.displayName]),
      [[link.participantId, 'Late Lark']]);
    await guest.get('/api/demo/me');
    assert.equal((await host.snapshot(sessionId)).participants.length, 1, 'checking again adds no one twice');

    // Someone the operator invited after the meeting opened is not added this way.
    const carol = demo.browser();
    assert.equal((await carol.signIn((await demo.invite('participant', 'Carol')).code)).status, 200);
    assert.deepEqual((await carol.get('/api/demo/me')).body.meetings, []);
  } finally {
    await demo.close();
  }
});

test('a guest whose session ended no longer takes a place and is not added to later meetings', async () => {
  const demo = await startDemo();
  try {
    const host = await signedInHost(demo);
    const staying = await newGuestLink(host);
    const leaving = await newGuestLink(host);
    const leavingGuest = demo.browser();
    assert.equal((await demo.browser().signIn(staying.code, 'Stays On')).status, 200);
    assert.equal((await leavingGuest.signIn(leaving.code, 'Signs Out')).status, 200);
    for (let index = 0; index < MAX_PARTICIPANTS - 2; index += 1) await demo.invite('participant', `Person ${index}`);
    assert.equal((await host.post('/api/demo/guests')).status, 409, 'every place is taken');

    assert.equal((await leavingGuest.post('/api/demo/logout')).status, 200);
    // Their used code can never sign them in again, so their place is free.
    assert.equal((await demo.browser().signIn(leaving.code, 'Signs Out')).status, 401);
    const freed = await host.post('/api/demo/guests');
    assert.equal(freed.status, 201, freed.text);

    const sessionId: string = (await host.post('/api/demo/sessions', {})).body.sessionId;
    const listed = (await host.snapshot(sessionId)).participants.map((person) => person.participantId);
    assert.ok(listed.includes(staying.participantId));
    assert.ok(!listed.includes(leaving.participantId), 'a guest who left is not added');
    assert.equal(listed.length, MAX_PARTICIPANTS - 1, 'the operator\'s invitations and the guest still signed in');
  } finally {
    await demo.close();
  }
});

test('a meeting opens with the guests who signed in before it; an unused guest link adds its guest only once they sign in', async () => {
  const demo = await startDemo();
  try {
    const host = await signedInHost(demo);
    const early = await newGuestLink(host);
    const waiting = await newGuestLink(host);
    const earlyGuest = demo.browser();
    assert.equal((await earlyGuest.signIn(early.code, 'Early Bird')).status, 200);
    assert.deepEqual((await earlyGuest.get('/api/demo/me')).body.meetings, []);

    const created = await host.post('/api/demo/sessions', {});
    assert.equal(created.status, 201, created.text);
    const sessionId: string = created.body.sessionId;
    const names = async (id = sessionId) => (await host.snapshot(id)).participants.map((person) => person.displayName).sort();
    assert.deepEqual(await names(), ['Early Bird'], 'a link nobody has used adds nobody');
    assert.deepEqual((await earlyGuest.get('/api/demo/me')).body.meetings.map((meeting: { sessionId: string }) => meeting.sessionId), [sessionId]);

    const lateGuest = demo.browser();
    assert.equal((await lateGuest.signIn(waiting.code, 'Late Comer')).status, 200);
    assert.deepEqual(await names(), ['Early Bird', 'Late Comer']);
    // An operator's invitation issued while the meeting is open does not join it.
    const carol = demo.browser();
    assert.equal((await carol.signIn((await demo.invite('participant', 'Carol')).code)).status, 200);
    assert.equal((await carol.get(`/api/demo/sessions/${sessionId}`)).status, 404);
    assert.deepEqual(await names(), ['Early Bird', 'Late Comer']);

    // The next meeting opens with everyone who holds a current invitation.
    assert.equal((await host.post(`/api/demo/sessions/${sessionId}/end`)).status, 200);
    const next = await host.post('/api/demo/sessions', {});
    assert.equal(next.status, 201, next.text);
    assert.deepEqual(await names(next.body.sessionId), ['Carol', 'Early Bird', 'Late Comer']);
  } finally {
    await demo.close();
  }
});

test('the guest list shows whether each guest is waiting, joined, left, revoked, or expired, and a name only once they chose one', async () => {
  const demo = await startDemo();
  try {
    const host = await signedInHost(demo);
    const waiting = await newGuestLink(host);
    const joined = await newGuestLink(host);
    const left = await newGuestLink(host);
    const revoked = await newGuestLink(host);
    const expired = await newGuestLink(host);
    const old = await newGuestLink(host);
    assert.equal((await demo.browser().signIn(joined.code, 'Joined Guest')).status, 200);
    const leaving = demo.browser();
    assert.equal((await leaving.signIn(left.code, 'Leaving Guest')).status, 200);
    assert.equal((await leaving.post('/api/demo/logout')).status, 200);
    assert.equal((await host.post('/api/demo/guests/revoke', { participantId: revoked.participantId })).status, 200);
    // One link ran out an hour ago and is still listed; one ran out two days ago and is not.
    const age = (participantId: string, modifier: string) => demo.db.query(`UPDATE meeting_demo_invitations
      SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', expires_at, $2) WHERE participant_id = $1`, [participantId, modifier]);
    await age(expired.participantId, '-25 hours');
    await age(old.participantId, '-3 days');

    const reply = await host.get('/api/demo/guests');
    assert.equal(reply.status, 200, reply.text);
    const list: GuestList = reply.body;
    assert.equal(list.limit, MAX_PARTICIPANTS);
    // Links made within the same millisecond share a creation time, so their order is checked by time.
    const byId = (rows: (string | null)[][]) => [...rows].sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    assert.deepEqual(byId(list.guests.map((guest) => [guest.participantId, guest.status, guest.displayName])), byId([
      [expired.participantId, 'expired', null],
      [revoked.participantId, 'revoked', null],
      [left.participantId, 'left', 'Leaving Guest'],
      [joined.participantId, 'joined', 'Joined Guest'],
      [waiting.participantId, 'waiting', null],
    ]));
    // Current links (waiting or joined) come first, then ended ones; each group newest first.
    const current = list.guests.filter((guest) => guest.status === 'waiting' || guest.status === 'joined');
    assert.deepEqual(list.guests.slice(0, current.length), current, 'current links first');
    const newestFirst = (rows: GuestList['guests']) => rows.every((guest, index) => index === 0 || rows[index - 1].createdAt >= guest.createdAt);
    assert.ok(newestFirst(current) && newestFirst(list.guests.slice(current.length)), 'newest first within each group');
    const isoTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
    assert.ok(list.guests.every((guest) => isoTime.test(guest.createdAt) && isoTime.test(guest.expiresAt)));
    assert.ok(![waiting, joined, left].some((link) => reply.text.includes(link.code)), 'the list never shows a code');
  } finally {
    await demo.close();
  }
});

test('the guest list always shows every current guest, however many newer links ended', async () => {
  const demo = await startDemo();
  try {
    const host = await signedInHost(demo);
    const link = await newGuestLink(host);
    assert.equal((await demo.browser().signIn(link.code, 'Long Stay')).status, 200);
    // A busy day: a hundred newer links that were revoked.
    await demo.db.query(`WITH RECURSIVE series (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM series WHERE n < 100)
      INSERT INTO meeting_demo_invitations (customer_id, ledger_id, invitation_id,
        code_sha256, role, participant_id, display_name, guest, expires_at, created_at, revoked_at)
      SELECT customer_id, ledger_id, lower(hex(randomblob(16))), lower(hex(randomblob(32))), 'participant', 'p-ended-' || n, 'Guest',
        1, expires_at, strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+' || n || ' seconds'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM meeting_demo_invitations, series WHERE participant_id = $1`, [link.participantId]);
    const guests: GuestList['guests'] = (await host.get('/api/demo/guests')).body.guests;
    assert.equal(guests.length, 100);
    assert.deepEqual([guests[0].participantId, guests[0].status, guests[0].displayName], [link.participantId, 'joined', 'Long Stay']);
    assert.ok(guests.slice(1).every((guest) => guest.status === 'revoked'));
  } finally {
    await demo.close();
  }
});

test('revoking a guest ends their session at once, and the host page can revoke only guests', async () => {
  const demo = await startDemo();
  try {
    const { host, people: [alice], sessionId } = await meetingWith(demo, 'Alice');
    const link = await newGuestLink(host);
    const guest = demo.browser();
    assert.equal((await guest.signIn(link.code, 'Zoë Ng')).status, 200);
    assert.equal((await guest.decide(sessionId, 'accept', 0)).status, 200);

    assert.equal((await host.post('/api/demo/guests/revoke', {})).body.error.code, 'invalid-request');
    assert.equal((await host.post('/api/demo/guests/revoke', { participantId: 'Not an ID' })).status, 400);
    // An operator's invitation is the operator's to revoke.
    const notGuest = await host.post('/api/demo/guests/revoke', { participantId: alice.id });
    assert.equal(notGuest.status, 404);
    assert.deepEqual(notGuest.body.error, { code: 'guest-not-found', message: 'No guest has that ID.' });
    assert.equal((await alice.get('/api/demo/me')).body.signedIn, true);

    const revoked = await host.post('/api/demo/guests/revoke', { participantId: link.participantId });
    assert.equal(revoked.status, 200, revoked.text);
    assert.match(revoked.body.message, /signed out/);
    assert.deepEqual((await guest.get('/api/demo/me')).body, { signedIn: false });
    assert.equal((await guest.get(`/api/demo/sessions/${sessionId}`)).status, 401);
    assert.equal((await guest.decide(sessionId, 'withdraw', 1)).status, 401);
    const again = await host.post('/api/demo/guests/revoke', { participantId: link.participantId });
    assert.deepEqual([again.status, again.body.message], [200, 'That guest was already revoked.']);
    assert.deepEqual((await host.get('/api/demo/guests')).body.guests.map((item: { participantId: string; status: string }) =>
      [item.participantId, item.status]), [[link.participantId, 'revoked']]);
    // The decision they saved stays in the meeting's history.
    assert.deepEqual((await host.snapshot(sessionId)).history.map((entry) => [entry.participantId, entry.choice]), [[link.participantId, 'accept']]);

    // A revoked link that was never used no longer works, with or without a name.
    const unused = await newGuestLink(host);
    assert.equal((await host.post('/api/demo/guests/revoke', { participantId: unused.participantId })).status, 200);
    assert.equal((await demo.browser().signIn(unused.code)).status, 401);
    assert.equal((await demo.browser().signIn(unused.code, 'Zoë Ng')).status, 401);
  } finally {
    await demo.close();
  }
});

test('guest links stop at the participant limit, counting guests who have not signed in, until the host revokes one', async () => {
  const demo = await startDemo();
  try {
    const host = await signedInHost(demo);
    const invited: string[] = [];
    for (let count = 1; count < MAX_PARTICIPANTS; count += 1) invited.push((await demo.invite('participant', `Person ${count}`)).participantId!);
    const last = await newGuestLink(host);
    const refused = await host.post('/api/demo/guests');
    assert.equal(refused.status, 409, refused.text);
    assert.deepEqual(refused.body.error, {
      code: 'too-many-participants',
      message: `Up to ${MAX_PARTICIPANTS} people can be invited at a time. Revoke a guest first.`,
    });
    assert.equal((await host.post('/api/demo/guests/revoke', { participantId: last.participantId })).status, 200);
    const replacement = await newGuestLink(host);

    // An open meeting keeps everyone it opened with. A link is refused while they and the guests
    // still to sign in would fill it, even after one of them lost access.
    const created = await host.post('/api/demo/sessions', {});
    assert.equal(created.status, 201, created.text);
    assert.equal((await host.snapshot(created.body.sessionId)).participants.length, MAX_PARTICIPANTS - 1);
    assert.equal(await demo.revoke(invited[0]), 1);
    const full = await host.post('/api/demo/guests');
    assert.equal(full.status, 409, 'the meeting holds 49 and one guest is still to sign in');
    assert.equal(full.body.error.code, 'meeting-full', 'revoking someone in the meeting would not free a place, so it says so');
    assert.equal((await host.post('/api/demo/guests/revoke', { participantId: replacement.participantId })).status, 200);
    assert.equal((await host.post('/api/demo/guests')).status, 201);
  } finally {
    await demo.close();
  }
});

test('guests who sign in at the same moment during an open meeting all join it', async () => {
  const demo = await startDemo();
  try {
    const host = await signedInHost(demo);
    const created = await host.post('/api/demo/sessions', {});
    assert.equal(created.status, 201, created.text);
    const links: GuestInvitation[] = [];
    for (let count = 0; count < 5; count += 1) links.push(await newGuestLink(host));
    const replies = await Promise.all(links.map((link, index) => demo.browser().signIn(link.code, `Guest ${index + 1}`)));
    assert.deepEqual(replies.map((reply) => reply.status), [200, 200, 200, 200, 200]);
    const participants = (await host.snapshot(created.body.sessionId)).participants;
    assert.deepEqual(participants.map((person) => person.participantId).sort(), links.map((link) => link.participantId).sort());
    assert.deepEqual(participants.map((person) => person.displayName).sort(), ['Guest 1', 'Guest 2', 'Guest 3', 'Guest 4', 'Guest 5']);
  } finally {
    await demo.close();
  }
});

test('after a restart the same browser session sees the saved state, and a withdrawal the restart interrupted is not saved and keeps recording blocked', async () => {
  const demo = await startDemo();
  try {
    const { people: [alice], sessionId } = await meetingWith(demo, 'Alice');
    assert.equal((await alice.decide(sessionId, 'accept', 0)).status, 200);
    await eventually(async () => (await alice.snapshot(sessionId)).participants[0].permission.allowed, 'the acceptance to permit recording');
    // A request the stopped process was still saving.
    await demo.db.query(`INSERT INTO meeting_demo_requests (customer_id, ledger_id, session_id,
      participant_id, purpose_id, request_id, notice_version, revision, choice, state)
      VALUES ('demo-customer', $1, $2, $3, 'meeting-recording', $4, 'demo-notice-1', 2, 'withdraw', 'submitting')`,
    [ledgerId, sessionId, alice.id, randomUUID()]);

    await demo.restart();
    const view = await alice.snapshot(sessionId);
    assert.equal(view.participants[0].decision?.choice, 'accept');
    assert.equal(view.participants[0].confirmation?.state, 'confirmed');
    // A decision is installed only together with its request link, so the request was not saved.
    // The acceptance is still the current decision, but the newer withdrawal keeps recording blocked.
    assert.deepEqual(view.participants[0].permission, { allowed: false, because: 'withdrawal-not-saved' });
    const interrupted = view.history.find((entry) => entry.revision === 2);
    assert.deepEqual([interrupted?.outcome, interrupted?.reason, interrupted?.confirmation], ['not-saved', 'interrupted', 'not-sent']);
    const report = (await alice.get(`/api/demo/sessions/${sessionId}/report`)).body;
    assert.deepEqual(report.requestsNotSaved.map((entry: any) => [entry.choice, entry.outcome, entry.reason]),
      [['withdraw', 'not-saved', 'interrupted']]);
    assert.equal(report.availability.complete, false);

    assert.equal((await alice.decide(sessionId, 'withdraw', 1)).status, 200, 'choosing again is never blocked by the interrupted request');
    assert.deepEqual((await alice.snapshot(sessionId)).participants[0].permission, { allowed: false, because: 'withdrawn' });
  } finally {
    await demo.close();
  }
});

// A decision request is saved in this application's history before the integration installs the
// decision. These tests inject database failures between and around those two steps.

test('a withdrawal whose decision could not be installed is answered as not saved and keeps recording blocked, across a restart, until a choice is saved again', async () => {
  const demo = await startDemo();
  try {
    const { host, people: [alice], sessionId } = await meetingWith(demo, 'Alice');
    assert.equal((await alice.decide(sessionId, 'accept', 0)).status, 200);
    await eventually(async () => (await alice.snapshot(sessionId)).participants[0].permission.allowed, 'the acceptance to permit recording');

    // The withdrawal's request is saved in the history, then installing its decision fails.
    demo.faults.failNext(INSTALL_DECISION);
    const withdrawal = randomUUID();
    const failed = await alice.decide(sessionId, 'withdraw', 1, withdrawal);
    const view = await alice.snapshot(sessionId);
    const entry = view.history.find((item) => item.requestId === withdrawal);
    assert.deepEqual({
      answer: [failed.status, failed.body?.error?.code],
      decision: view.participants[0].decision?.choice,
      permission: view.participants[0].permission,
      withdrawal: [entry?.outcome, entry?.reason, entry?.confirmation],
    }, {
      answer: [503, 'not-saved'],
      // Truthfully, the acceptance is still the current decision; it no longer permits recording.
      decision: 'accept',
      permission: { allowed: false, because: 'withdrawal-not-saved' },
      withdrawal: ['not-saved', 'storage-error', 'not-sent'],
    });
    assert.match(failed.body.error.message, /stays blocked/);
    assert.equal(demo.writes(), 1, 'nothing was sent to Ledger for the withdrawal');
    const hostView = await host.snapshot(sessionId);
    assert.deepEqual(hostView.participants.find((person) => person.participantId === alice.id)?.permission,
      { allowed: false, because: 'withdrawal-not-saved' });

    // The outcome is exact: retrying the same click answers not saved again.
    const retried = await alice.decide(sessionId, 'withdraw', 1, withdrawal);
    assert.deepEqual([retried.status, retried.body?.error?.code], [503, 'not-saved']);

    // The hold is derived from stored rows, so it survives a restart.
    await demo.restart();
    assert.deepEqual((await alice.snapshot(sessionId)).participants[0].permission, { allowed: false, because: 'withdrawal-not-saved' });

    // Choosing Withdraw again saves it, which ends the hold.
    const again = await alice.decide(sessionId, 'withdraw', 1);
    assert.equal(again.status, 200, again.text);
    const after = await alice.snapshot(sessionId);
    assert.equal(after.participants[0].decision?.choice, 'withdraw');
    assert.deepEqual(after.participants[0].permission, { allowed: false, because: 'withdrawn' });
    assert.deepEqual(after.history.map((item) => [item.choice, item.revision, item.outcome]),
      [['accept', 1, 'saved'], ['withdraw', 2, 'not-saved'], ['withdraw', 2, 'saved']]);
    const report = (await alice.get(`/api/demo/sessions/${sessionId}/report`)).body;
    assert.deepEqual(report.requestsNotSaved.map((item: any) => [item.choice, item.attemptedRevision, item.outcome, item.reason]),
      [['withdraw', 2, 'not-saved', 'storage-error']]);
    assert.equal(demo.writes(), 2);
  } finally {
    await demo.close();
  }
});

test('a request is linked in the same local transaction that installs its decision, so a failed link installs nothing', async () => {
  const demo = await startDemo();
  try {
    const { people: [alice], sessionId } = await meetingWith(demo, 'Alice');
    demo.faults.failNext(LINK_REQUEST);
    const first = await alice.decide(sessionId, 'accept', 0);
    const view = await alice.snapshot(sessionId);
    const report = (await alice.get(`/api/demo/sessions/${sessionId}/report`)).body;
    assert.deepEqual({
      answer: [first.status, first.body?.error?.code ?? first.body?.outcome],
      decision: view.participants[0].decision,
      history: view.history.map((entry) => [entry.choice, entry.outcome, entry.reason, entry.submissionId]),
      receiptsWithoutRequest: report.receiptsWithoutRequest.length,
    }, {
      answer: [503, 'not-saved'],
      decision: null,
      history: [['accept', 'not-saved', 'storage-error', null]],
      receiptsWithoutRequest: 0,
    });
    assert.equal(demo.writes(), 0, 'nothing was sent to Ledger');

    const again = await alice.decide(sessionId, 'accept', 0);
    assert.equal(again.status, 200, again.text);
    const saved = await alice.snapshot(sessionId);
    assert.deepEqual(saved.history.map((entry) => [entry.choice, entry.outcome, entry.submissionId]),
      [['accept', 'not-saved', null], ['accept', 'saved', again.body.submissionId]]);
    assert.deepEqual((await alice.get(`/api/demo/sessions/${sessionId}/report`)).body.receiptsWithoutRequest, []);
  } finally {
    await demo.close();
  }
});

test('every saved decision stays linked to its request, so the follow-up also confirms an acceptance a withdrawal replaced', async () => {
  // Ledger makes the first write readable after 1.5 s, longer than the demo's read-back wait.
  const demo = await startDemo({ firstIngestionDelayMs: 1_500 });
  try {
    const { people: [alice], sessionId } = await meetingWith(demo, 'Alice');
    // The reported sequence: linking the acceptance to its request fails, then Alice withdraws.
    demo.faults.failNext(LINK_REQUEST);
    await choose(alice, sessionId, 'accept');
    await choose(alice, sessionId, 'withdraw');
    // Both Ledger records become readable, and the follow-up reads the replaced acceptance again.
    await settles(async () => {
      const report = (await alice.get(`/api/demo/sessions/${sessionId}/report`)).body;
      assert.deepEqual({
        decisionHistory: report.decisionHistory.map((entry: any) => [entry.choice, entry.ledgerConfirmation]),
        receiptsWithoutRequest: report.receiptsWithoutRequest.map((entry: any) => [entry.ledgerConfirmation]),
      }, {
        decisionHistory: [['accept', 'confirmed'], ['withdraw', 'confirmed']],
        receiptsWithoutRequest: [],
      });
    });
    assert.equal(demo.writes(), 2, 'each saved decision was sent to Ledger once');
  } finally {
    await demo.close();
  }
});

test('when the reply to COMMIT is lost, the request is answered from the committed row and Ledger receives the decision once', async () => {
  const demo = await startDemo();
  try {
    const { people: [alice], sessionId } = await meetingWith(demo, 'Alice');
    demo.faults.loseNextCommitReply();
    const saved = await alice.decide(sessionId, 'accept', 0);
    assert.equal(saved.status, 200, saved.text);
    assert.equal(demo.faults.armed(), 0, 'the installation committed, and the server saw an error instead of the reply');
    await eventually(async () => (await alice.snapshot(sessionId)).participants[0].permission.allowed, 'the acceptance to permit recording');
    const view = await alice.snapshot(sessionId);
    assert.deepEqual(view.history.map((entry) => [entry.choice, entry.outcome, entry.submissionId, entry.confirmation]),
      [['accept', 'saved', saved.body.submissionId, 'confirmed']]);
    assert.equal(demo.writes(), 1);
  } finally {
    await demo.close();
  }
});

test('when the reply to COMMIT is lost and the first read of the request fails too, it is read again and Ledger still receives the decision', async () => {
  const demo = await startDemo();
  try {
    const { people: [alice], sessionId } = await meetingWith(demo, 'Alice');
    demo.faults.loseNextCommitReply();
    demo.faults.failNext(COMMITTED_READ);
    const saved = await alice.decide(sessionId, 'accept', 0);
    assert.equal(saved.status, 200, saved.text);
    assert.equal(demo.faults.armed(), 0, 'the reply was lost and the first read failed');
    await eventually(async () => (await alice.snapshot(sessionId)).participants[0].permission.allowed, 'the acceptance to permit recording');
    assert.equal(demo.writes(), 1);
  } finally {
    await demo.close();
  }
});

test('when the reply to COMMIT is lost and the request cannot be read again, the decision applies, is never sent to Ledger, and the log says so', async () => {
  const demo = await startDemo();
  try {
    const { people: [alice], sessionId } = await meetingWith(demo, 'Alice');
    demo.faults.loseNextCommitReply();
    for (let read = 0; read < 3; read += 1) demo.faults.failNext(COMMITTED_READ);
    const saved = await alice.decide(sessionId, 'accept', 0);
    assert.equal(saved.status, 200, saved.text);
    assert.equal(demo.faults.armed(), 0);
    // Long enough for a Ledger write to have started, had there been one.
    await delay(300);
    const self = (await alice.snapshot(sessionId)).participants[0];
    assert.deepEqual([self.decision?.choice, self.confirmation?.state, self.permission],
      ['accept', 'unknown', { allowed: false, because: 'unconfirmed' }]);
    assert.equal(demo.writes(), 0);
    assert.ok(demo.logs.some((line) => /not sent to Consent Ledger/.test(line)), demo.logs.join('\n'));
  } finally {
    await demo.close();
  }
});

test('retrying a request whose outcome could not be recorded resolves it exactly, and a decline still being saved keeps recording blocked', async () => {
  const demo = await startDemo();
  try {
    const { people: [bob], sessionId } = await meetingWith(demo, 'Bob');
    // Installing the decline fails, and so does recording that it was not saved.
    demo.faults.failNext(INSTALL_DECISION);
    demo.faults.failNext(RECORD_NOT_SAVED);
    const decline = randomUUID();
    const first = await bob.decide(sessionId, 'decline', 0, decline);
    let view = await bob.snapshot(sessionId);
    assert.deepEqual({
      answer: [first.status, first.body?.error?.code],
      permission: view.participants[0].permission,
      history: view.history.map((entry) => [entry.outcome, entry.reason]),
    }, {
      answer: [503, 'outcome-unknown'],
      permission: { allowed: false, because: 'withdrawal-not-saved' },
      history: [['saving', null]],
    });

    // The same request ID again: the row is resolved once no installation can still hold it.
    const retried = await bob.decide(sessionId, 'decline', 0, decline);
    assert.deepEqual([retried.status, retried.body?.error?.code], [503, 'not-saved']);
    view = await bob.snapshot(sessionId);
    assert.deepEqual(view.history.map((entry) => [entry.outcome, entry.reason]), [['not-saved', 'storage-error']]);
    assert.deepEqual(view.participants[0].permission, { allowed: false, because: 'withdrawal-not-saved' });
    assert.equal(demo.writes(), 0);

    const again = await bob.decide(sessionId, 'decline', 0);
    assert.equal(again.status, 200, again.text);
    assert.deepEqual((await bob.snapshot(sessionId)).participants[0].permission, { allowed: false, because: 'declined' });
  } finally {
    await demo.close();
  }
});

test('a new choice resolves an earlier request whose outcome could not be recorded, rather than being refused as stale', async () => {
  const demo = await startDemo();
  try {
    const { people: [alice], sessionId } = await meetingWith(demo, 'Alice');
    demo.faults.failNext(INSTALL_DECISION);
    demo.faults.failNext(RECORD_NOT_SAVED);
    assert.equal((await alice.decide(sessionId, 'accept', 0)).body?.error?.code, 'outcome-unknown');
    // The page was reloaded, so the next click has a new request ID.
    const next = await alice.decide(sessionId, 'accept', 0);
    assert.equal(next.status, 200, next.text);
    assert.deepEqual((await alice.snapshot(sessionId)).history.map((entry) => [entry.choice, entry.revision, entry.outcome, entry.reason]),
      [['accept', 1, 'not-saved', 'storage-error'], ['accept', 1, 'saved', null]]);
  } finally {
    await demo.close();
  }
});

test('at startup, a current decision the previous version saved without its request link is linked to its exact request, and nothing else is', async () => {
  const demo = await startDemo();
  try {
    const { host, people: [alice, bob, carol], sessionId } = await meetingWith(demo, 'Alice', 'Bob', 'Carol');
    // The previous version linked a request only after the integration saved its decision, and a failed
    // link was only logged: the row stayed submitting, or became unknown after a restart.
    const request = (participantId: string, revision: number, choice: Choice, state: 'submitting' | 'unknown') =>
      demo.db.query(`INSERT INTO meeting_demo_requests (customer_id, ledger_id, session_id,
        participant_id, purpose_id, request_id, notice_version, revision, choice, state, reason)
        VALUES ('demo-customer', $1, $2, $3, 'meeting-recording', $4, 'demo-notice-1', $5, $6, $7, $8)`,
      [ledgerId, sessionId, participantId, randomUUID(), revision, choice, state, state === 'unknown' ? 'interrupted' : null]);
    const store = consentStoreFor({ customerId: 'demo-customer', ledgerId, sqlitePath: ':memory:' }, demo.db);
    async function installed(participantId: string, revision: number, choice: Choice): Promise<string> {
      const submissionId = randomUUID();
      const decision = { sessionId, participantId, purposeId: 'meeting-recording', noticeVersion: 'demo-notice-1', revision, choice };
      assert.equal(await store.install({ submissionId, decision, source: 'ledger', confirmation: { status: 'pending' } }), true);
      return submissionId;
    }
    await request(alice.id, 1, 'accept', 'unknown');
    const aliceAccept = await installed(alice.id, 1, 'accept');
    await request(bob.id, 1, 'accept', 'submitting');
    const bobAccept = await installed(bob.id, 1, 'accept');
    await request(bob.id, 2, 'withdraw', 'submitting');
    const bobWithdraw = await installed(bob.id, 2, 'withdraw');
    // Two requests could be this decision, so neither is linked.
    await request(carol.id, 1, 'decline', 'unknown');
    await request(carol.id, 1, 'decline', 'unknown');
    const carolDecline = await installed(carol.id, 1, 'decline');

    await demo.restart();
    const names = new Map([[alice.id, 'Alice'], [bob.id, 'Bob'], [carol.id, 'Carol']]);
    const report = (await host.get(`/api/demo/sessions/${sessionId}/report`)).body;
    // SQLite's clock has millisecond resolution, so rows written in the same millisecond have no set order.
    const sorted = (entries: any[], fields: (entry: any) => unknown[]) =>
      entries.map(fields).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
    assert.deepEqual({
      saved: sorted(report.decisionHistory, (entry) => [names.get(entry.participantId), entry.choice, entry.revision, entry.submissionId]),
      notSaved: sorted(report.requestsNotSaved, (entry) =>
        [names.get(entry.participantId), entry.choice, entry.attemptedRevision, entry.outcome, entry.reason]),
      withoutRequest: sorted(report.receiptsWithoutRequest, (entry) => [names.get(entry.participantId), entry.submissionId]),
    }, {
      saved: [['Alice', 'accept', 1, aliceAccept], ['Bob', 'withdraw', 2, bobWithdraw]],
      // Bob's acceptance may have been saved (a receipt in his scope has no request), so it stays unknown.
      notSaved: [['Bob', 'accept', 1, 'unknown', 'interrupted'], ['Carol', 'decline', 1, 'unknown', 'interrupted'],
        ['Carol', 'decline', 1, 'unknown', 'interrupted']],
      // A replaced decision is never linked using any other decision.
      withoutRequest: [['Bob', bobAccept], ['Carol', carolDecline]],
    });
    assert.equal(report.availability.complete, false);
    assert.ok(demo.logs.some((line) => /Linked 2 /.test(line)), demo.logs.join('\n'));
    for (const id of [sessionId, alice.id, bob.id, carol.id, aliceAccept, bobAccept, bobWithdraw, carolDecline]) {
      assert.ok(demo.logs.every((line) => !line.includes(id)), 'logs hold counts, never IDs');
    }
  } finally {
    await demo.close();
  }
});

test('at startup, a request interrupted after the upgrade is not saved, even when an older receipt in its scope has no request', async () => {
  const demo = await startDemo();
  try {
    const { host, people: [carol], sessionId } = await meetingWith(demo, 'Carol');
    const request = (revision: number, choice: Choice, state: 'submitting' | 'unknown') =>
      demo.db.query(`INSERT INTO meeting_demo_requests (customer_id, ledger_id, session_id,
        participant_id, purpose_id, request_id, notice_version, revision, choice, state, reason)
        VALUES ('demo-customer', $1, $2, $3, 'meeting-recording', $4, 'demo-notice-1', $5, $6, $7, $8)`,
      [ledgerId, sessionId, carol.id, randomUUID(), revision, choice, state, state === 'unknown' ? 'interrupted' : null]);
    // The previous version left a decline that two requests could be, so its receipt keeps no request.
    await request(1, 'decline', 'unknown');
    await request(1, 'decline', 'unknown');
    const store = consentStoreFor({ customerId: 'demo-customer', ledgerId, sqlitePath: ':memory:' }, demo.db);
    const decision = { sessionId, participantId: carol.id, purposeId: 'meeting-recording', noticeVersion: 'demo-notice-1', revision: 1, choice: 'decline' as const };
    assert.equal(await store.install({ submissionId: randomUUID(), decision, source: 'ledger', confirmation: { status: 'pending' } }), true);
    await demo.restart();

    // After the upgrade, an acceptance reached the history and the server stopped before installing it.
    await request(2, 'accept', 'submitting');
    await demo.restart();
    const report = (await host.get(`/api/demo/sessions/${sessionId}/report`)).body;
    assert.deepEqual(report.requestsNotSaved.map((entry: any) => [entry.choice, entry.attemptedRevision, entry.outcome, entry.reason]),
      [['decline', 1, 'unknown', 'interrupted'], ['decline', 1, 'unknown', 'interrupted'], ['accept', 2, 'not-saved', 'interrupted']]);
    assert.equal(report.receiptsWithoutRequest.length, 1);
  } finally {
    await demo.close();
  }
});

test('recording is a server setting this version refuses to enable, and settings errors never quote values', () => {
  const env = {
    CONSENT_LEDGER_CUSTOMER_ID: 'demo-customer',
    LEDGER_ID: ledgerId,
    CONSENT_LEDGER_SQLITE_PATH: '/srv/demo/consent-ledger.sqlite3',
    LEDGER_BASE_URL: 'https://ledger.invalid',
    LEDGER_READ_TOKEN: 'secret-read-token',
    CONSENT_LEDGER_NOTICE_VERSION: 'demo-notice-1',
    CONSENT_LEDGER_DEMO_NOTICE_FILE: '/approved/notice.txt',
    CONSENT_LEDGER_DEMO_ORIGIN: 'http://localhost:5173',
  };
  const config = loadDemoConfig(env);
  assert.equal(config.recordingEnabled, false);
  assert.equal(config.host, '127.0.0.1', 'listens privately by default');
  assert.throws(() => loadDemoConfig({ ...env, CONSENT_LEDGER_DEMO_RECORDING_ENABLED: 'true' }), ConfigError);
  assert.throws(() => loadDemoConfig({ ...env, CONSENT_LEDGER_DEMO_ORIGIN: 'http://demo.example.com' }), /https/);
  assert.equal(config.sqlitePath, '/srv/demo/consent-ledger.sqlite3');
  assert.throws(() => loadDemoConfig({ ...env, CONSENT_LEDGER_SQLITE_PATH: 'file:secret-password.db' }), (error: Error) =>
    error instanceof ConfigError && !error.message.includes('secret-password'));
  assert.throws(() => loadDemoConfig({ ...env, LEDGER_READ_TOKEN: '' }), /LEDGER_READ_TOKEN is required/);
});

test('real-service operation requires a recording notice file and version, with no default or fallback text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'consent-ledger-notice-'));
  try {
    const noticeFile = join(dir, 'notice.txt');
    await writeFile(noticeFile, 'Test notice text written by this test.\r\n');
    const env: NodeJS.ProcessEnv = {
      CONSENT_LEDGER_CUSTOMER_ID: 'real-customer',
      LEDGER_ID: ledgerId,
      LEDGER_BASE_URL: 'https://ledger.invalid',
      LEDGER_READ_TOKEN: 'secret-read-token',
      CONSENT_LEDGER_NOTICE_VERSION: 'test-notice-1',
      CONSENT_LEDGER_DEMO_NOTICE_FILE: noticeFile,
      CONSENT_LEDGER_DEMO_ORIGIN: 'http://localhost:5173',
      CONSENT_LEDGER_SQLITE_PATH: join(dir, 'data.sqlite3'),
    };
    assert.deepEqual(await readNotice(loadDemoConfig(env)), { version: 'test-notice-1', text: 'Test notice text written by this test.' });

    // A missing notice file setting or version is refused by name.
    const { CONSENT_LEDGER_DEMO_NOTICE_FILE: _file, ...noFile } = env;
    assert.throws(() => loadDemoConfig(noFile), (error: Error) =>
      error instanceof ConfigError && /CONSENT_LEDGER_DEMO_NOTICE_FILE is required/.test(error.message));
    assert.throws(() => loadDemoConfig({ ...env, CONSENT_LEDGER_DEMO_NOTICE_FILE: '  ' }), /CONSENT_LEDGER_DEMO_NOTICE_FILE is required/);
    const { CONSENT_LEDGER_NOTICE_VERSION: _version, ...noVersion } = env;
    assert.throws(() => loadDemoConfig(noVersion), (error: Error) =>
      error instanceof ConfigError && /CONSENT_LEDGER_NOTICE_VERSION is required/.test(error.message));

    // An unreadable or empty file is refused, and nothing stands in for it.
    await assert.rejects(readNotice(loadDemoConfig({ ...env, CONSENT_LEDGER_DEMO_NOTICE_FILE: join(dir, 'missing.txt') })),
      (error: Error) => error instanceof ConfigError && /CONSENT_LEDGER_DEMO_NOTICE_FILE could not be read/.test(error.message));
    const empty = join(dir, 'empty.txt');
    await writeFile(empty, ' \n\r\n\t');
    await assert.rejects(readNotice(loadDemoConfig({ ...env, CONSENT_LEDGER_DEMO_NOTICE_FILE: empty })),
      (error: Error) => error instanceof ConfigError && /CONSENT_LEDGER_DEMO_NOTICE_FILE is empty/.test(error.message));

    // The server itself refuses to start, before it opens the database or contacts any service.
    const base = { ...process.env };
    for (const key of Object.keys(base)) {
      if (key.startsWith('LEDGER_') || key.startsWith('CONSENT_LEDGER_') || key.startsWith('LIVEKIT_')) delete base[key];
    }
    const start = (overrides: NodeJS.ProcessEnv) => promisify(execFile)(process.execPath,
      ['--import', 'tsx', 'demo/server/index.ts'], { cwd: new URL('../../', import.meta.url), env: { ...base, ...overrides }, timeout: 30_000 });
    for (const [overrides, message] of [
      [noFile, /CONSENT_LEDGER_DEMO_NOTICE_FILE is required/],
      [noVersion, /CONSENT_LEDGER_NOTICE_VERSION is required/],
      [{ ...env, CONSENT_LEDGER_DEMO_NOTICE_FILE: empty }, /CONSENT_LEDGER_DEMO_NOTICE_FILE is empty/],
    ] as const) {
      await assert.rejects(start(overrides), (error: Error & { code?: unknown; stderr?: string }) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr ?? '', message);
        return true;
      });
    }
    await assert.rejects(stat(join(dir, 'data.sqlite3')), 'the database was never created');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('status wording never presents an unknown outcome as pending, confirmed, or stopped', () => {
  assert.equal(confirmationState('pending', undefined, false), 'unknown', 'no record ID and no write in flight');
  assert.equal(confirmationState('pending', undefined, true), 'pending');
  assert.equal(confirmationState('pending', 'record-id', false), 'pending');
  assert.equal(confirmationState('unknown', 'record-id', true), 'unknown');
  assert.equal(RECORDING_TEXT.unknown, 'Unknown');
  for (const state of ['unknown', 'stopping', 'failed', 'starting'] as const) {
    assert.doesNotMatch(RECORDING_TEXT[state], /stopped|finished|not started|disabled/i);
  }
});

// Live media and recording, against the local LiveKit stand-in. It checks each API token's
// grants like LiveKit does; a participant egress becomes active once its participant publishes.
const livekitCredentials = { apiKey: 'synthetic-livekit-key', apiSecret: 'synthetic-livekit-secret-for-tests-only' };

async function startMediaDemo(options: { recording: boolean; staticDir?: string; bucketReader?: BucketReader }) {
  const livekit = await startFakeLiveKitServer(livekitCredentials);
  const port = new URL(livekit.url).port;
  const demo = await startDemo({}, {
    livekit: { url: `ws://127.0.0.1:${port}`, apiUrl: livekit.url, ...livekitCredentials },
    recording: options.recording,
    staticDir: options.staticDir,
    bucketReader: options.bucketReader,
  });
  const host = demo.browser();
  const alice = demo.browser();
  const bob = demo.browser();
  const aliceInvite = await demo.invite('participant', 'Alice');
  const bobInvite = await demo.invite('participant', 'Bob');
  await host.signIn((await demo.invite('host', 'Demo host')).code);
  await alice.signIn(aliceInvite.code);
  await bob.signIn(bobInvite.code);
  const created = await host.post('/api/demo/sessions', { label: 'Media meeting' });
  assert.equal(created.status, 201, created.text);
  const sessionId: string = created.body.sessionId;
  // LiveKit creates the room when the first person joins.
  livekit.rooms.add(sessionId);
  return {
    demo, livekit, host, alice, bob, sessionId,
    aliceId: aliceInvite.participantId!, bobId: bobInvite.participantId!,
    egressOf: (identity: string) => livekit.egresses.filter((info) =>
      info.request.case === 'participant' && info.request.value.identity === identity),
    /** Actual recording, as the host's page shows it. */
    async recordingOf(participantId: string) {
      const snapshot = await host.snapshot(sessionId);
      return snapshot.participants.find((person) => person.participantId === participantId)!.recording.state;
    },
    async close() {
      await demo.close();
      await livekit.close();
    },
  };
}

test('live media: only invited people in an open meeting get a join token, as themselves, with microphone and camera only', async () => {
  const staticDir = await mkdtemp(join(tmpdir(), 'consent-ledger-demo-page-'));
  await writeFile(join(staticDir, 'index.html'), '<!doctype html><title>Consent Ledger LiveKit</title>');
  const media = await startMediaDemo({ recording: false, staticDir });
  try {
    const { demo, host, alice, sessionId, aliceId } = media;
    const verifier = new TokenVerifier(livekitCredentials.apiKey, livekitCredentials.apiSecret);
    assert.equal((await alice.get('/api/demo/me')).body.mediaEnabled, true);
    assert.equal((await alice.snapshot(sessionId)).meeting.mediaEnabled, true);

    const joined = await alice.post(`/api/demo/sessions/${sessionId}/media`);
    assert.equal(joined.status, 200, joined.text);
    assert.equal(joined.body.serverUrl, `ws://127.0.0.1:${new URL(media.livekit.url).port}`);
    assert.equal(joined.body.identity, aliceId);
    const claims = await verifier.verify(joined.body.token);
    assert.equal(claims.sub, aliceId);
    assert.equal(claims.name, 'Alice');
    assert.equal(claims.video?.room, sessionId);
    assert.deepEqual(claims.video?.canPublishSources, ['microphone', 'camera']);
    assert.equal(claims.video?.roomRecord, false);

    // The host joins under an identity no participant ID can have, so it is never recorded as one.
    const hostJoin = await host.post(`/api/demo/sessions/${sessionId}/media`);
    assert.equal(hostJoin.status, 200, hostJoin.text);
    assert.match(hostJoin.body.identity, /^host:[0-9a-f]{16}$/);
    assert.equal((await verifier.verify(hostJoin.body.token)).name, 'Demo host');

    // A token is a credential: never without the CSRF token, never from another origin.
    assert.equal((await alice.post(`/api/demo/sessions/${sessionId}/media`, {}, { [CSRF_HEADER]: 'wrong' })).status, 403);
    assert.equal((await alice.post(`/api/demo/sessions/${sessionId}/media`, {}, { Origin: elsewhere })).status, 403);
    // Someone invited after the meeting started is not on its roster.
    const carol = demo.browser();
    await carol.signIn((await demo.invite('participant', 'Carol')).code);
    assert.equal((await carol.post(`/api/demo/sessions/${sessionId}/media`)).status, 404);
    // Recording cannot be turned on when the server cannot record.
    assert.equal((await host.post(`/api/demo/sessions/${sessionId}/recording`, { on: true })).status, 409);

    // Pages may use the camera and microphone and connect to LiveKit; nothing else changes.
    const page = await alice.get('/');
    assert.equal(page.status, 200);
    assert.equal(page.headers['permissions-policy'], 'camera=(self), microphone=(self), geolocation=()');
    const connect = /connect-src ([^;]+);/.exec(String(page.headers['content-security-policy']))?.[1];
    assert.equal(connect, `'self' ${joined.body.serverUrl} ${media.livekit.url}`);

    // Ending the meeting closes its LiveKit room, and no new token is given out.
    assert.equal((await host.post(`/api/demo/sessions/${sessionId}/end`)).status, 200);
    assert.ok(media.livekit.calls.includes('RoomService/DeleteRoom'));
    assert.equal(media.livekit.rooms.has(sessionId), false);
    assert.equal((await alice.post(`/api/demo/sessions/${sessionId}/media`)).status, 409);
  } finally {
    await media.close();
    await rm(staticDir, { recursive: true, force: true });
  }
});

test('without live media the page may not use the camera or microphone and gets no token', async () => {
  const demo = await startDemo();
  try {
    const host = demo.browser();
    await host.signIn((await demo.invite('host', 'Host')).code);
    await demo.invite('participant', 'Alice');
    const me = await host.get('/api/demo/me');
    assert.equal(me.body.mediaEnabled, false);
    assert.equal(me.headers['permissions-policy'], 'camera=(), microphone=(), geolocation=()');
    const created = await host.post('/api/demo/sessions', {});
    const reply = await host.post(`/api/demo/sessions/${created.body.sessionId}/media`);
    assert.equal(reply.status, 409);
    assert.equal(reply.body.error.code, 'media-disabled');
  } finally {
    await demo.close();
  }
});

test('recording settings: recording needs live media and storage, and never falls back to running without them', () => {
  const base = {
    CONSENT_LEDGER_CUSTOMER_ID: 'customer', LEDGER_ID: ledgerId,
    CONSENT_LEDGER_DEMO_ORIGIN: origin, CONSENT_LEDGER_NOTICE_VERSION: 'v1', LEDGER_BASE_URL: 'https://ledger.invalid',
    LEDGER_READ_TOKEN: 'synthetic', CONSENT_LEDGER_DEMO_NOTICE_FILE: 'notice.txt',
  };
  const livekit = { LIVEKIT_URL: 'wss://example.livekit.cloud', LIVEKIT_API_KEY: 'key', LIVEKIT_API_SECRET: 'secret' };
  assert.equal(loadDemoConfig(base).livekit, null);
  assert.throws(() => loadDemoConfig({ ...base, CONSENT_LEDGER_DEMO_MEDIA_ENABLED: 'true' }), /LIVEKIT_URL is required/);
  assert.throws(() => loadDemoConfig({ ...base, ...livekit, CONSENT_LEDGER_DEMO_MEDIA_ENABLED: 'true', LIVEKIT_URL: 'ws://example.livekit.cloud' }), ConfigError);
  const config = loadDemoConfig({ ...base, ...livekit, CONSENT_LEDGER_DEMO_MEDIA_ENABLED: 'true', LIVEKIT_URL: 'https://example.livekit.cloud' });
  assert.deepEqual(config.livekit, { url: 'wss://example.livekit.cloud', apiUrl: 'https://example.livekit.cloud', apiKey: 'key', apiSecret: 'secret' });
  assert.equal(config.recordingEnabled, false);
  assert.throws(() => loadDemoConfig({ ...base, CONSENT_LEDGER_DEMO_RECORDING_ENABLED: 'true' }), /CONSENT_LEDGER_DEMO_MEDIA_ENABLED/);
  assert.throws(() => loadDemoConfig({ ...base, ...livekit, CONSENT_LEDGER_DEMO_MEDIA_ENABLED: 'true', CONSENT_LEDGER_DEMO_RECORDING_ENABLED: 'true' }),
    /LIVEKIT_EGRESS_S3_BUCKET is required/);
  const recording = loadDemoConfig({ ...base, ...livekit, CONSENT_LEDGER_DEMO_MEDIA_ENABLED: 'true', CONSENT_LEDGER_DEMO_RECORDING_ENABLED: 'true',
    LIVEKIT_EGRESS_S3_BUCKET: 'bucket', LIVEKIT_EGRESS_S3_ACCESS_KEY: 'a', LIVEKIT_EGRESS_S3_SECRET: 's', LIVEKIT_EGRESS_S3_REGION: 'r' });
  assert.equal(recording.recordingEnabled, true);
  assert.equal(recording.recordingStorage?.bucket, 'bucket');
  assert.equal(recording.bucketReader, null);
  const recordingEnv = { ...base, ...livekit, CONSENT_LEDGER_DEMO_MEDIA_ENABLED: 'true', CONSENT_LEDGER_DEMO_RECORDING_ENABLED: 'true',
    LIVEKIT_EGRESS_S3_BUCKET: 'bucket', LIVEKIT_EGRESS_S3_ACCESS_KEY: 'a', LIVEKIT_EGRESS_S3_SECRET: 's', LIVEKIT_EGRESS_S3_REGION: 'r' };
  // Viewing uses its own key, never LiveKit's write key, and needs both halves.
  const viewing = loadDemoConfig({ ...recordingEnv, CONSENT_LEDGER_DEMO_BUCKET_READ_ACCESS_KEY: 'ra', CONSENT_LEDGER_DEMO_BUCKET_READ_SECRET: 'rs' });
  assert.deepEqual(viewing.bucketReader, { bucket: 'bucket', endpoint: '', region: 'r', accessKey: 'ra', secret: 'rs' });
  assert.throws(() => loadDemoConfig({ ...recordingEnv, CONSENT_LEDGER_DEMO_BUCKET_READ_ACCESS_KEY: 'ra' }), /both/);
  assert.throws(() => loadDemoConfig({ ...base, CONSENT_LEDGER_DEMO_BUCKET_READ_ACCESS_KEY: 'ra', CONSENT_LEDGER_DEMO_BUCKET_READ_SECRET: 'rs' }), /recording is off/);
  // Cloudflare R2's region is "auto"; it is the default for an R2 endpoint, and other endpoints keep what is set.
  const { LIVEKIT_EGRESS_S3_REGION: _region, ...noRegion } = recordingEnv;
  const r2 = loadDemoConfig({ ...noRegion, LIVEKIT_EGRESS_S3_ENDPOINT: 'https://0123abcd.r2.cloudflarestorage.com' });
  assert.equal(r2.recordingStorage?.region, 'auto');
  assert.equal(loadDemoConfig({ ...noRegion, LIVEKIT_EGRESS_S3_ENDPOINT: 'https://storage.example.com' }).recordingStorage?.region, '');
});

test('recording: a participant is recorded only while the host has it on, their acceptance is confirmed, and they are in the room', async () => {
  // Links are only signed here; nothing contacts this address.
  const bucketReader: BucketReader = { bucket: 'synthetic-bucket', endpoint: 'https://s3.example.invalid', region: '', accessKey: 'synthetic-read', secret: 'synthetic-read-secret' };
  const media = await startMediaDemo({ recording: true, bucketReader });
  try {
    const { host, alice, bob, sessionId, aliceId, bobId, livekit } = media;
    const state = (participantId: string) => media.recordingOf(participantId);
    const confirmed = async (browser: typeof alice) =>
      eventually(async () => (await browser.snapshot(sessionId)).participants[0].confirmation?.state === 'confirmed', 'a confirmed receipt');

    assert.equal((await alice.decide(sessionId, 'accept', 0)).status, 200);
    assert.equal((await bob.decide(sessionId, 'decline', 0)).status, 200);
    await confirmed(alice);
    livekit.join(sessionId, aliceId);
    livekit.join(sessionId, bobId);
    // The host has not turned recording on: nobody is recorded, whatever they chose.
    await delay(300);
    assert.equal(media.egressOf(aliceId).length, 0);
    assert.equal(await state(aliceId), 'not-started');
    assert.equal((await alice.snapshot(sessionId)).meeting.recordingOn, false);

    // Participants cannot turn recording on.
    assert.equal((await alice.post(`/api/demo/sessions/${sessionId}/recording`, { on: true })).status, 403);
    const on = await host.post(`/api/demo/sessions/${sessionId}/recording`, { on: true });
    assert.equal(on.status, 200, on.text);
    assert.equal(on.body.recordingOn, true);
    await eventually(async () => (await state(aliceId)) === 'active', 'Alice to be recorded');
    assert.equal(media.egressOf(aliceId).length, 1);
    // Bob declined: never recorded, though he is in the room.
    assert.equal(media.egressOf(bobId).length, 0);
    assert.equal(await state(bobId), 'not-started');
    // Alice sees her own recording.
    assert.equal((await alice.snapshot(sessionId)).participants[0].recording.state, 'active');

    // Withdrawing stops her recording; the file is finished once LiveKit reports it complete.
    assert.equal((await alice.decide(sessionId, 'withdraw', 1)).status, 200);
    await eventually(async () => (await state(aliceId)) === 'finished', 'Alice\'s recording to finish');
    await delay(300);
    assert.equal(media.egressOf(aliceId).length, 1, 'nothing restarts after a withdrawal');

    // Accepting again records again, as a new recording, once its receipt is confirmed.
    assert.equal((await alice.decide(sessionId, 'accept', 2)).status, 200);
    await eventually(async () => (await state(aliceId)) === 'active', 'a new recording after accepting again');
    assert.equal(media.egressOf(aliceId).length, 2);

    // Turning recording off stops it before the answer; turning it on again starts a new one.
    const off = await host.post(`/api/demo/sessions/${sessionId}/recording`, { on: false });
    assert.equal(off.status, 200, off.text);
    assert.equal(off.body.recordingOn, false);
    assert.notEqual(await state(aliceId), 'active');
    await eventually(async () => (await state(aliceId)) === 'finished', 'the recording to finish after turning it off');
    assert.equal((await host.post(`/api/demo/sessions/${sessionId}/recording`, { on: true })).status, 200);
    await eventually(async () => (await state(aliceId)) === 'active', 'recording again');
    assert.equal(media.egressOf(aliceId).length, 3);

    // Ending the meeting stops every recording and closes the room.
    const ended = await host.post(`/api/demo/sessions/${sessionId}/end`);
    assert.equal(ended.status, 200, ended.text);
    assert.equal(ended.body.status, 'closed');
    assert.equal(livekit.rooms.has(sessionId), false);
    await eventually(async () => (await state(aliceId)) === 'finished', 'the recording to finish after the meeting ended');
    assert.equal((await host.post(`/api/demo/sessions/${sessionId}/recording`, { on: true })).status, 409);
    // Every recording's file name is a random recording ID, never the participant's.
    for (const info of media.egressOf(aliceId)) {
      const path = info.request.case === 'participant' ? info.request.value.fileOutputs[0]?.filepath : undefined;
      assert.match(path ?? '', /^consent-ledger-demo\/[0-9a-f-]{36}\.mp4$/);
    }

    // The host sees each recording with a five-minute link to its file; participants get nothing.
    assert.equal((await alice.get(`/api/demo/sessions/${sessionId}/recordings`)).status, 403);
    await settles(async () => {
      const list = await host.get(`/api/demo/sessions/${sessionId}/recordings`);
      assert.equal(list.status, 200, list.text);
      assert.equal(list.body.viewable, true);
      assert.equal(list.body.recordings.length, 3);
      for (const item of list.body.recordings) {
        assert.equal(item.displayName, 'Alice');
        assert.equal(item.state, 'finished');
        assert.match(item.file, /^consent-ledger-demo\/[0-9a-f-]{36}\.mp4$/);
        assert.ok(item.link.startsWith(`https://s3.example.invalid/synthetic-bucket/${item.file}?`));
        assert.match(item.link, /X-Amz-Expires=300&.*X-Amz-Signature=[0-9a-f]{64}$/);
        assert.doesNotMatch(item.link, /synthetic-read-secret/);
      }
    });
  } finally {
    await media.close();
  }
});

test('recording: a withdrawal the server received but could not save still stops the recording (the hold)', async () => {
  const media = await startMediaDemo({ recording: true });
  try {
    const { demo, host, alice, sessionId, aliceId, livekit } = media;
    assert.equal((await alice.decide(sessionId, 'accept', 0)).status, 200);
    await eventually(async () => (await alice.snapshot(sessionId)).participants[0].confirmation?.state === 'confirmed', 'a confirmed receipt');
    livekit.join(sessionId, aliceId);
    assert.equal((await host.post(`/api/demo/sessions/${sessionId}/recording`, { on: true })).status, 200);
    await eventually(async () => (await media.recordingOf(aliceId)) === 'active', 'Alice to be recorded');

    demo.faults.failNext(INSTALL_DECISION);
    const withdrawn = await alice.decide(sessionId, 'withdraw', 1);
    assert.equal(withdrawn.status, 503, withdrawn.text);
    const snapshot = await alice.snapshot(sessionId);
    // The acceptance is still the current decision, but it no longer permits recording.
    assert.equal(snapshot.participants[0].decision?.choice, 'accept');
    assert.equal(snapshot.participants[0].permission.because, 'withdrawal-not-saved');
    await eventually(async () => (await media.recordingOf(aliceId)) === 'finished', 'the held withdrawal to stop the recording');
    await delay(300);
    assert.equal(media.egressOf(aliceId).length, 1, 'the hold keeps it from starting again');
  } finally {
    await media.close();
  }
});

test('recording: a decision request never starts a recording for someone who is not in the call', async () => {
  const media = await startMediaDemo({ recording: true });
  try {
    const { host, alice, sessionId, aliceId, livekit } = media;
    assert.equal((await alice.decide(sessionId, 'accept', 0)).status, 200);
    await eventually(async () => (await alice.snapshot(sessionId)).participants[0].confirmation?.state === 'confirmed', 'a confirmed receipt');
    assert.equal((await host.post(`/api/demo/sessions/${sessionId}/recording`, { on: true })).status, 200);
    // Alice is permitted but has not joined. Her requests start nothing, even a stale one.
    assert.equal((await alice.decide(sessionId, 'accept', 0)).status, 409);
    assert.equal((await alice.decide(sessionId, 'accept', 0)).status, 409);
    await delay(400);
    assert.equal(media.egressOf(aliceId).length, 0);
    assert.equal(await media.recordingOf(aliceId), 'not-started');
    // Once she is in the call, the media loop records her.
    livekit.join(sessionId, aliceId);
    await eventually(async () => (await media.recordingOf(aliceId)) === 'active', 'Alice to be recorded once in the call');
    assert.equal(media.egressOf(aliceId).length, 1);
  } finally {
    await media.close();
  }
});

test('media: someone whose access ended is removed from the call and no longer recorded; invited people with a session stay', async () => {
  const media = await startMediaDemo({ recording: true });
  try {
    const { demo, host, alice, bob, sessionId, aliceId, bobId, livekit } = media;
    assert.equal((await alice.decide(sessionId, 'accept', 0)).status, 200);
    await eventually(async () => (await alice.snapshot(sessionId)).participants[0].confirmation?.state === 'confirmed', 'a confirmed receipt');
    const hostIdentity: string = (await host.post(`/api/demo/sessions/${sessionId}/media`)).body.identity;
    livekit.join(sessionId, aliceId);
    livekit.join(sessionId, bobId);
    livekit.join(sessionId, hostIdentity);
    // Someone with a token from elsewhere, who is not invited to this meeting.
    livekit.join(sessionId, 'not-invited');
    assert.equal((await host.post(`/api/demo/sessions/${sessionId}/recording`, { on: true })).status, 200);
    await eventually(async () => (await media.recordingOf(aliceId)) === 'active', 'Alice to be recorded');
    await eventually(async () => !livekit.present(sessionId).includes('not-invited'), 'the uninvited person to be removed');

    assert.equal(await demo.revoke(aliceId), 1);
    assert.equal((await alice.get('/api/demo/me')).body.signedIn, false);
    await eventually(async () => !livekit.present(sessionId).includes(aliceId), 'Alice to be removed from the call');
    await eventually(async () => (await media.recordingOf(aliceId)) === 'finished', 'her recording to finish');
    // Joining again with a token she still holds does not keep her in, or record her.
    livekit.join(sessionId, aliceId);
    await eventually(async () => !livekit.present(sessionId).includes(aliceId), 'Alice to be removed again');
    assert.equal(media.egressOf(aliceId).length, 1);
    // Bob and the host still hold valid sessions.
    assert.deepEqual(livekit.present(sessionId).sort(), [bobId, hostIdentity].sort());
    assert.equal((await bob.get('/api/demo/me')).body.signedIn, true);
  } finally {
    await media.close();
  }
});

test('media: a guest the host revokes is removed from the call, and their recording stops', async () => {
  const media = await startMediaDemo({ recording: true });
  try {
    const { demo, host, sessionId, aliceId, livekit } = media;
    const link = await newGuestLink(host);
    assert.equal(link.joinsOpenMeeting, true);
    const guestId = link.participantId;
    const guest = demo.browser();
    assert.equal((await guest.signIn(link.code, 'Zoë Ng')).status, 200);
    assert.equal((await guest.decide(sessionId, 'accept', 0)).status, 200);
    await eventually(async () => (await guest.snapshot(sessionId)).participants[0].confirmation?.state === 'confirmed', 'a confirmed receipt');
    // The guest joins the call as themselves, under the name they chose.
    const joined = await guest.post(`/api/demo/sessions/${sessionId}/media`);
    assert.equal(joined.status, 200, joined.text);
    assert.equal(joined.body.identity, guestId);
    assert.equal((await new TokenVerifier(livekitCredentials.apiKey, livekitCredentials.apiSecret).verify(joined.body.token)).name, 'Zoë Ng');
    livekit.join(sessionId, guestId);
    livekit.join(sessionId, aliceId);
    assert.equal((await host.post(`/api/demo/sessions/${sessionId}/recording`, { on: true })).status, 200);
    await eventually(async () => (await media.recordingOf(guestId)) === 'active', 'the guest to be recorded');

    const revoked = await host.post('/api/demo/guests/revoke', { participantId: guestId });
    assert.equal(revoked.status, 200, revoked.text);
    assert.equal((await guest.get('/api/demo/me')).body.signedIn, false);
    await eventually(async () => !livekit.present(sessionId).includes(guestId), 'the guest to be removed from the call');
    await eventually(async () => (await media.recordingOf(guestId)) === 'finished', 'their recording to finish');
    // Joining again with the token they still hold does not keep them in, or record them.
    livekit.join(sessionId, guestId);
    await eventually(async () => !livekit.present(sessionId).includes(guestId), 'the guest to be removed again');
    assert.equal(media.egressOf(guestId).length, 1);
    assert.ok(livekit.present(sessionId).includes(aliceId), 'everyone else stays');
  } finally {
    await media.close();
  }
});

test('recording: a permission check that cannot finish in time counts as not permitted, so a hung database stops recording', async () => {
  const media = await startMediaDemo({ recording: true });
  try {
    const { demo, host, alice, sessionId, aliceId, livekit } = media;
    assert.equal((await alice.decide(sessionId, 'accept', 0)).status, 200);
    await eventually(async () => (await alice.snapshot(sessionId)).participants[0].confirmation?.state === 'confirmed', 'a confirmed receipt');
    livekit.join(sessionId, aliceId);
    assert.equal((await host.post(`/api/demo/sessions/${sessionId}/recording`, { on: true })).status, 200);
    await eventually(async () => media.egressOf(aliceId)[0]?.status === EgressStatus.EGRESS_ACTIVE, 'Alice to be recorded');

    // The session check inside the permission check stops answering.
    const release = demo.faults.stall(/i\.participant_id = \$3/);
    await eventually(async () => media.egressOf(aliceId)[0].status !== EgressStatus.EGRESS_ACTIVE, 'the recording to stop while the check hangs');
    assert.equal(media.egressOf(aliceId).length, 1, 'nothing starts while the check hangs');
    release();
    await eventually(async () => media.egressOf(aliceId).length === 2, 'recording again once the database answers');
  } finally {
    await media.close();
  }
});

test('shutdown stops every recording; after the restart only people still in the call are recorded again', async () => {
  const media = await startMediaDemo({ recording: true });
  try {
    const { demo, host, alice, sessionId, aliceId, livekit } = media;
    assert.equal((await alice.decide(sessionId, 'accept', 0)).status, 200);
    await eventually(async () => (await alice.snapshot(sessionId)).participants[0].confirmation?.state === 'confirmed', 'a confirmed receipt');
    livekit.join(sessionId, aliceId);
    assert.equal((await host.post(`/api/demo/sessions/${sessionId}/recording`, { on: true })).status, 200);
    await eventually(async () => media.egressOf(aliceId)[0]?.status === EgressStatus.EGRESS_ACTIVE, 'Alice to be recorded');

    await demo.restart();
    // Nothing could have stopped it while the server was down, so the server stopped it first.
    assert.notEqual(media.egressOf(aliceId)[0].status, EgressStatus.EGRESS_ACTIVE);
    await eventually(async () => media.egressOf(aliceId)[1]?.status === EgressStatus.EGRESS_ACTIVE, 'a new recording after the restart');
  } finally {
    await media.close();
  }
});

test('with recording disabled, the server refuses to start while an open meeting may still be recorded', async () => {
  const media = await startMediaDemo({ recording: true });
  try {
    const { demo, host, alice, sessionId, aliceId, livekit } = media;
    assert.equal((await alice.decide(sessionId, 'accept', 0)).status, 200);
    await eventually(async () => (await alice.snapshot(sessionId)).participants[0].confirmation?.state === 'confirmed', 'a confirmed receipt');
    livekit.join(sessionId, aliceId);
    assert.equal((await host.post(`/api/demo/sessions/${sessionId}/recording`, { on: true })).status, 200);
    await eventually(async () => media.egressOf(aliceId)[0]?.status === EgressStatus.EGRESS_ACTIVE, 'Alice to be recorded');
    const storage = { recordingEnabled: true, recordingStorage: { bucket: 'synthetic-bucket', region: 'synthetic-region', accessKey: 'synthetic', secret: 'synthetic', endpoint: '' } };

    // Shutdown asked LiveKit to stop it, but no final status was seen: it may still be finishing.
    await assert.rejects(demo.restart({ recordingEnabled: false, recordingStorage: null }),
      (error) => error instanceof Error && 'code' in error && error.code === 'recordings-unmanaged');
    // With recording enabled the server follows it again; once the meeting has ended, disabling works.
    await demo.restart(storage);
    assert.equal((await host.post(`/api/demo/sessions/${sessionId}/end`)).status, 200);
    await demo.restart({ recordingEnabled: false, recordingStorage: null });
    const me = await host.get('/api/demo/me');
    assert.equal(me.body.signedIn, true);
    assert.equal(me.body.recordingEnabled, false);
  } finally {
    await media.close();
  }
});

test('with recording disabled, a recording table that cannot be read refuses startup; a missing one does not', async () => {
  const demo = await startDemo();
  try {
    // A lost connection does not show that nothing is recording.
    for (const table of [/"recording_jobs"/, /"recording_starts"/]) {
      demo.faults.failNext(table);
      await assert.rejects(demo.restart(),
        (error) => error instanceof Error && 'code' in error && error.code === 'recordings-unchecked');
      assert.equal(demo.faults.armed(), 0);
    }
    // Without the tables, this database never recorded.
    demo.db.sqlite.exec('DROP TABLE recording_starts; DROP TABLE recording_jobs');
    await demo.restart();
    const host = demo.browser();
    assert.equal((await host.signIn((await demo.invite('host', 'Host')).code)).status, 200);
  } finally {
    await demo.close();
  }
});

test('recording output: always an MP4 named by the recording ID, and path-style addressing where hosts need it', () => {
  const storage = { bucket: 'recordings', region: 'auto', accessKey: 'synthetic', secret: 'synthetic', endpoint: 'https://example.r2.cloudflarestorage.com' };
  const upload = (value: typeof storage) => {
    const { file } = recordingOutput(value)({ recordingId: 'recording-1' });
    assert.equal(file.fileType, EncodedFileType.MP4);
    assert.equal(file.filepath, 'consent-ledger-demo/recording-1.mp4');
    assert.equal(file.output.case, 's3');
    return file.output.value!;
  };
  assert.equal(upload(storage).forcePathStyle, true);
  assert.equal(upload({ ...storage, endpoint: '', region: 'eu-west-1' }).forcePathStyle, false);
  assert.equal(upload({ ...storage, endpoint: '', region: 'eu-west-1', bucket: 'my.recordings' }).forcePathStyle, true);
});

// A webhook as LiveKit sends it: the raw body, and a JWT signed with the API secret over its SHA-256.
async function postWebhook(port: number, body: string, options: { secret?: string; signedBody?: string; headers?: Record<string, string> } = {}) {
  const token = new AccessToken(livekitCredentials.apiKey, options.secret ?? livekitCredentials.apiSecret);
  token.sha256 = createHash('sha256').update(options.signedBody ?? body).digest('base64');
  const headers = { Authorization: await token.toJwt(), 'Content-Type': 'application/webhook+json', ...options.headers };
  return new Promise<Reply>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: 'POST', path: WEBHOOK_PATH, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text ? JSON.parse(text) : undefined, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('LiveKit webhooks: only signed events count; egress reports are saved, joins run the media loop, and an emptied call ends nothing', async () => {
  const media = await startMediaDemo({ recording: true });
  try {
    const { demo, host, alice, sessionId, aliceId, livekit } = media;
    assert.equal((await alice.decide(sessionId, 'accept', 0)).status, 200);
    const joined = new WebhookEvent({
      event: 'participant_joined', room: new Room({ name: sessionId }), participant: new ParticipantInfo({ identity: 'not-invited' }),
    }).toJsonString();

    // Unsigned, signed with another secret, or a body other than the one signed: refused.
    const unsigned = await send(demo.port, 'POST', WEBHOOK_PATH, { body: JSON.parse(joined) });
    assert.equal(unsigned.status, 401);
    assert.equal((await postWebhook(demo.port, joined, { secret: 'another-secret-of-the-same-length-for-tests' })).status, 401);
    assert.equal((await postWebhook(demo.port, joined, { signedBody: joined.replace('not-invited', 'someone-else') })).status, 401);
    assert.equal((await send(demo.port, 'GET', WEBHOOK_PATH)).status, 404);
    assert.equal((await postWebhook(demo.port, ' '.repeat(70 * 1_024))).status, 413);

    // Signed: accepted under any host name, such as a tunnel's, and the media loop removes the uninvited person.
    livekit.join(sessionId, 'not-invited');
    const accepted = await postWebhook(demo.port, joined, { headers: { Host: 'tunnel.example.invalid' } });
    assert.equal(accepted.status, 200, accepted.text);
    await eventually(async () => !livekit.present(sessionId).includes('not-invited'), 'the uninvited person to be removed');

    // An egress report is saved as the recording's status and file.
    const file = 'consent-ledger-demo/reported-by-webhook.mp4';
    const ended = (room: string) => JSON.stringify({
      event: 'egress_ended',
      egressInfo: {
        egressId: `EG_webhook_${room.length}`, roomName: room, status: 'EGRESS_COMPLETE',
        participant: { roomName: room, identity: aliceId, fileOutputs: [{ filepath: file }] },
        fileResults: [{ filename: file }],
      },
    });
    assert.equal((await postWebhook(demo.port, ended(sessionId))).status, 200);
    const list = await host.get(`/api/demo/sessions/${sessionId}/recordings`);
    assert.deepEqual(list.body.recordings.map((item: { file: string; state: string }) => [item.file, item.state]), [[file, 'finished']]);
    // Rooms that are not this demo's meetings are ignored.
    assert.equal((await postWebhook(demo.port, ended('another-application-room'))).status, 200);
    assert.equal((await host.get(`/api/demo/sessions/${sessionId}/recordings`)).body.recordings.length, 1);

    // LiveKit sends room_finished when a call empties; the meeting and its decisions stay.
    const finished = new WebhookEvent({ event: 'room_finished', room: new Room({ name: sessionId }) }).toJsonString();
    assert.equal((await postWebhook(demo.port, finished)).status, 200);
    const snapshot = await alice.snapshot(sessionId);
    assert.equal(snapshot.meeting.status, 'open');
    assert.equal(snapshot.participants[0].decision?.choice, 'accept');
  } finally {
    await media.close();
  }

  // Without live media there is no webhook endpoint.
  const plain = await startDemo();
  try {
    assert.equal((await postWebhook(plain.port, '{}')).status, 404);
  } finally {
    await plain.close();
  }
});

test('preflight checks tables and LiveKit access without changing anything, and names what is wrong', async () => {
  const livekit = await startFakeLiveKitServer(livekitCredentials);
  // Only the integration's tables: the demo's are missing.
  const sqlite = new Database(':memory:');
  migrate(drizzle({ client: sqlite }), consentLedgerMigrations());
  const client = createDemoClient(sqlite);
  try {
    const config: DemoConfig = {
      customerId: 'demo-customer', ledgerId, ledgerUrl: 'https://ledger.invalid', readToken, sqlitePath: ':memory:',
      noticeVersion: 'v1', noticeFile: 'unused', origin, host: '127.0.0.1', port: 0,
      livekit: { url: `ws://127.0.0.1:${new URL(livekit.url).port}`, apiUrl: livekit.url, ...livekitCredentials },
      recordingEnabled: true,
      recordingStorage: { bucket: 'b', region: 'r', accessKey: 'a', secret: 's', endpoint: '' },
      bucketReader: null,
      trustProxy: false,
    };
    const result = async (cfg = config, on: DemoClient | null = client) =>
      Object.fromEntries((await runPreflight(cfg, on)).map((check) => [check.name, check]));

    let checks = await result();
    assert.equal(checks['Database tables'].ok, false);
    assert.match(checks['Database tables'].detail, /meeting_demo_meetings/);
    sqlite.exec(meetingDemoSchemaSql());
    checks = await result();
    for (const check of Object.values(checks)) assert.equal(check.ok, true, `${check.name}: ${check.detail}`);
    assert.match(checks['Consent Ledger read access'].detail, /Not checked/);
    assert.ok(livekit.calls.includes('RoomService/ListRooms') && livekit.calls.includes('Egress/ListEgress'));
    // Nothing was created.
    assert.equal(livekit.rooms.size, 0);
    assert.equal(livekit.egresses.length, 0);
    // Before the server first started, there is no file to check yet.
    assert.match((await result(config, null))['Database tables'].detail, /does not exist yet/);

    // A wrong secret fails, and the message never repeats it.
    checks = await result({ ...config, livekit: { ...config.livekit!, apiSecret: 'wrong-secret-value-for-tests' } });
    assert.equal(checks['LiveKit server and API key'].ok, false);
    assert.doesNotMatch(JSON.stringify(checks), /wrong-secret-value/);
  } finally {
    sqlite.close();
    await livekit.close();
  }
});

test('creating the tables again at every start keeps their rows, and the server starts on them', async () => {
  const sqlite = openSqlite(':memory:');
  try {
    const client = createDemoClient(sqlite);
    await client.query(`INSERT INTO meeting_demo_invitations (invitation_id, customer_id, ledger_id, code_sha256,
      role, participant_id, display_name, expires_at)
      VALUES ($1, 'demo-customer', $2, 'earlier-code-hash', 'participant', 'p-earlier', 'Alice', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+1 day'))`,
    [randomUUID(), ledgerId]);
    prepareDatabase(sqlite);
    prepareDatabase(sqlite);
    assert.deepEqual(await client.query('SELECT participant_id, display_name, guest, redeemed_at FROM meeting_demo_invitations', []),
      [{ participant_id: 'p-earlier', display_name: 'Alice', guest: 0, redeemed_at: null }]);
    const config: DemoConfig = {
      customerId: 'demo-customer', ledgerId, ledgerUrl: 'https://ledger.invalid', readToken, sqlitePath: ':memory:',
      noticeVersion: 'v1', noticeFile: 'unused', origin, host: '127.0.0.1', port: 0,
      livekit: null, recordingEnabled: false, recordingStorage: null, bucketReader: null, trustProxy: false,
    };
    assert.equal((await runPreflight(config, client)).find((check) => check.name === 'Database tables')?.ok, true);
    const services = createDemoServices({ config, client, notice: { version: 'v1', text: 'Synthetic notice.' }, log: () => {} });
    try {
      await services.start();
    } finally {
      await services.close();
    }
  } finally {
    sqlite.close();
  }
});

test('bucket links are signed as AWS documents, only for this demo\'s recordings, and listing follows pages', async () => {
  // AWS's published example of a presigned GET (Signature Version 4, query string authentication).
  const example: BucketReader = { bucket: 'examplebucket', endpoint: '', region: 'us-east-1', accessKey: 'AKIAIOSFODNN7EXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };
  const signed = presign(example, new URL('https://examplebucket.s3.amazonaws.com/test.txt'), 86_400, {}, new Date('2013-05-24T00:00:00Z'));
  assert.ok(signed.endsWith('X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404'), signed);
  assert.throws(() => recordingLink(example, 'other/file.mp4'), RangeError);
  assert.throws(() => recordingLink(example, 'consent-ledger-demo/../secret'), RangeError);
  assert.ok(recordingLink(example, 'consent-ledger-demo/a.mp4').startsWith('https://examplebucket.s3.us-east-1.amazonaws.com/consent-ledger-demo/a.mp4?'));
  // AWS's certificates do not cover bucket names with dots in the host, so those use path style.
  assert.equal(objectUrl({ ...example, bucket: 'my.recordings', region: 'eu-west-1' }, 'consent-ledger-demo/a.mp4').href,
    'https://s3.eu-west-1.amazonaws.com/my.recordings/consent-ledger-demo/a.mp4');

  // A stand-in bucket with two pages, then one that refuses.
  const seen: URL[] = [];
  let refuse = false;
  const bucket = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    seen.push(url);
    if (!url.searchParams.has('list-type')) {
      // A read of one file: this key may read, and the file does not exist.
      res.writeHead(refuse ? 403 : 404, { 'Content-Type': 'application/xml' });
      return res.end(`<Error><Code>${refuse ? 'AccessDenied' : 'NoSuchKey'}</Code></Error>`);
    }
    if (refuse) {
      res.writeHead(403, { 'Content-Type': 'application/xml' });
      return res.end('<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>');
    }
    const first = !url.searchParams.has('continuation-token');
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(first
      ? '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>page&amp;2</NextContinuationToken>'
        + '<Contents><Key>consent-ledger-demo/b.mp4</Key><LastModified>2026-11-09T10:05:00.000Z</LastModified><Size>2048</Size></Contents></ListBucketResult>'
      : '<ListBucketResult><IsTruncated>false</IsTruncated>'
        + '<Contents><Key>consent-ledger-demo/a&#x26;&#38;.mp4</Key><LastModified>2026-11-09T10:00:00.000Z</LastModified><Size>1024</Size></Contents></ListBucketResult>');
  });
  await new Promise<void>((resolve) => bucket.listen(0, '127.0.0.1', resolve));
  try {
    const reader: BucketReader = { bucket: 'recordings', endpoint: `http://127.0.0.1:${(bucket.address() as AddressInfo).port}`, region: 'auto', accessKey: 'k', secret: 's' };
    assert.deepEqual(await listRecordings(reader), { truncated: false, objects: [
      { key: 'consent-ledger-demo/a&&.mp4', size: 1024, lastModified: '2026-11-09T10:00:00.000Z' },
      { key: 'consent-ledger-demo/b.mp4', size: 2048, lastModified: '2026-11-09T10:05:00.000Z' },
    ] });
    assert.equal(seen[0].pathname, '/recordings/');
    assert.equal(seen[0].searchParams.get('prefix'), 'consent-ledger-demo/');
    assert.equal(seen[0].searchParams.get('list-type'), '2');
    assert.match(seen[0].searchParams.get('X-Amz-Signature') ?? '', /^[0-9a-f]{64}$/);
    assert.equal(seen[1].searchParams.get('continuation-token'), 'page&2');
    // A listing that would need more pages than allowed says so.
    assert.deepEqual(await listRecordings(reader, { maxPages: 1 }), { truncated: true, objects: [
      { key: 'consent-ledger-demo/b.mp4', size: 2048, lastModified: '2026-11-09T10:05:00.000Z' },
    ] });
    // Reading is checked by asking for a file that does not exist.
    await checkReadAccess(reader);
    assert.match(seen.at(-1)!.pathname, /^\/recordings\/consent-ledger-demo\/preflight-[0-9a-f-]{36}\.mp4$/);
    refuse = true;
    await assert.rejects(listRecordings(reader), (error) => error instanceof BucketError && error.status === 403 && error.code === 'AccessDenied');
    await assert.rejects(checkReadAccess(reader), (error) => error instanceof BucketError && error.status === 403 && error.code === 'AccessDenied');
  } finally {
    await new Promise<void>((resolve) => bucket.close(() => resolve()));
  }
});
