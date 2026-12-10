import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';

/**
 * A local stand-in for Ledger's consent endpoints (API v1), modelled on Consent Ledger's
 * route handlers: `POST /consent/v1/:ledgerId/state` and
 * `GET /consent/v1/:ledgerId/state/:recordId`. It models body and Content-Length
 * checks, unknown charsets, schema decoding that drops unknown fields, lowercase
 * UUID normalization, deduplicated categories, the ledgerId and ledger checks,
 * 202 writes that become readable only after ingestion, bearer-token reads, the
 * `metadata`/`spec` resource envelope, problem+json errors, and UUIDv7 record IDs.
 * Like Consent Ledger since 30 November 2026, it accepts only the surface kinds web, mobile, chat,
 * voice, meeting, and device (any other kind is refused with 400), keeps `platform` and `custom`
 * in surface metadata and strips any other surface field, and keeps `metadata.session`. A web
 * surface's browser fields, which Consent Ledger keeps, and token scopes are not modelled.
 */
export type FakeLedgerServerOptions = {
  ledgerId: string;
  readToken: string;
  ingestionDelayMs?: number;
  /** A slower ingestion for the first write only, as under load. */
  firstIngestionDelayMs?: number;
  /** Simulates Cloudflare's location headers for the caller's IP. */
  edgeLocation?: { country: string; region: string };
};

export type FakeLedgerServer = {
  baseUrl: string;
  /**
   * Stored records by lowercase record ID, in Ledger's internal form: `ledgerId`,
   * `recordId`, `recordedAt`, `surface`, `categories`, `action`, and `metadata`.
   * Reads return them in the v1 resource envelope.
   */
  records: Map<string, Record<string, unknown>>;
  requests: { method: string; path: string; status: number }[];
  close(): Promise<void>;
};

// Ledger lowercases every UUID it accepts.
const uuid = z.uuid().toLowerCase();
const signal = z.union([
  z.object({ kind: z.literal('tcf'), value: z.string() }),
  z.object({ kind: z.literal('gpp'), value: z.string() }),
  z.object({ kind: z.string(), value: z.string().or(z.record(z.string(), z.unknown())) }),
]);
// z.object strips unknown keys, as Consent Ledger's decoder does.
const consentStateSchema = z.object({
  ledgerId: uuid,
  action: z.enum(['accept', 'decline', 'close', 'default']),
  surface: z.object({
    kind: z.enum(['web', 'mobile', 'chat', 'voice', 'meeting', 'device']),
    metadata: z.object({
      platform: z.string().optional(),
      custom: z.record(z.string(), z.unknown()).optional(),
    }).optional(),
  }),
  categories: z.array(z.enum(['necessary', 'preferences', 'analytics', 'marketing']))
    .transform((categories) => [...new Set(categories)]),
  metadata: z.object({
    user: z.string().optional(),
    session: z.string().optional(),
    settings: z.string().or(z.object({ mode: z.enum(['opt-in', 'opt-out', 'dontshow', 'tcf']) })).optional(),
    abTest: z.object({ bucket: z.string(), name: z.string() }).optional(),
    consentSignal: z.union([signal, z.array(signal)]).optional(),
    custom: z.record(z.string(), z.unknown()).optional(),
  }).optional(),
});

function uuidV7(): string {
  const bytes = randomBytes(16);
  const now = BigInt(Date.now());
  for (let index = 0; index < 6; index += 1) {
    bytes[index] = Number((now >> BigInt(8 * (5 - index))) & 0xffn);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Temporal.Instant serializes with up to nanosecond precision.
function instantNow(): string {
  return new Date().toISOString().replace('Z', `${String(process.hrtime.bigint() % 1_000_000n).padStart(6, '0')}Z`);
}

function send(response: ServerResponse, status: number, body?: unknown, problem = false): void {
  response.writeHead(status, body === undefined ? {} : {
    'Content-Type': problem ? 'application/problem+json' : 'application/json',
  });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

// RFC 9457 problem details, as Ledger sends them.
function problem(response: ServerResponse, status: number, title: string, detail = title.toLowerCase()): void {
  send(response, status, {
    type: `https://ledger.enzuzo.com/errors/fake/${status}`,
    title,
    status,
    detail,
    errors: [],
  }, true);
}

// The v1 resource for a stored record, as Consent Ledger builds it.
function toConsentState(stored: Record<string, unknown>): unknown {
  const { ledgerId, recordId, recordedAt, metadata, ...spec } = stored;
  return {
    apiVersion: 'v1',
    kind: 'ConsentState',
    metadata: { ledgerId, id: recordId, recordedAt, ...(metadata as Record<string, unknown> | undefined) },
    spec,
  };
}

class BodyProblem extends Error {
  constructor(readonly status: number, readonly title: string) {
    super(title);
  }
}

async function readBody(request: IncomingMessage): Promise<string> {
  const contentType = request.headers['content-type'];
  let charset = 'utf-8';
  if (contentType) {
    const match = /;\s*charset=("?)([^";]+)\1/i.exec(contentType);
    if (match) charset = match[2];
  }
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset, { fatal: true });
  } catch {
    throw new BodyProblem(415, 'Unsupported Media Type');
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    length += (chunk as Buffer).byteLength;
    if (length > 64 * 1024) throw new BodyProblem(413, 'Content Too Large');
    chunks.push(chunk as Buffer);
  }
  const declared = request.headers['content-length'];
  if (declared !== undefined && Number(declared) !== length) throw new BodyProblem(400, 'Content Length Mismatch');
  try {
    return decoder.decode(Buffer.concat(chunks));
  } catch {
    throw new BodyProblem(400, 'Invalid Request Body');
  }
}

export async function startFakeLedgerServer(options: FakeLedgerServerOptions): Promise<FakeLedgerServer> {
  const records = new Map<string, Record<string, unknown>>();
  const requests: FakeLedgerServer['requests'] = [];
  const timers = new Set<NodeJS.Timeout>();
  const ledgerId = options.ledgerId.toLowerCase();
  let writes = 0;

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    const write = /^\/consent\/v1\/([^/]+)\/state$/.exec(path);
    const read = /^\/consent\/v1\/([^/]+)\/state\/([^/]+)$/.exec(path);

    if (request.method === 'POST' && write) {
      const pathLedger = uuid.safeParse(write[1]);
      if (!pathLedger.success) return problem(response, 400, 'Invalid Request Parameters');
      let text: string;
      try {
        text = await readBody(request);
      } catch (error) {
        if (error instanceof BodyProblem) return problem(response, error.status, error.title);
        throw error;
      }
      let decoded: z.infer<typeof consentStateSchema>;
      try {
        decoded = consentStateSchema.parse(JSON.parse(text));
      } catch {
        return problem(response, 400, 'Invalid Request Body', 'payload failed schema validation');
      }
      if (decoded.ledgerId !== pathLedger.data) {
        return problem(response, 400, 'Invalid request body', 'ledgerId in body does not match ledgerId in path');
      }
      if (pathLedger.data !== ledgerId) return problem(response, 404, 'Unknown ledger', 'unknown ledgerId');

      const recordId = uuidV7();
      const recordedAt = instantNow();
      const { metadata, ...rest } = decoded;
      const stored = JSON.parse(JSON.stringify({
        ...rest,
        recordId,
        recordedAt,
        metadata: { ...metadata, country: options.edgeLocation?.country, region: options.edgeLocation?.region },
      })) as Record<string, unknown>;
      // 202 means queued: the record becomes readable after ingestion.
      const first = writes === 0;
      writes += 1;
      const timer = setTimeout(() => {
        timers.delete(timer);
        records.set(recordId, stored);
      }, first && options.firstIngestionDelayMs !== undefined ? options.firstIngestionDelayMs : options.ingestionDelayMs ?? 30);
      timers.add(timer);
      return send(response, 202, {
        apiVersion: 'v1',
        kind: 'RecordConsentStateResponse',
        metadata: { ledgerId: pathLedger.data, recordedAt, id: recordId },
      });
    }

    if (request.method === 'GET' && read) {
      const pathLedger = uuid.safeParse(read[1]);
      const pathRecord = uuid.safeParse(read[2]);
      if (!pathLedger.success || !pathRecord.success) {
        return problem(response, 400, 'Invalid Request Parameters');
      }
      const [scheme, token, extra] = (request.headers.authorization ?? '').split(' ');
      if (!scheme || scheme.toLowerCase() !== 'bearer' || !token || extra !== undefined) {
        return problem(response, 401, 'Authorization Required');
      }
      if (token !== options.readToken) return problem(response, 401, 'Invalid Bearer Token');
      // Another owner's ledger and a ledger that does not exist look the same.
      if (pathLedger.data !== ledgerId) return problem(response, 403, 'Insufficient Permissions');
      const stored = records.get(pathRecord.data);
      if (!stored) return problem(response, 404, 'Consent state record not found');
      return send(response, 200, toConsentState(stored));
    }

    return problem(response, 404, 'Not Found');
  }

  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    response.on('finish', () => requests.push({ method: request.method ?? '', path, status: response.statusCode }));
    handle(request, response).catch(() => problem(response, 500, 'Internal Server Error'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    records,
    requests,
    close: () => new Promise<void>((resolve, reject) => {
      for (const timer of timers) clearTimeout(timer);
      server.closeAllConnections();
      server.close((error) => (error ? reject(error) : resolve()));
    }),
  };
}
