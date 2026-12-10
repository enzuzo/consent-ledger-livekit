import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createHttpLedgerClient,
  LEDGER_SURFACE_KINDS,
  LedgerHttpError,
} from '../../src/ledger/http.js';

const ledgerId = '11111111-1111-4111-8111-111111111111';
const recordId = '22222222-2222-4222-8222-222222222222';
const readToken = 'synthetic-read-token';

function client(fetchImpl: typeof fetch, timeoutMs = 1_000) {
  return createHttpLedgerClient({
    baseUrl: 'http://127.0.0.1:8080',
    ledgerId,
    readToken,
    timeoutMs,
    fetchImpl,
  });
}

function payload(custom: Record<string, unknown> = {}) {
  return {
    ledgerId,
    surface: { kind: 'device', metadata: { platform: 'synthetic-platform', custom } },
    categories: ['necessary'],
    action: 'decline',
  };
}

// Ledger API v1's answer to an accepted write (HTTP 202).
function acknowledgement(id = recordId, ledger = ledgerId) {
  return {
    apiVersion: 'v1',
    kind: 'RecordConsentStateResponse',
    metadata: { ledgerId: ledger, recordedAt: '2026-10-28T12:00:00Z', id },
  };
}

// Ledger API v1's stored record: identity and metadata, then the submitted spec.
function receipt(input: { metadata?: Record<string, unknown> } & Record<string, unknown> = payload()) {
  const { ledgerId: ledger, metadata, ...spec } = input;
  return {
    apiVersion: 'v1',
    kind: 'ConsentState',
    metadata: { ledgerId: ledger, id: recordId, recordedAt: '2026-10-28T12:00:00Z', ...metadata },
    spec,
  };
}

test('rejects misplaced or non-JSON consent data before making a request', async () => {
  let requests = 0;
  const ledger = client(async () => {
    requests += 1;
    return Response.json(acknowledgement(), { status: 202 });
  });

  const invalidPayloads: unknown[] = [
    { ...payload(), surface: { kind: 'device', noticeVersion: 'misplaced' } },
    // Consent Ledger keeps only platform and custom in surface metadata and strips anything else.
    { ...payload(), surface: { kind: 'meeting', metadata: { noticeVersion: 'misplaced' } } },
    { ...payload(), surface: { kind: 'meeting', metadata: { platform: 'livekit', sdk: 'misplaced' } } },
    { ...payload(), surface: { kind: 'meeting', metadata: { platform: 42 } } },
    { ...payload(), surface: { kind: 'meeting', metadata: { custom: 'not an object' } } },
    { ...payload(), metadata: { settings: { mode: 'opt-in', noticeVersion: 'misplaced' } } },
    { ...payload(), metadata: { session: { id: 'misplaced' } } },
    // Consent Ledger refuses surface kinds outside its list.
    ...['livekit', 'other', 'test-fixture', 'Meeting', '', 42].map((kind) => ({ ...payload(), surface: { kind } })),
  ];

  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  let tooDeep: unknown = 'leaf';
  for (let depth = 0; depth < 66; depth += 1) tooDeep = { nested: tooDeep };

  const invalidValues: unknown[] = [
    undefined, NaN, Infinity, -Infinity, 1n,
    () => 'not JSON', Symbol('not JSON'), cyclic, tooDeep,
    new Date('2026-10-28T12:00:00Z'),
    Array.from({ length: 10_001 }, () => 0),
  ];

  for (const value of invalidValues) {
    invalidPayloads.push(payload({ value }));
    invalidPayloads.push({
      ...payload(),
      metadata: { consentSignal: { kind: 'test-fixture', value: { value } } },
    });
  }

  invalidPayloads.push(payload({ [Symbol('hidden field')]: 'not JSON' }));
  invalidPayloads.push(payload(JSON.parse('{"__proto__":{"noticeVersion":"must-not-disappear"}}')));
  let getterCalls = 0;
  const accessor = Object.defineProperty({}, 'value', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return 'must not be evaluated';
    },
  });
  invalidPayloads.push(payload(accessor));

  for (const [index, input] of invalidPayloads.entries()) {
    const result = await ledger.writeRecord(input);
    assert.equal(result.status, 'rejected', `invalid payload ${index}`);
  }
  assert.equal(getterCalls, 0);
  assert.equal(requests, 0);
});

test('sends each surface kind Consent Ledger accepts', async () => {
  const sent: unknown[] = [];
  const ledger = client(async (_url, init) => {
    sent.push(JSON.parse(init?.body as string).surface.kind);
    return Response.json(acknowledgement(), { status: 202 });
  });
  for (const kind of LEDGER_SURFACE_KINDS) {
    assert.equal((await ledger.writeRecord({ ...payload(), surface: { kind } })).status, 'accepted', kind);
  }
  assert.deepEqual(sent, ['web', 'mobile', 'chat', 'voice', 'meeting', 'device']);
});

test('preserves JSON consent data through writing and reading its receipt', async () => {
  const input = {
    ...payload({
      noticeVersion: 'synthetic-notice-v1',
      values: [null, true, false, 0, -1.5, '한글'],
      nested: { enabled: true, identifiers: ['one', 'two'] },
    }),
    metadata: {
      user: 'synthetic-participant',
      session: 'synthetic-session',
      settings: { mode: 'opt-in' },
      abTest: { bucket: 'synthetic-bucket', name: 'synthetic-test' },
      consentSignal: {
        kind: 'test-fixture',
        value: { choice: 'decline', nested: [null, { enabled: false }] },
      },
      custom: { reference: 'synthetic-reference', nested: { list: [1, 2] } },
    },
  };
  const stored = receipt({ ...input, metadata: { ...input.metadata, country: 'CA', region: 'Ontario' } });
  let writes = 0;
  let reads = 0;
  const ledger = client(async (url, init) => {
    if (init?.method === 'POST') {
      writes += 1;
      assert.equal(String(url), `http://127.0.0.1:8080/consent/v1/${ledgerId}/state`);
      assert.equal(typeof init.body, 'string');
      const body = init.body as string;
      assert.deepEqual(JSON.parse(body), input);
      const headers = new Headers(init.headers);
      assert.equal(headers.get('content-length'), String(new TextEncoder().encode(body).byteLength));
      assert.equal(headers.get('authorization'), null);
      return Response.json(acknowledgement(), { status: 202 });
    }
    reads += 1;
    assert.equal(init?.method, 'GET');
    assert.equal(String(url), `http://127.0.0.1:8080/consent/v1/${ledgerId}/state/${recordId}`);
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${readToken}`);
    return Response.json(stored);
  });

  assert.deepEqual(await ledger.writeRecord(input), { status: 'accepted', recordId });
  const read = await ledger.readRecord(recordId);
  assert.equal(read.status, 'found');
  if (read.status === 'found') assert.deepEqual(read.record, stored);
  assert.equal(writes, 1);
  assert.equal(reads, 1);
});

test('caps streamed receipt and acknowledgement bytes without retrying a write', async () => {
  let requests = 0;
  let cancellations = 0;
  const padding = 'private-fixture-'.repeat(10_000);
  const ledger = client(async (_url, init) => {
    requests += 1;
    const value = init?.method === 'POST'
      ? { ...acknowledgement(), padding }
      : receipt({ ...payload(), metadata: { padding } });
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    assert.ok(bytes.byteLength > 128 * 1024);
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.byteLength) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.slice(offset, offset + 4_096));
        offset += 4_096;
      },
      cancel() { cancellations += 1; },
    });
    return new Response(stream, {
      status: init?.method === 'POST' ? 202 : 200,
      headers: { 'Content-Type': 'application/json', 'Content-Length': '1' },
    });
  });

  await assert.rejects(ledger.readRecord(recordId), (error: unknown) => {
    assert.ok(error instanceof LedgerHttpError);
    assert.ok(!error.message.includes('private-fixture'));
    assert.ok(!error.message.includes(readToken));
    return true;
  });
  const write = await ledger.writeRecord(payload());
  assert.equal(write.status, 'unknown');
  if (write.status === 'unknown') {
    assert.ok(!write.reason.includes('private-fixture'));
    assert.ok(!write.reason.includes(readToken));
  }
  assert.equal(requests, 2);
  assert.equal(cancellations, 2);
});

test('a timeout while reading an acknowledgement leaves write acceptance unknown', async () => {
  let requests = 0;
  const ledger = client(async (_url, init) => {
    requests += 1;
    const signal = init?.signal;
    assert.ok(signal);
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        const abort = () => controller.error(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      },
    }), { status: init?.method === 'POST' ? 202 : 200 });
  }, 20);

  // AbortSignal.timeout uses an unref'ed timer; keep this isolated fake stream alive.
  const keepAlive = setTimeout(() => {}, 1_000);
  try {
    await assert.rejects(ledger.readRecord(recordId), (error: unknown) => {
      assert.ok(error instanceof LedgerHttpError);
      assert.match(error.message, /timed out/i);
      assert.equal(error.code, 'timeout');
      return true;
    });
    const result = await ledger.writeRecord(payload());
    assert.equal(result.status, 'unknown');
    if (result.status === 'unknown') assert.match(result.reason, /timed out/i);
    assert.equal(requests, 2);
  } finally {
    clearTimeout(keepAlive);
  }
});

test('a caller signal cancels requests: before sending a write is rejected, after sending it is unknown', async () => {
  let requests = 0;
  const ledger = client(async (_url, init) => {
    requests += 1;
    const signal = init?.signal;
    assert.ok(signal);
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  assert.equal(ledger.ledgerId, ledgerId);

  const cancelled = new AbortController();
  cancelled.abort();
  assert.deepEqual(await ledger.writeRecord(payload(), { signal: cancelled.signal }), {
    status: 'rejected',
    reason: 'Ledger write was cancelled before sending.',
  });
  assert.equal(requests, 0);

  const reading = new AbortController();
  const read = ledger.readRecord(recordId, { signal: reading.signal });
  reading.abort();
  await assert.rejects(read, (error: unknown) => {
    assert.ok(error instanceof LedgerHttpError);
    assert.equal(error.code, 'aborted');
    return true;
  });

  const writing = new AbortController();
  const write = ledger.writeRecord(payload(), { signal: writing.signal });
  writing.abort();
  assert.deepEqual(await write, {
    status: 'unknown',
    reason: 'Ledger write was cancelled; acceptance is unknown.',
  });
  assert.equal(requests, 2);

  await assert.rejects(
    ledger.readRecord(recordId, { signal: 'not a signal' as never }),
    (error: unknown) => error instanceof LedgerHttpError && error.code === 'invalid-request',
  );
  assert.equal((await ledger.writeRecord(payload(), { signal: {} as never })).status, 'rejected');
});

test('classifies read failures by code and treats rate-limited writes as rejected', async () => {
  for (const [status, code] of [
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [429, 'rate-limited'],
    [500, 'http-status'],
  ] as const) {
    const ledger = client(async () => new Response('private-problem-detail', { status }));
    await assert.rejects(ledger.readRecord(recordId), (error: unknown) => {
      assert.ok(error instanceof LedgerHttpError);
      assert.equal(error.code, code);
      assert.equal(error.status, status);
      assert.ok(!error.message.includes('private-problem-detail'));
      return true;
    });
  }
  for (const [status, outcome] of [
    [400, 'rejected'], [404, 'rejected'], [413, 'rejected'], [415, 'rejected'], [429, 'rejected'],
    [401, 'unknown'], [500, 'unknown'], [503, 'unknown'],
  ] as const) {
    const ledger = client(async () => new Response(null, { status }));
    assert.equal((await ledger.writeRecord(payload())).status, outcome, `HTTP ${status}`);
  }
  assert.throws(
    () => createHttpLedgerClient({ baseUrl: 'http://example.com', ledgerId, readToken, timeoutMs: 1_000 }),
    (error: unknown) => error instanceof LedgerHttpError && error.code === 'invalid-settings',
  );
});

test('reads receipts with categories and actions Ledger may add later', async () => {
  const stored = receipt({ ...payload(), categories: ['necessary', 'recording'], action: 'future-action' });
  const ledger = client(async () => Response.json(stored));
  const read = await ledger.readRecord(recordId);
  assert.equal(read.status, 'found');
  if (read.status === 'found') {
    assert.deepEqual(read.record.spec.categories, ['necessary', 'recording']);
    assert.equal(read.record.spec.action, 'future-action');
  }
  const write = await ledger.writeRecord({ ...payload(), categories: ['recording'] });
  assert.equal(write.status, 'rejected', 'writes still use the known categories');
});

// Regression tests for Ledger API v1 (paths under /consent/v1/:ledgerId/, `ledgerId`
// in the body, and the `metadata`/`spec` resource envelope).

test('uses only the v1 paths, sends ledgerId, and never retries or falls back to another write endpoint', async () => {
  for (const [status, outcome] of [[202, 'accepted'], [404, 'rejected'], [503, 'unknown']] as const) {
    const calls: { method: string; url: string }[] = [];
    const ledger = client(async (url, init) => {
      calls.push({ method: init?.method ?? 'GET', url: String(url) });
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body as string) as Record<string, unknown>;
        assert.equal(body.ledgerId, ledgerId);
        assert.equal('group' in body, false);
        return status === 202
          ? Response.json(acknowledgement(), { status })
          : new Response(null, { status });
      }
      return Response.json(receipt());
    });
    assert.equal((await ledger.writeRecord(payload())).status, outcome, `HTTP ${status}`);
    if (status === 202) assert.equal((await ledger.readRecord(recordId)).status, 'found');
    assert.deepEqual(calls, [
      { method: 'POST', url: `http://127.0.0.1:8080/consent/v1/${ledgerId}/state` },
      ...(status === 202
        ? [{ method: 'GET', url: `http://127.0.0.1:8080/consent/v1/${ledgerId}/state/${recordId}` }]
        : []),
    ], `one request per write for HTTP ${status}, never the old /consent/:ledgerId/v1/ path`);
  }
});

test('rejects payloads that still use group, or name another ledger, before making a request', async () => {
  let requests = 0;
  const ledger = client(async () => {
    requests += 1;
    return Response.json(acknowledgement(), { status: 202 });
  });
  const { ledgerId: _ledgerId, ...withoutLedger } = payload();
  for (const input of [
    { ...withoutLedger, group: ledgerId },
    { ...payload(), group: ledgerId },
    { ...payload(), ledgerId: '33333333-3333-4333-8333-333333333333' },
    { ...payload(), ledgerId: 'not-a-uuid' },
  ]) {
    assert.equal((await ledger.writeRecord(input)).status, 'rejected', JSON.stringify(input));
  }
  assert.equal(requests, 0);
});

test('takes the record ID from metadata.id and treats any other 202 body as unknown', async () => {
  const accepted = client(async () => Response.json(acknowledgement(), { status: 202 }));
  assert.deepEqual(await accepted.writeRecord(payload()), { status: 'accepted', recordId });

  const { metadata, ...envelope } = acknowledgement();
  const untrusted: [string, unknown][] = [
    ['the pre-v1 acknowledgement', { recordId }],
    ['a record ID outside metadata', { ...envelope, recordId, metadata: { ...metadata, id: undefined } }],
    ['no metadata', envelope],
    ['a record ID that is not a UUID', { ...envelope, metadata: { ...metadata, id: 'record-1' } }],
    ['another kind', { ...envelope, kind: 'ConsentState', metadata }],
    ['another API version', { ...envelope, apiVersion: 'v2', metadata }],
    ['no recordedAt', { ...envelope, metadata: { ledgerId, id: recordId } }],
    ['another ledger', acknowledgement(recordId, '33333333-3333-4333-8333-333333333333')],
  ];
  for (const [label, body] of untrusted) {
    let requests = 0;
    const ledger = client(async () => {
      requests += 1;
      return Response.json(body, { status: 202 });
    });
    const result = await ledger.writeRecord(payload());
    assert.equal(result.status, 'unknown', label);
    assert.equal(requests, 1, `${label}: the write is not repeated`);
  }
});

test('reads the metadata and spec envelope and rejects other shapes or another record', async () => {
  const flat = { ...payload(), recordId, recordedAt: '2026-10-28T12:00:00Z' };
  const valid = receipt();
  const invalid: [string, unknown][] = [
    ['the pre-v1 flat record', flat],
    ['another kind', { ...valid, kind: 'RecordConsentStateResponse' }],
    ['another API version', { ...valid, apiVersion: 'v2' }],
    ['no spec', { ...valid, spec: undefined }],
    ['no categories', { ...valid, spec: { ...valid.spec, categories: undefined } }],
    ['no recordedAt', { ...valid, metadata: { ...valid.metadata, recordedAt: undefined } }],
    ['an invalid recordedAt', { ...valid, metadata: { ...valid.metadata, recordedAt: 'yesterday' } }],
    ['another ledger', { ...valid, metadata: { ...valid.metadata, ledgerId: '33333333-3333-4333-8333-333333333333' } }],
    ['another record', { ...valid, metadata: { ...valid.metadata, id: '44444444-4444-4444-8444-444444444444' } }],
  ];
  for (const [label, body] of invalid) {
    const ledger = client(async () => Response.json(body));
    await assert.rejects(ledger.readRecord(recordId), (error: unknown) => {
      assert.ok(error instanceof LedgerHttpError, label);
      assert.equal(error.code, 'invalid-response', label);
      return true;
    });
  }
});

test('matches Ledger’s lowercase UUIDs to a ledger ID configured in uppercase', async () => {
  const upper = ledgerId.toUpperCase();
  const calls: string[] = [];
  const ledger = createHttpLedgerClient({
    baseUrl: 'http://127.0.0.1:8080',
    ledgerId: upper,
    readToken,
    timeoutMs: 1_000,
    fetchImpl: async (url, init) => {
      calls.push(String(url));
      return init?.method === 'POST'
        ? Response.json(acknowledgement(), { status: 202 })
        : Response.json(receipt());
    },
  });
  assert.deepEqual(await ledger.writeRecord({ ...payload(), ledgerId: upper }), { status: 'accepted', recordId });
  assert.equal((await ledger.readRecord(recordId.toUpperCase())).status, 'found');
  assert.equal(calls.length, 2);
});

test('keeps a base URL path prefix such as /ledger in both endpoint URLs', async () => {
  for (const [baseUrl, origin] of [
    ['https://gateway.example.com/ledger', 'https://gateway.example.com/ledger'],
    ['https://gateway.example.com/ledger/', 'https://gateway.example.com/ledger'],
    ['https://api.enzuzo.com', 'https://api.enzuzo.com'],
    ['https://api.enzuzo.com/', 'https://api.enzuzo.com'],
    ['https://ledger.enzuzo.com', 'https://ledger.enzuzo.com'],
    ['https://ledger.enzuzo.com/', 'https://ledger.enzuzo.com'],
    ['http://localhost:8080/api/ledger', 'http://localhost:8080/api/ledger'],
  ] as const) {
    const calls: string[] = [];
    const ledger = createHttpLedgerClient({
      baseUrl,
      ledgerId,
      readToken,
      timeoutMs: 1_000,
      fetchImpl: async (url, init) => {
        calls.push(`${init?.method} ${String(url)}`);
        return init?.method === 'POST'
          ? Response.json(acknowledgement(), { status: 202 })
          : Response.json(receipt());
      },
    });
    assert.equal((await ledger.writeRecord(payload())).status, 'accepted', baseUrl);
    assert.equal((await ledger.readRecord(recordId)).status, 'found', baseUrl);
    assert.deepEqual(calls, [
      `POST ${origin}/consent/v1/${ledgerId}/state`,
      `GET ${origin}/consent/v1/${ledgerId}/state/${recordId}`,
    ], baseUrl);
  }
});

test('refuses base URLs with credentials, a query, a fragment, an empty segment, or an endpoint path', () => {
  for (const baseUrl of [
    'https://user:secret@gateway.example.com/ledger',
    'https://gateway.example.com/ledger?region=ca',
    'https://gateway.example.com/ledger#top',
    'https://gateway.example.com/ledger//',
    `https://gateway.example.com/ledger/consent/v1/${ledgerId}/state`,
    `https://ledger.enzuzo.com/consent/v1/${ledgerId}/state`,
    'http://gateway.example.com/ledger',
    'ftp://gateway.example.com/ledger',
    'not a url',
  ]) {
    assert.throws(
      () => createHttpLedgerClient({ baseUrl, ledgerId, readToken, timeoutMs: 1_000 }),
      (error: unknown) => {
        assert.ok(error instanceof LedgerHttpError, baseUrl);
        assert.equal(error.code, 'invalid-settings', baseUrl);
        assert.ok(!error.message.includes('secret'), 'the error never repeats the URL');
        return true;
      },
    );
  }
});
