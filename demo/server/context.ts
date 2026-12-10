import { chmodSync, closeSync, existsSync, mkdirSync, openSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { z } from 'zod';
import {
  createConsentClient,
  createHttpLedgerClient,
  createLedgerConsentAdapter,
  proposedLedgerMapping,
  type ConsentLedgerAdapter,
  type ConsentStateStore,
  type ConsentClient,
} from '../../src/index.js';
import { createDrizzleConsentStore, createDrizzleRecordingJobStore, type DrizzleConsentStore } from '../../src/drizzle/index.js';
import type { BucketReader } from './bucket.js';
import { createDemoClient, prepareDatabase, type DemoClient } from './schema.js';

/** The one purpose this application asks about. */
export const PURPOSE_ID = 'meeting-recording';

/** A missing or invalid setting. Messages name the setting, never its value. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** Where the application's data lives: enough for the admin commands. */
export type StorageConfig = {
  customerId: string;
  ledgerId: string;
  /** The SQLite database file (CONSENT_LEDGER_SQLITE_PATH). */
  sqlitePath: string;
};

/** Where the SQLite file goes when CONSENT_LEDGER_SQLITE_PATH is not set, relative to the working directory. */
export const DEFAULT_SQLITE_PATH = 'data/consent-ledger.sqlite3';

export type DemoConfig = StorageConfig & {
  ledgerUrl: string;
  readToken: string;
  noticeVersion: string;
  noticeFile: string;
  /** The exact origin participants open. Only requests from it may change anything. */
  origin: string;
  host: string;
  port: number;
  /** LiveKit, when live audio and video are enabled (CONSENT_LEDGER_DEMO_MEDIA_ENABLED). */
  livekit: LiveKitConfig | null;
  /**
   * Server-owned. When true, the host may turn recording on in a meeting, and LiveKit records each
   * permitted participant to `recordingStorage`. Requires live media.
   */
  recordingEnabled: boolean;
  recordingStorage: RecordingStorageConfig | null;
  /**
   * A separate key that can read the recordings bucket, so the host can open recordings and the
   * operator can list the bucket. Null leaves viewing off. It is never LiveKit's upload key, which only
   * LiveKit uses (and which, on R2, can also read the bucket).
   */
  bucketReader: BucketReader | null;
  /** Rate-limit by the address a trusted reverse proxy appends to X-Forwarded-For. */
  trustProxy: boolean;
};

export type Notice = { version: string; text: string };

/** A LiveKit project. The browser joins `url`; the backend calls LiveKit's API at `apiUrl`. */
export type LiveKitConfig = {
  /** wss:// (ws:// only for a server on this computer). */
  url: string;
  /** The same server as https:// (http:// only for a server on this computer). */
  apiUrl: string;
  apiKey: string;
  apiSecret: string;
};

/** Where LiveKit uploads recordings: an S3-compatible bucket. */
export type RecordingStorageConfig = {
  bucket: string;
  region: string;
  accessKey: string;
  secret: string;
  /** Empty for AWS; otherwise the provider's https:// endpoint. */
  endpoint: string;
};

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new ConfigError(`${name} is required. Set it in the server environment (see .env.example); never paste its value into chat.`);
  }
  return value;
}

function optional(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return env[name]?.trim() || undefined;
}

function flag(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = optional(env, name);
  if (value === undefined || value === 'false') return false;
  if (value === 'true') return true;
  throw new ConfigError(`${name} must be true or false.`);
}

export function loadStorageConfig(env: NodeJS.ProcessEnv): StorageConfig {
  const customerId = required(env, 'CONSENT_LEDGER_CUSTOMER_ID');
  if (customerId !== env.CONSENT_LEDGER_CUSTOMER_ID || customerId.includes('\0')) {
    throw new ConfigError('CONSENT_LEDGER_CUSTOMER_ID must not have surrounding spaces.');
  }
  const ledgerId = required(env, 'LEDGER_ID').toLowerCase();
  if (!z.uuid().safeParse(ledgerId).success) throw new ConfigError('LEDGER_ID must be the ledger UUID.');
  const sqlitePath = optional(env, 'CONSENT_LEDGER_SQLITE_PATH') ?? DEFAULT_SQLITE_PATH;
  if (sqlitePath.includes('\0') || sqlitePath === ':memory:' || sqlitePath.startsWith('file:')) {
    throw new ConfigError('CONSENT_LEDGER_SQLITE_PATH must be the path of a SQLite database file, such as data/consent-ledger.sqlite3.');
  }
  return { customerId, ledgerId, sqlitePath };
}

/** LIVEKIT_URL, LIVEKIT_API_KEY, and LIVEKIT_API_SECRET. Messages name settings, never values. */
export function loadLiveKitConfig(env: NodeJS.ProcessEnv): LiveKitConfig {
  let url: URL;
  try {
    url = new URL(required(env, 'LIVEKIT_URL'));
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError('LIVEKIT_URL must be your LiveKit project address, such as wss://example.livekit.cloud.');
  }
  const local = LOOPBACK.has(url.hostname);
  const secure = url.protocol === 'wss:' || url.protocol === 'https:';
  if (!(secure || (local && (url.protocol === 'ws:' || url.protocol === 'http:'))) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new ConfigError('LIVEKIT_URL must be a wss:// or https:// address with no path (ws:// only for a server on this computer).');
  }
  const host = url.host;
  return {
    url: `${secure ? 'wss' : 'ws'}://${host}`,
    apiUrl: `${secure ? 'https' : 'http'}://${host}`,
    apiKey: required(env, 'LIVEKIT_API_KEY'),
    apiSecret: required(env, 'LIVEKIT_API_SECRET'),
  };
}

/** The LIVEKIT_EGRESS_S3_* settings LiveKit needs to upload recordings. */
export function loadRecordingStorageConfig(env: NodeJS.ProcessEnv): RecordingStorageConfig {
  const endpoint = optional(env, 'LIVEKIT_EGRESS_S3_ENDPOINT') ?? '';
  if (endpoint && !/^https:\/\/[^/?#\s]+\/?$/.test(endpoint)) {
    throw new ConfigError('LIVEKIT_EGRESS_S3_ENDPOINT must be an https:// address with no path.');
  }
  // Cloudflare R2 asks for the region "auto"; it is the default for an R2 endpoint.
  const r2 = /^https:\/\/[^/]+\.r2\.cloudflarestorage\.com\/?$/i.test(endpoint);
  return {
    bucket: required(env, 'LIVEKIT_EGRESS_S3_BUCKET'),
    // AWS needs a region; other providers are addressed by their endpoint.
    region: endpoint ? optional(env, 'LIVEKIT_EGRESS_S3_REGION') ?? (r2 ? 'auto' : '') : required(env, 'LIVEKIT_EGRESS_S3_REGION'),
    accessKey: required(env, 'LIVEKIT_EGRESS_S3_ACCESS_KEY'),
    secret: required(env, 'LIVEKIT_EGRESS_S3_SECRET'),
    endpoint,
  };
}

export function loadDemoConfig(env: NodeJS.ProcessEnv): DemoConfig {
  const storage = loadStorageConfig(env);
  let origin: URL;
  try {
    origin = new URL(required(env, 'CONSENT_LEDGER_DEMO_ORIGIN'));
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError('CONSENT_LEDGER_DEMO_ORIGIN must be the address participants open, such as https://meet.example.com.');
  }
  const local = LOOPBACK.has(origin.hostname);
  if (!(origin.protocol === 'https:' || (origin.protocol === 'http:' && local)) ||
      origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new ConfigError('CONSENT_LEDGER_DEMO_ORIGIN must be an https:// origin (http:// only for localhost) with no path.');
  }
  const host = optional(env, 'CONSENT_LEDGER_DEMO_HOST') ?? '127.0.0.1';
  if (host !== 'localhost' && isIP(host) === 0) {
    throw new ConfigError('CONSENT_LEDGER_DEMO_HOST must be the IP address to listen on, such as 127.0.0.1.');
  }
  const portText = optional(env, 'CONSENT_LEDGER_DEMO_PORT') ?? '8787';
  const port = Number(portText);
  if (!/^\d{1,5}$/.test(portText) || port < 1 || port > 65_535) throw new ConfigError('CONSENT_LEDGER_DEMO_PORT must be a port number.');
  const livekit = flag(env, 'CONSENT_LEDGER_DEMO_MEDIA_ENABLED') ? loadLiveKitConfig(env) : null;
  const recordingEnabled = flag(env, 'CONSENT_LEDGER_DEMO_RECORDING_ENABLED');
  if (recordingEnabled && !livekit) {
    throw new ConfigError('CONSENT_LEDGER_DEMO_RECORDING_ENABLED is true, but live media is off. Set CONSENT_LEDGER_DEMO_MEDIA_ENABLED=true and the LIVEKIT_* settings too.');
  }
  const recordingStorage = recordingEnabled ? loadRecordingStorageConfig(env) : null;
  const readKey = optional(env, 'CONSENT_LEDGER_DEMO_BUCKET_READ_ACCESS_KEY');
  const readSecret = optional(env, 'CONSENT_LEDGER_DEMO_BUCKET_READ_SECRET');
  if ((readKey === undefined) !== (readSecret === undefined)) {
    throw new ConfigError('Set both CONSENT_LEDGER_DEMO_BUCKET_READ_ACCESS_KEY and CONSENT_LEDGER_DEMO_BUCKET_READ_SECRET, or neither.');
  }
  if (readKey && !recordingStorage) {
    throw new ConfigError('CONSENT_LEDGER_DEMO_BUCKET_READ_ACCESS_KEY is set, but recording is off. Set CONSENT_LEDGER_DEMO_RECORDING_ENABLED=true, or remove the read key.');
  }
  const bucketReader: BucketReader | null = readKey && readSecret && recordingStorage
    ? { bucket: recordingStorage.bucket, endpoint: recordingStorage.endpoint, region: recordingStorage.region, accessKey: readKey, secret: readSecret }
    : null;
  // The recording notice is the operator's own text file and version. There is no default notice and
  // no fallback text: the server refuses to start without both.
  const noticeFile = required(env, 'CONSENT_LEDGER_DEMO_NOTICE_FILE');
  const noticeVersion = required(env, 'CONSENT_LEDGER_NOTICE_VERSION');
  if (noticeVersion.length > 100) throw new ConfigError('CONSENT_LEDGER_NOTICE_VERSION must be at most 100 characters.');
  return {
    ...storage,
    ledgerUrl: required(env, 'LEDGER_BASE_URL'),
    readToken: required(env, 'LEDGER_READ_TOKEN'),
    noticeVersion,
    noticeFile,
    origin: origin.origin,
    host,
    port,
    livekit,
    recordingEnabled,
    recordingStorage,
    bucketReader,
    trustProxy: flag(env, 'CONSENT_LEDGER_DEMO_TRUST_PROXY'),
  };
}

/**
 * The operator's recording notice for the configured version, read from CONSENT_LEDGER_DEMO_NOTICE_FILE
 * and shown to participants exactly as written. Refuses a missing, unreadable, or empty file.
 */
export async function readNotice(config: Pick<DemoConfig, 'noticeFile' | 'noticeVersion'>): Promise<Notice> {
  let text: string;
  try {
    text = await readFile(config.noticeFile, 'utf8');
  } catch {
    throw new ConfigError('CONSENT_LEDGER_DEMO_NOTICE_FILE could not be read. Point it at a text file holding your recording notice for CONSENT_LEDGER_NOTICE_VERSION.');
  }
  text = text.replace(/\r\n?/g, '\n').trim();
  if (text.length === 0) {
    throw new ConfigError('CONSENT_LEDGER_DEMO_NOTICE_FILE is empty. Put your recording notice for CONSENT_LEDGER_NOTICE_VERSION in it.');
  }
  if (text.length > 20_000 || text.includes('\0')) {
    throw new ConfigError('CONSENT_LEDGER_DEMO_NOTICE_FILE must hold plain notice text of at most 20000 characters.');
  }
  return { version: config.noticeVersion, text };
}

export type IntegrationContext = {
  consent: ConsentClient;
  store: DrizzleConsentStore;
  ledger: ConsentLedgerAdapter;
};

export type IntegrationTimings = {
  /** How long a decision waits for Consent Ledger's read-back before it stays pending. */
  confirmationTimeoutMs?: number;
  readBackIntervalMs?: number;
  ledgerTimeoutMs?: number;
};

// Every method of an integration store runs through the client's lock, so none runs while an
// application transaction is open (see createDemoClient). Inside a transaction the handle's lock runs it at once.
function onClient<T extends object>(client: DemoClient, store: T): T {
  const wrapped: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(store)) {
    wrapped[name] = typeof value === 'function'
      ? (...args: unknown[]) => client.exclusive(() => (value as (...input: unknown[]) => unknown).apply(store, args))
      : value;
  }
  return wrapped as T;
}

/** The integration's SQLite consent store for this customer and ledger, on the application's connection. */
export function consentStoreFor(config: StorageConfig, client: DemoClient): DrizzleConsentStore {
  return onClient(client, createDrizzleConsentStore({ db: client.db, customerId: config.customerId, ledgerId: config.ledgerId }));
}

export type DemoRecordingJobStore = ReturnType<typeof createDrizzleRecordingJobStore>;

/** The integration's SQLite recording job store for this customer and ledger, on the application's connection. */
export function recordingJobStoreFor(config: StorageConfig, client: DemoClient): DemoRecordingJobStore {
  return onClient(client, createDrizzleRecordingJobStore({ db: client.db, customerId: config.customerId, ledgerId: config.ledgerId }));
}

/**
 * The integration objects for one customer and ledger, created once per server. Nothing here falls
 * back to memory: decisions and receipts live in SQLite, receipts in the real Consent Ledger.
 * `install`, when given, is how the integration installs a decision as current, so the application can
 * save its own records in the same local transaction.
 */
export function createIntegrationContext(
  config: DemoConfig,
  client: DemoClient,
  timings: IntegrationTimings = {},
  install?: ConsentStateStore['install'],
): IntegrationContext {
  let ledgerClient;
  try {
    ledgerClient = createHttpLedgerClient({
      baseUrl: config.ledgerUrl,
      ledgerId: config.ledgerId,
      readToken: config.readToken,
      timeoutMs: timings.ledgerTimeoutMs ?? 5_000,
    });
  } catch {
    throw new ConfigError('LEDGER_BASE_URL, LEDGER_ID, or LEDGER_READ_TOKEN is invalid. Use the HTTPS API base URL (a path prefix is allowed), the ledger UUID, and a read token.');
  }
  // The integration's default mapping: records use the meeting surface kind, an acceptance uses the
  // analytics category, the session goes in metadata.session, and the original choice, revision, and
  // submission go in the receipt's surface.metadata.custom.
  const ledger = createLedgerConsentAdapter({
    client: ledgerClient,
    mapping: proposedLedgerMapping(),
    readBackIntervalMs: timings.readBackIntervalMs ?? 500,
  });
  const shared = consentStoreFor(config, client);
  const store: DrizzleConsentStore = install ? { ...shared, install } : shared;
  const consent = createConsentClient({ ledger, store, confirmationTimeoutMs: timings.confirmationTimeoutMs ?? 8_000 });
  return { consent, store, ledger };
}

export type DemoDatabase = {
  client: DemoClient;
  close(): void;
};

/**
 * Opens one SQLite connection with the application's settings and creates any missing tables: the
 * integration's (its Drizzle migrations) and the application's. `:memory:` gives a database that lives only
 * as long as the connection.
 */
export function openSqlite(path: string): Database.Database {
  const sqlite = new Database(path);
  try {
    // WAL lets the admin commands read and write while the server runs. A writer waits briefly for
    // SQLite's single write lock instead of failing at once; the wait blocks this process, so it is short.
    sqlite.pragma('journal_mode = WAL');
    sqlite.pragma('foreign_keys = ON');
    sqlite.pragma('busy_timeout = 1000');
    prepareDatabase(sqlite);
    return sqlite;
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

// One backend per database file. The lock is a second, tiny SQLite database beside the data file,
// opened in exclusive locking mode and written once: SQLite then keeps an exclusive lock on it for as
// long as the connection is open. A second backend's write finds it busy and fails at once (no busy
// timeout), even when both start at the same moment. The operating system releases the lock when the
// process ends, however it ends, so a stopped server leaves nothing to clean up and no stale owner
// can be mistaken for a live one.
function takeOwnership(lockPath: string): Database.Database {
  let lock: Database.Database;
  try {
    lock = new Database(lockPath);
  } catch {
    throw new ConfigError('Could not create the lock file next to CONSENT_LEDGER_SQLITE_PATH. Check that its folder is writable.');
  }
  try {
    lock.pragma('busy_timeout = 0');
    lock.pragma('locking_mode = EXCLUSIVE');
    lock.exec('CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER NOT NULL)');
    lock.prepare('INSERT OR REPLACE INTO owner (id, pid) VALUES (1, ?)').run(process.pid);
    return lock;
  } catch (error) {
    lock.close();
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && /^SQLITE_(BUSY|LOCKED)/.test(code)) {
      throw new ConfigError('Another Consent Ledger LiveKit server already uses this SQLite file (CONSENT_LEDGER_SQLITE_PATH). Run only one.');
    }
    throw new ConfigError('Could not take the lock file next to CONSENT_LEDGER_SQLITE_PATH. Check that its folder is writable.');
  }
}

// The database holds sign-in hashes, decisions, and recording references: readable by this user only.
// SQLite gives its -wal and -shm files the database file's permissions.
function ownerOnly(path: string, mode: number): void {
  if (existsSync(path) && (statSync(path).mode & 0o077) !== 0) chmodSync(path, mode);
}

/**
 * Opens the server's SQLite database, creating the file (owner-only), its folder, and the tables when
 * they are missing. One server at a time may use a file; see takeOwnership.
 */
export function openDatabase(config: StorageConfig): DemoDatabase {
  const path = resolve(config.sqlitePath);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (!existsSync(path)) closeSync(openSync(path, 'a', 0o600));
    ownerOnly(path, 0o600);
  } catch {
    throw new ConfigError('Could not create the folder or file for CONSENT_LEDGER_SQLITE_PATH.');
  }
  const lock = takeOwnership(`${path}.lock`);
  let sqlite: Database.Database;
  try {
    sqlite = openSqlite(path);
  } catch {
    lock.close();
    throw new ConfigError('Could not open the SQLite database at CONSENT_LEDGER_SQLITE_PATH, or create its tables. Check the path and its permissions.');
  }
  return {
    client: createDemoClient(sqlite),
    close() {
      sqlite.close();
      lock.close();
    },
  };
}
