import { z } from 'zod';

export type HttpLedgerOptions = {
  baseUrl: string;
  ledgerId: string;
  readToken: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
};

export type LedgerRequestOptions = {
  /** Cancels the request early; the client's own timeout still applies. */
  signal?: AbortSignal;
};

// Check settings when the client is created.
const optionsSchema = z.object({
  baseUrl: z.string().min(1),
  ledgerId: z.uuid(),

  // Require a nonempty token without spaces or control characters.
  readToken: z.string().regex(/^[\x21-\x7E]+$/),

  // This client's chosen limit: between 1 ms and 60 seconds.
  timeoutMs: z.number().int().min(1).max(60_000),
});

const recordIdSchema = z.uuid();
const MAX_JSON_DEPTH = 64;
const MAX_JSON_VALUES = 10_000;
const MAX_RESPONSE_BYTES = 128 * 1_024;

// Check before recursive schemas or JSON.stringify. Count every occurrence,
// including shared references, while detecting cycles only along each path.
function isBoundedJson(input: unknown): boolean {
  const stack: { value: unknown; depth: number; exit?: boolean }[] = [
    { value: input, depth: 0 },
  ];
  const ancestors = new Set<object>();
  let values = 0;

  while (stack.length > 0) {
    const { value, depth, exit } = stack.pop()!;
    if (exit) {
      ancestors.delete(value as object);
      continue;
    }
    if (++values > MAX_JSON_VALUES || depth > MAX_JSON_DEPTH) return false;
    if (value === null || typeof value === 'string' || typeof value === 'boolean') continue;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return false;
      continue;
    }
    if (typeof value !== 'object') return false;

    const array = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    if (array && prototype !== Array.prototype) return false;
    if (!array && prototype !== Object.prototype && prototype !== null) return false;
    if (ancestors.has(value)) return false;
    const keys = Reflect.ownKeys(value);
    if (keys.length > MAX_JSON_VALUES) return false;
    if (array && keys.length !== value.length + 1) return false;

    ancestors.add(value);
    stack.push({ value, depth, exit: true });
    for (const key of keys) {
      if (array && key === 'length') continue;
      if (typeof key !== 'string' || key === '__proto__') return false;
      if (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)) return false;
      const property = Object.getOwnPropertyDescriptor(value, key);
      // JSON must not omit values, invoke getters, or use custom toJSON hooks.
      if (!property || !property.enumerable || !('value' in property)) return false;
      stack.push({ value: property.value, depth: depth + 1 });
    }
  }
  return true;
}

const categorySchema = z.enum([
  'necessary',
  'preferences',
  'analytics',
  'marketing',
]);
const actionSchema = z.enum([
  'accept',
  'decline',
  'close',
  'default',
]);
const settingsModeSchema = z.enum([
  'opt-in',
  'opt-out',
  'dontshow',
  'tcf',
]);

/**
 * The surface kinds this client writes, all of which Consent Ledger accepts. Consent Ledger
 * rejects kinds it does not define, and the client refuses any kind not listed here before
 * sending it.
 */
export const LEDGER_SURFACE_KINDS = ['web', 'mobile', 'chat', 'voice', 'meeting', 'device'] as const;
const surfaceKindSchema = z.enum(LEDGER_SURFACE_KINDS);

// Ledger API v1 returns a stored record as a resource: identity and submitted
// metadata under `metadata`, the submitted surface, categories, and action under `spec`.
const ledgerRecordSchema = z.object({
  apiVersion: z.literal('v1'),
  kind: z.literal('ConsentState'),

  // Preserve additional receipt metadata without interpreting it as permission.
  // Ledger adds country and region from the IP of whoever wrote the record:
  // for server-side writes that is the backend, not the participant.
  metadata: z.looseObject({
    ledgerId: z.uuid(),
    id: z.uuid(),
    recordedAt: z.iso.datetime({ offset: true }),
    user: z.string().optional(),
    session: z.string().optional(),

    settings: z.union([
      z.string(),
      z.object({ mode: settingsModeSchema }),
    ]).optional(),

    custom: z.record(z.string(), z.unknown()).optional(),
    country: z.string().optional(),
    region: z.string().optional(),
  }),

  spec: z.object({
    surface: z.object({
      // Any kind, so records written before the accepted list stay readable.
      // Matching compares it exactly.
      kind: z.string(),

      // Keep these fields for decision matching.
      // Their presence does not grant recording permission.
      metadata: z.record(z.string(), z.unknown()).optional(),
    }),

    // Accept values Ledger may add later; matching compares them exactly.
    categories: z.array(z.string()),
    action: z.string(),
  }),
});

// Optional consent-signal information supported by Ledger.
const writeSettingsSchema = z.union([
  z.string(),
  z.strictObject({ mode: settingsModeSchema }),
]);
// Consent Ledger keeps `platform` and `custom` in every surface's metadata and strips any other
// field (a `web` surface also keeps browser fields, which this client does not send). The client
// refuses other fields instead of letting Consent Ledger drop them.
const writeSurfaceMetadataSchema = z.strictObject({
  platform: z.string().optional(),
  custom: z.record(z.string(), z.json()).optional(),
});
const writeSurfaceSchema = z.strictObject({
  kind: surfaceKindSchema,
  metadata: writeSurfaceMetadataSchema.optional(),
});
const writeSignalSchema = z.strictObject({
  kind: z.string(),

  value: z.union([
    z.string(),
    z.record(z.string(), z.json()),
  ]),
});

// Describe the optional metadata we can send.
const writeMetadataSchema = z.strictObject({
  user: z.string().optional(),

  // An opaque ID for the session the consent was given in, such as one meeting.
  session: z.string().optional(),
  settings: writeSettingsSchema.optional(),
  abTest: z.strictObject({
    bucket: z.string(),
    name: z.string(),
  }).optional(),

  consentSignal: z.union([
    writeSignalSchema,
    z.array(writeSignalSchema),
  ]).optional(),

  // Ledger's place for application-defined metadata outside the surface.
  custom: z.record(z.string(), z.json()).optional(),
});

// The submitted record must not contain server-generated
// fields such as the record ID or recordedAt.
const ledgerWriteSchema = z.strictObject({
  ledgerId: z.uuid(),
  surface: writeSurfaceSchema,
  categories: z.array(categorySchema),
  action: actionSchema,
  metadata: writeMetadataSchema.optional(),
});

// What we expect after Ledger accepts a submission (HTTP 202).
const acceptedWriteSchema = z.object({
  apiVersion: z.literal('v1'),
  kind: z.literal('RecordConsentStateResponse'),
  metadata: z.object({
    ledgerId: z.uuid(),
    id: z.uuid(),
    recordedAt: z.iso.datetime({ offset: true }),
  }),
});

// Ledger stores UUIDs in lowercase and compares them without regard to case.
function sameUuid(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

export type LedgerCategory = z.infer<typeof categorySchema>;
export type LedgerAction = z.infer<typeof actionSchema>;
export type LedgerSurfaceKind = z.infer<typeof surfaceKindSchema>;

export type LedgerRecord =
  z.infer<typeof ledgerRecordSchema>;

export type LedgerWritePayload =
  z.infer<typeof ledgerWriteSchema>;

export type LedgerReadResult =
  | { status: 'found'; record: LedgerRecord }
  | { status: 'not-found' };

export type LedgerWriteResult =
  | { status: 'accepted'; recordId: string }
  | { status: 'rejected'; reason: string }
  | { status: 'unknown'; reason: string };

export interface HttpLedgerClient {
  readonly ledgerId: string;
  readRecord(recordId: string, options?: LedgerRequestOptions): Promise<LedgerReadResult>;
  writeRecord(payload: unknown, options?: LedgerRequestOptions): Promise<LedgerWriteResult>;
}

export type LedgerHttpErrorCode =
  | 'invalid-settings'
  | 'invalid-request'
  | 'timeout'
  | 'aborted'
  | 'network'
  | 'unauthorized'
  | 'forbidden'
  | 'rate-limited'
  | 'http-status'
  | 'response-too-large'
  | 'invalid-response';

// A recognizable error type for this client.
export class LedgerHttpError extends Error {
  readonly code: LedgerHttpErrorCode;
  readonly status?: number;

  constructor(message: string, code: LedgerHttpErrorCode, status?: number) {
    super(message);
    this.name = 'LedgerHttpError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

// Accept a server address (https://api.enzuzo.com) or an API base URL with a
// path prefix (https://gateway.example.com/ledger), but not an endpoint URL.
function validateBaseUrl(value: string): URL {
  let url: URL;

  try {
    url = new URL(value);
  } catch {
    throw new LedgerHttpError(
      'Ledger baseUrl is not a valid URL.',
      'invalid-settings',
    );
  }

  const isLocal = [
    'localhost',
    '127.0.0.1',
    '[::1]',
  ].includes(url.hostname);

  const allowedProtocol =
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && isLocal);

  if (!allowedProtocol) {
    throw new LedgerHttpError(
      'Use HTTPS for Ledger, or HTTP only for local development.',
      'invalid-settings',
    );
  }

  // Endpoint paths are resolved relative to the base URL, so it must end with "/":
  // new URL('consent/v1/…', 'https://gateway.example.com/ledger') would drop /ledger.
  const path = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
  const segments = path.split('/').slice(1, -1);

  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    // An empty segment ("//") or a consent endpoint path is not an API base URL.
    segments.some((segment) => segment === '' || segment.toLowerCase() === 'consent')
  ) {
    throw new LedgerHttpError(
      'Use only the Ledger API base URL as baseUrl, such as https://api.enzuzo.com, without credentials, a query, a fragment, or an endpoint path.',
      'invalid-settings',
    );
  }

  url.pathname = path;
  return url;
}

// Discard response bodies that we do not need to inspect.
function discardBody(response: Response): void {
  try {
    void response.body?.cancel().catch(() => {});
  } catch {
    // Cleanup failure must not expose an upstream error
    // or change the result of the lookup.
  }
}

class ResponseTooLargeError extends Error {}

// Enforce the cap on actual streamed UTF-8 bytes, independent of headers.
async function readBoundedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing response body.');
  let cancelled = false;
  const cancel = (): void => {
    if (cancelled) return;
    cancelled = true;
    try { void reader.cancel().catch(() => {}); } catch { /* Best effort. */ }
  };
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error('Response deadline exceeded.'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  if (signal.aborted) onAbort();

  const reading = (async (): Promise<unknown> => {
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_RESPONSE_BYTES) throw new ResponseTooLargeError();
      chunks.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  })();

  try {
    return await Promise.race([reading, aborted]);
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch { /* Cleanup must not replace the result. */ }
  }
}

// Combine the client's timeout with an optional caller signal.
function requestSignals(timeoutMs: number, external: AbortSignal | undefined) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return {
    signal: external ? AbortSignal.any([timeout, external]) : timeout,
    // Report a caller's cancellation in preference to the client's timeout.
    stopped: (): 'aborted' | 'timeout' | undefined =>
      external?.aborted ? 'aborted' : timeout.aborted ? 'timeout' : undefined,
  };
}

function isValidSignal(value: unknown): value is AbortSignal | undefined {
  return value === undefined || value instanceof AbortSignal;
}

export function createHttpLedgerClient(
  options: HttpLedgerOptions,
): HttpLedgerClient {
  const checked = optionsSchema.safeParse(options);

  if (!checked.success) {
    // Do not include the original settings in the error:
    // they contain the access token.
    throw new LedgerHttpError(
      'Invalid Ledger settings. Check the base URL, ledger UUID, token, and timeout (1-60000 ms).',
      'invalid-settings',
    );
  }

  // Keep validated settings rather than repeatedly reading
  // the caller's options object.
  const { ledgerId, readToken, timeoutMs } = checked.data;
  const baseUrl = validateBaseUrl(checked.data.baseUrl);
  const request = options.fetchImpl ?? globalThis.fetch;

  if (typeof request !== 'function') {
    throw new LedgerHttpError(
      'A fetch function is required.',
      'invalid-settings',
    );
  }

  return {
    ledgerId,

    async readRecord(
      recordId: string,
      requestOptions?: LedgerRequestOptions,
    ): Promise<LedgerReadResult> {
      // 1. Validate the requested record ID and options.
      const lookup = recordIdSchema.safeParse(recordId);

      if (!lookup.success) {
        throw new LedgerHttpError(
          'Record ID must be a valid UUID.',
          'invalid-request',
        );
      }

      const external = requestOptions?.signal;
      if (!isValidSignal(external)) {
        throw new LedgerHttpError(
          'Request signal must be an AbortSignal.',
          'invalid-request',
        );
      }

      // 2. Build the full GET address, keeping any base path prefix such as /ledger.
      const url = new URL(
        `consent/v1/${ledgerId}/state/${lookup.data}`,
        baseUrl,
      );

      // 3. Send the request with a timeout.
      const { signal, stopped } = requestSignals(timeoutMs, external);
      let response: Response;

      try {
        response = await request(url, {
          method: 'GET',

          headers: {
            Authorization: `Bearer ${readToken}`,
            Accept: 'application/json',
          },

          signal,
          redirect: 'error',
        });
      } catch {
        const reason = stopped();
        if (reason === 'aborted') {
          throw new LedgerHttpError('Ledger request was cancelled.', 'aborted');
        }
        if (reason === 'timeout') {
          throw new LedgerHttpError('Ledger request timed out.', 'timeout');
        }

        throw new LedgerHttpError(
          'Ledger request could not be completed.',
          'network',
        );
      }

      // 4. A missing record is an expected result.
      if (response.status === 404) {
        discardBody(response);

        return {
          status: 'not-found',
        };
      }

      // Only HTTP 200 is the expected successful read response.
      if (response.status !== 200) {
        discardBody(response);

        const code: LedgerHttpErrorCode =
          response.status === 401 ? 'unauthorized'
            : response.status === 403 ? 'forbidden'
              : response.status === 429 ? 'rate-limited'
                : 'http-status';

        throw new LedgerHttpError(
          `Ledger request failed (HTTP ${response.status}).`,
          code,
          response.status,
        );
      }

      // 5. Read the response as JSON.
      let json: unknown;

      try {
        json = await readBoundedJson(response, signal);
      } catch (error) {
        const reason = stopped();
        if (reason === 'aborted') {
          throw new LedgerHttpError('Ledger response was cancelled.', 'aborted');
        }
        if (reason === 'timeout') {
          throw new LedgerHttpError('Ledger response timed out.', 'timeout');
        }

        if (error instanceof ResponseTooLargeError) {
          throw new LedgerHttpError(
            'Ledger response exceeds the 131072-byte limit.',
            'response-too-large',
          );
        }

        throw new LedgerHttpError(
          'Ledger response could not be read as JSON.',
          'invalid-response',
        );
      }

      // 6. Validate the response's structure.
      const parsed = ledgerRecordSchema.safeParse(json);

      if (!parsed.success) {
        throw new LedgerHttpError(
          'Ledger response has an invalid structure.',
          'invalid-response',
        );
      }

      const record = parsed.data;

      // 7. Reject a valid-looking response for a different ledger or record.
      if (
        !sameUuid(record.metadata.ledgerId, ledgerId) ||
        !sameUuid(record.metadata.id, lookup.data)
      ) {
        throw new LedgerHttpError(
          'Ledger response does not match the requested record.',
          'invalid-response',
        );
      }

      // 8. Return the validated record, not the original JSON.
      return {
        status: 'found',
        record,
      };
    },

    async writeRecord(
      payload: unknown,
      requestOptions?: LedgerRequestOptions,
    ): Promise<LedgerWriteResult> {
      // 1. Validate before making any request.
      const external = requestOptions?.signal;
      if (!isValidSignal(external)) {
        return { status: 'rejected', reason: 'Request signal must be an AbortSignal.' };
      }

      let parsed: LedgerWritePayload;
      try {
        if (!isBoundedJson(payload)) {
          return {
            status: 'rejected',
            reason: 'Payload must contain JSON values only (maximum depth 64 and 10000 values).',
          };
        }
        const checkedPayload = ledgerWriteSchema.safeParse(payload);
        if (!checkedPayload.success) {
          return { status: 'rejected', reason: 'Invalid Ledger write payload.' };
        }
        parsed = checkedPayload.data;
      } catch {
        return {
          status: 'rejected',
          reason: 'Ledger write payload could not be validated.',
        };
      }

      // The body's ledgerId must name the ledger in the path, or Ledger answers 400.
      if (!sameUuid(parsed.ledgerId, ledgerId)) {
        return {
          status: 'rejected',
          reason: 'Payload ledgerId does not match the configured ledger.',
        };
      }

      // 2. Serialize once and measure the actual UTF-8 byte length.
      let body: string;

      try {
        body = JSON.stringify(parsed);
      } catch {
        return {
          status: 'rejected',
          reason: 'Payload could not be serialized as JSON.',
        };
      }

      const bodyLength = new TextEncoder().encode(body).byteLength;

      if (bodyLength > 65_536) {
        return {
          status: 'rejected',
          reason: 'Ledger payload exceeds the 65536-byte limit.',
        };
      }

      // A request that was never sent cannot have been accepted.
      if (external?.aborted) {
        return { status: 'rejected', reason: 'Ledger write was cancelled before sending.' };
      }

      // 3. Submit once to the v1 endpoint. Never automatically retry a write,
      // and never fall back to another endpoint: either could create a second record.
      const url = new URL(
        `consent/v1/${ledgerId}/state`,
        baseUrl,
      );

      const { signal, stopped } = requestSignals(timeoutMs, external);

      try {
        const response = await request(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'Content-Length': String(bodyLength),
          },
          body,
          signal,
          redirect: 'error',
        });

        if (response.status !== 202) {
          discardBody(response);

          // Ledger answers 400 (invalid body or ledgerId mismatch), 404 (unknown
          // ledger), 413 (over 64 KiB), and 415 (unknown charset) before enqueueing.
          // 411 and 429 come from the edge before the handler runs.
          const rejected = [400, 404, 411, 413, 415, 429].includes(
            response.status,
          );

          return {
            status: rejected ? 'rejected' : 'unknown',
            reason: `Ledger write returned HTTP ${response.status}.`,
          };
        }

        // 4. HTTP 202 needs a valid acknowledgement body.
        const json: unknown = await readBoundedJson(response, signal);
        const acknowledgement = acceptedWriteSchema.safeParse(json);

        if (!acknowledgement.success) {
          return {
            status: 'unknown',
            reason: 'Ledger returned an invalid write acknowledgement.',
          };
        }

        // A 202 naming another ledger cannot be trusted either way.
        if (!sameUuid(acknowledgement.data.metadata.ledgerId, ledgerId)) {
          return {
            status: 'unknown',
            reason: 'Ledger acknowledged the write for a different ledger; acceptance is unknown.',
          };
        }

        return {
          status: 'accepted',
          recordId: acknowledgement.data.metadata.id,
        };
      } catch (error) {
        // The server may have accepted the write before the
        // connection failed or the acknowledgement became unreadable.
        const reason = stopped();
        return {
          status: 'unknown',
          reason: reason === 'aborted'
            ? 'Ledger write was cancelled; acceptance is unknown.'
            : reason === 'timeout'
              ? 'Ledger write timed out; acceptance is unknown.'
              : error instanceof ResponseTooLargeError
                ? 'Ledger write acknowledgement exceeds the 131072-byte limit; acceptance is unknown.'
                : 'Ledger write acknowledgement could not be obtained.',
        };
      }
    },
  };
}
