import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createConsentClient,
  createHttpLedgerClient,
  createLedgerConsentAdapter,
  INTEGRATION_ID,
  proposedLedgerMapping,
  readReceiptFields,
  type ConsentDecision,
  type LedgerRecord,
  type LedgerConsentMapping,
} from '../../src/index.js';
import { startFakeLedgerServer } from '../support/fake-ledger-server.js';

const ledgerId = '11111111-1111-4111-8111-111111111111';
const mapping = proposedLedgerMapping();

function decision(overrides: Partial<ConsentDecision> = {}): ConsentDecision {
  return {
    sessionId: 'synthetic-room',
    participantId: 'synthetic-alice',
    purposeId: 'recording',
    noticeVersion: 'notice-1',
    revision: 1,
    choice: 'accept',
    ...overrides,
  };
}

type FakeLedgerOptions = {
  /** Reads that return 404 before a stored record becomes readable. */
  notReadableFor?: number;
  writeStatus?: number;
  readStatus?: number;
  tamper?: (stored: Record<string, unknown>) => void;
};

// Ledger API v1's resource for a stored record (internal form in, envelope out).
function resource(stored: Record<string, unknown>) {
  const { ledgerId: ledger, recordId, recordedAt, metadata, ...spec } = stored;
  return {
    apiVersion: 'v1',
    kind: 'ConsentState',
    metadata: { ledgerId: ledger, id: recordId, recordedAt, ...(metadata as Record<string, unknown>) },
    spec,
  };
}

// Simulates Ledger's asynchronous ingestion: 202 first, readable later.
function fakeLedger(options: FakeLedgerOptions = {}) {
  const stored = new Map<string, { record: Record<string, unknown>; reads: number }>();
  const written: unknown[] = [];
  let reads = 0;
  const fetchImpl: typeof fetch = async (url, init) => {
    if (init?.method === 'POST') {
      if (options.writeStatus) return new Response(null, { status: options.writeStatus });
      const body = JSON.parse(init.body as string);
      written.push(body);
      const recordId = randomUUID();
      const record = {
        ...body,
        recordId,
        recordedAt: '2026-10-28T16:05:12.123456789Z',
        metadata: { ...body.metadata, country: 'CA', region: 'ON' },
      };
      options.tamper?.(record);
      stored.set(recordId, { record, reads: 0 });
      return Response.json({
        apiVersion: 'v1',
        kind: 'RecordConsentStateResponse',
        metadata: { ledgerId: body.ledgerId, recordedAt: record.recordedAt, id: recordId },
      }, { status: 202 });
    }
    reads += 1;
    if (options.readStatus) return new Response(null, { status: options.readStatus });
    const entry = stored.get(String(url).split('/').at(-1)!);
    if (!entry || entry.reads++ < (options.notReadableFor ?? 0)) return new Response(null, { status: 404 });
    return Response.json(resource(entry.record));
  };
  const client = createHttpLedgerClient({
    baseUrl: 'http://127.0.0.1:8080',
    ledgerId,
    readToken: 'synthetic-read-token',
    timeoutMs: 1_000,
    fetchImpl,
  });
  return { client, written, reads: () => reads };
}

function clientFor(ledger: ReturnType<typeof fakeLedger>, confirmationTimeoutMs = 2_000, map: LedgerConsentMapping = mapping) {
  return createConsentClient({
    confirmationTimeoutMs,
    ledger: createLedgerConsentAdapter({ client: ledger.client, mapping: map, readBackIntervalMs: 5 }),
  });
}

test('the mapping stores acceptances as analytics and keeps the original choice and session separately', () => {
  const accept = mapping({ ledgerId, submissionId: 'submission-1', decision: decision() });
  assert.deepEqual(accept, {
    ledgerId,
    surface: {
      kind: 'meeting',
      metadata: {
        platform: 'livekit',
        custom: {
          sdk: 'consent-ledger-livekit',
          submissionId: 'submission-1',
          purposeId: 'recording',
          revision: 1,
          choice: 'accept',
        },
      },
    },
    categories: ['analytics'],
    action: 'accept',
    metadata: { user: 'synthetic-alice', session: 'synthetic-room', settings: 'notice-1' },
  });
  for (const choice of ['decline', 'withdraw'] as const) {
    const mapped = mapping({ ledgerId, submissionId: 's', decision: decision({ choice }) });
    assert.deepEqual(mapped.categories, []);
    assert.equal(mapped.action, 'decline');
    assert.equal(mapped.surface.metadata?.custom?.choice, choice, 'Ledger action alone cannot tell decline from withdraw');
  }
  const meetingB = mapping({ ledgerId, submissionId: 's', decision: decision({ sessionId: 'session-b' }) });
  assert.equal(meetingB.metadata?.session, 'session-b');
});

test('new records use the meeting surface kind and name LiveKit as the platform, never as the surface kind', () => {
  for (const choice of ['accept', 'decline', 'withdraw'] as const) {
    const written = mapping({ ledgerId, submissionId: 's', decision: decision({ choice }) });
    assert.equal(written.surface.kind, 'meeting');
    assert.equal(written.surface.metadata?.platform, 'livekit');
    assert.equal(written.surface.metadata?.custom?.sdk, INTEGRATION_ID);
    // Consent Ledger strips surface fields other than platform and custom.
    assert.deepEqual(Object.keys(written.surface.metadata ?? {}).sort(), ['custom', 'platform']);
  }
  // The option takes only kinds Consent Ledger accepts, other than web, its website banner surface.
  for (const surfaceKind of ['mobile', 'chat', 'voice', 'meeting', 'device'] as const) {
    assert.equal(proposedLedgerMapping({ surfaceKind })({ ledgerId, submissionId: 's', decision: decision() }).surface.kind, surfaceKind);
  }
  for (const surfaceKind of ['livekit', 'web', 'other', 'Meeting', 'video-call', ' ', '', 42]) {
    assert.throws(() => proposedLedgerMapping({ surfaceKind } as never), TypeError, String(surfaceKind));
  }
});

test('keeps each meeting separate: its own record, receipt, and permission for the same participant', async () => {
  const ledger = fakeLedger({ notReadableFor: 1 });
  const consent = clientFor(ledger);
  const alice = { participantId: 'synthetic-alice', purposeId: 'recording' };
  const inA = await consent.submitDecision(decision({ sessionId: 'session-a', choice: 'accept' }));
  assert.deepEqual(
    await consent.checkPermission({ sessionId: 'session-b', purposeId: 'recording', participantIds: [alice.participantId] }),
    { permitted: false, blocked: [{ participantId: alice.participantId, reason: 'missing' }] },
    'an acceptance in meeting A does not carry into meeting B',
  );
  const inB = await consent.submitDecision(decision({ sessionId: 'session-b', choice: 'decline' }));

  assert.equal(inA.confirmation.status, 'confirmed');
  assert.equal(inB.confirmation.status, 'confirmed');
  const recordA = inA.confirmation.status === 'confirmed' ? inA.confirmation.recordId : '';
  const recordB = inB.confirmation.status === 'confirmed' ? inB.confirmation.recordId : '';
  assert.notEqual(recordA, recordB);

  // Each receipt is read back by its record ID and carries its own session.
  for (const [recordId, sessionId, categories] of [
    [recordA, 'session-a', ['analytics']],
    [recordB, 'session-b', []],
  ] as const) {
    const read = await ledger.client.readRecord(recordId);
    assert.equal(read.status, 'found');
    if (read.status === 'found') {
      assert.equal(read.record.metadata.session, sessionId);
      assert.equal(read.record.metadata.user, alice.participantId);
      assert.deepEqual(read.record.spec.categories, categories);
    }
  }
  assert.equal((await consent.getCurrentDecision({ ...alice, sessionId: 'session-a' }))?.confirmation.status, 'confirmed');
  assert.deepEqual(
    await consent.checkPermission({ sessionId: 'session-a', purposeId: 'recording', participantIds: [alice.participantId] }),
    { permitted: true },
  );
  assert.deepEqual(
    await consent.checkPermission({ sessionId: 'session-b', purposeId: 'recording', participantIds: [alice.participantId] }),
    { permitted: false, blocked: [{ participantId: alice.participantId, reason: 'declined' }] },
  );

  await consent.endSession('session-a');
  assert.equal(await consent.getCurrentDecision({ ...alice, sessionId: 'session-a' }), undefined);
  assert.equal((await consent.getCurrentDecision({ ...alice, sessionId: 'session-b' }))?.decision.choice, 'decline');
});

test('does not confirm a receipt stored for another session, choice, surface, or participant, or with a field dropped or added', async () => {
  const tampering: [string, (record: Record<string, unknown>) => void][] = [
    ['session', (record) => {
      (record.metadata as Record<string, unknown>).session = 'session-b';
    }],
    ['missing session', (record) => {
      delete (record.metadata as Record<string, unknown>).session;
    }],
    ['surface kind', (record) => {
      (record.surface as { kind: string }).kind = 'livekit';
    }],
    ['platform', (record) => {
      (record.surface as { metadata: Record<string, unknown> }).metadata.platform = 'another-platform';
    }],
    ['choice', (record) => {
      (record.surface as { metadata: { custom: Record<string, unknown> } }).metadata.custom.choice = 'withdraw';
    }],
    ['a stripped surface field', (record) => {
      delete (record.surface as { metadata: { custom: Record<string, unknown> } }).metadata.custom.sdk;
    }],
    ['a field Consent Ledger added', (record) => {
      (record.surface as { metadata: Record<string, unknown> }).metadata.added = 'by-ledger';
    }],
    ['participant', (record) => {
      (record.metadata as Record<string, unknown>).user = 'synthetic-bob';
    }],
  ];
  for (const [label, tamper] of tampering) {
    const ledger = fakeLedger({ tamper });
    const submitted = await clientFor(ledger).submitDecision(decision({ sessionId: 'session-a' }));
    assert.deepEqual(submitted.confirmation, { status: 'failed' }, label);
  }
});

test('confirms only after reading back a stored record that matches the payload', async () => {
  const ledger = fakeLedger({ notReadableFor: 2 });
  const consent = clientFor(ledger);
  const submitted = await consent.submitDecision(decision());

  assert.equal(submitted.source, 'ledger');
  assert.equal(submitted.confirmation.status, 'confirmed');
  assert.equal(ledger.written.length, 1);
  assert.equal(ledger.reads(), 3, 'two 404 reads during ingestion, then the match');
  const [payload] = ledger.written as { surface: { metadata: { custom: { submissionId: string } } } }[];
  assert.equal(payload.surface.metadata.custom.submissionId, submitted.submissionId);
  assert.deepEqual(
    await consent.checkPermission({ sessionId: 'synthetic-room', purposeId: 'recording', participantIds: ['synthetic-alice'] }),
    { permitted: true },
  );
});

test('maps rejected, uncertain, mismatched, and unmappable writes without confirming', async () => {
  const rejected = fakeLedger({ writeStatus: 400 });
  assert.deepEqual((await clientFor(rejected).submitDecision(decision())).confirmation, { status: 'failed' });

  const uncertain = fakeLedger({ writeStatus: 502 });
  assert.deepEqual((await clientFor(uncertain).submitDecision(decision())).confirmation, { status: 'unknown' });

  const tampered = fakeLedger({ tamper: (record) => { record.categories = ['marketing']; } });
  assert.deepEqual((await clientFor(tampered).submitDecision(decision())).confirmation, { status: 'failed' });

  const unmappable = fakeLedger();
  const throwing = clientFor(unmappable, 2_000, () => { throw new Error('Synthetic mapping failure'); });
  assert.deepEqual((await throwing.submitDecision(decision())).confirmation, { status: 'failed' });
  assert.equal(unmappable.written.length, 0);
});

test('returns pending with the record ID before the service deadline when the receipt is not readable yet', async () => {
  for (const options of [{ notReadableFor: Number.POSITIVE_INFINITY }, { readStatus: 401 }]) {
    const ledger = fakeLedger(options);
    const started = Date.now();
    const submitted = await clientFor(ledger, 400).submitDecision(decision());
    assert.equal(submitted.confirmation.status, 'pending', JSON.stringify(options));
    assert.ok('recordId' in submitted.confirmation && submitted.confirmation.recordId);
    assert.ok(Date.now() - started < 400, 'the adapter must return before the service reports unknown');
  }
});

test('refreshes a pending receipt once Ledger has ingested it', async () => {
  const ledger = fakeLedger({ notReadableFor: 3 });
  // The first read-back delay is longer than the deadline allows, so submission stays pending.
  const consent = createConsentClient({
    confirmationTimeoutMs: 150,
    ledger: createLedgerConsentAdapter({ client: ledger.client, mapping, readBackIntervalMs: 200 }),
  });
  const scope = { sessionId: 'synthetic-room', participantId: 'synthetic-alice', purposeId: 'recording' };
  const submitted = await consent.submitDecision(decision());
  assert.equal(submitted.confirmation.status, 'pending');
  assert.equal(ledger.reads(), 0);

  let refreshed = await consent.refreshConfirmation(scope);
  for (let attempt = 0; attempt < 5 && refreshed?.confirmation.status === 'pending'; attempt += 1) {
    refreshed = await consent.refreshConfirmation(scope);
  }
  assert.equal(refreshed?.confirmation.status, 'confirmed');
  assert.equal(ledger.reads(), 4, 'each refresh reads once until the record is ingested');
  assert.equal(ledger.written.length, 1, 'refresh never writes again');
});

test('rejects invalid adapter options', () => {
  const { client } = fakeLedger();
  for (const options of [
    {},
    { client },
    { client, mapping, readBackIntervalMs: 0 },
    { client: { ...client, ledgerId: undefined }, mapping },
  ]) {
    assert.throws(() => createLedgerConsentAdapter(options as never), TypeError);
  }
});

// End to end against the local stand-in for Ledger API v1 (tests/support/fake-ledger-server.ts).
async function withV1Ledger(
  configuredLedgerId: string,
  run: (consent: ReturnType<typeof createConsentClient>, server: Awaited<ReturnType<typeof startFakeLedgerServer>>) => Promise<void>,
  map: LedgerConsentMapping = mapping,
) {
  const server = await startFakeLedgerServer({ ledgerId: ledgerId, readToken: 'synthetic-read-token', ingestionDelayMs: 5 });
  try {
    const client = createHttpLedgerClient({
      baseUrl: server.baseUrl, ledgerId: configuredLedgerId, readToken: 'synthetic-read-token', timeoutMs: 1_000,
    });
    const consent = createConsentClient({
      confirmationTimeoutMs: 2_000,
      ledger: createLedgerConsentAdapter({ client, mapping: map, readBackIntervalMs: 5 }),
    });
    await run(consent, server);
  } finally {
    await server.close();
  }
}

test('confirms receipts through Ledger API v1, including a ledger ID configured in uppercase', async () => {
  for (const configured of [ledgerId, ledgerId.toUpperCase()]) {
    await withV1Ledger(configured, async (consent, server) => {
      const submitted = await consent.submitDecision(decision());
      assert.equal(submitted.confirmation.status, 'confirmed', configured);
      assert.deepEqual(server.requests.map(({ method, path, status }) => `${method} ${path.replace(/[0-9a-f-]{36}$/i, ':recordId')} ${status}`)
        .filter((line, index, all) => all.indexOf(line) === index), [
        `POST /consent/v1/${configured}/state 202`,
        ...(server.requests.some((request) => request.status === 404)
          ? [`GET /consent/v1/${configured}/state/:recordId 404`] : []),
        `GET /consent/v1/${configured}/state/:recordId 200`,
      ]);
      const [stored] = [...server.records.values()];
      assert.equal(stored.ledgerId, ledgerId, 'Ledger stores the ledger ID in lowercase');
    });
  }
});

test('confirms a mapping that repeats a category, which Ledger stores once', async () => {
  const repeating: LedgerConsentMapping = (input) => ({ ...mapping(input), categories: ['analytics', 'necessary', 'analytics'] });
  await withV1Ledger(ledgerId, async (consent, server) => {
    assert.equal((await consent.submitDecision(decision())).confirmation.status, 'confirmed');
    const [stored] = [...server.records.values()];
    assert.deepEqual(stored.categories, ['analytics', 'necessary']);
  }, repeating);
});

test('the client never sends a surface kind Consent Ledger refuses, and stored records keep the session and platform', async () => {
  await withV1Ledger(ledgerId, async (consent, server) => {
    const client = createHttpLedgerClient({ baseUrl: server.baseUrl, ledgerId, readToken: 'synthetic-read-token', timeoutMs: 1_000 });
    const written = mapping({ ledgerId, submissionId: 's', decision: decision() });
    for (const kind of ['livekit', 'other', 'video-call', 'Meeting', '']) {
      const result = await client.writeRecord({ ...written, surface: { ...written.surface, kind } });
      assert.equal(result.status, 'rejected', kind);
    }
    assert.equal(server.requests.length, 0, 'nothing was sent');

    // Sent anyway, the kind is refused with 400 before anything is stored.
    const refused = await fetch(`${server.baseUrl}/consent/v1/${ledgerId}/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...written, surface: { ...written.surface, kind: 'livekit' } }),
    });
    assert.equal(refused.status, 400);
    await refused.text();

    const submitted = await consent.submitDecision(decision());
    assert.equal(submitted.confirmation.status, 'confirmed');
    const [stored] = [...server.records.values()];
    assert.equal(server.records.size, 1);
    assert.equal((stored.surface as { kind: string }).kind, 'meeting');
    assert.deepEqual(
      (stored.surface as { metadata: unknown }).metadata,
      mapping({ ledgerId, submissionId: submitted.submissionId, decision: submitted.decision }).surface.metadata,
      'platform and custom kept as sent',
    );
    assert.equal((stored.metadata as Record<string, unknown>).session, 'synthetic-room');
  });
});

test('surface fields outside platform and custom are refused before sending, because Consent Ledger strips them', async () => {
  await withV1Ledger(ledgerId, async (_consent, server) => {
    const client = createHttpLedgerClient({ baseUrl: server.baseUrl, ledgerId, readToken: 'synthetic-read-token', timeoutMs: 1_000 });
    const written = mapping({ ledgerId, submissionId: 's', decision: decision() });
    // The layout prepared on 30 November, with the decision fields directly in surface metadata.
    const flat = { ...written, surface: { kind: 'meeting', metadata: { platform: 'livekit', ...written.surface.metadata?.custom } } };
    assert.equal((await client.writeRecord(flat)).status, 'rejected');
    assert.equal(server.requests.length, 0, 'nothing was sent');

    // Sent anyway, Consent Ledger stores the record without them, so its receipt could never match.
    const response = await fetch(`${server.baseUrl}/consent/v1/${ledgerId}/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(flat),
    });
    assert.equal(response.status, 202);
    const { metadata: { id } } = await response.json() as { metadata: { id: string } };
    await delay(30);
    assert.deepEqual((server.records.get(id)?.surface as { metadata: unknown }).metadata, { platform: 'livekit' });
  });
});

test('a receipt that can no longer be read never permits recording, and nothing is written again', async () => {
  // Records written before a Consent Ledger change, such as a change to how it encrypts records, may
  // become unreadable. Whatever a read then returns, the decision stays unconfirmed or fails.
  const server = await startFakeLedgerServer({ ledgerId, readToken: 'synthetic-read-token', ingestionDelayMs: 60_000 });
  let readStatus: number | undefined;
  try {
    const client = createHttpLedgerClient({
      baseUrl: server.baseUrl, ledgerId, readToken: 'synthetic-read-token', timeoutMs: 1_000,
      fetchImpl: async (url, init) =>
        readStatus !== undefined && init?.method === 'GET' ? new Response(null, { status: readStatus }) : fetch(url, init),
    });
    const consent = createConsentClient({
      confirmationTimeoutMs: 200,
      ledger: createLedgerConsentAdapter({ client, mapping, readBackIntervalMs: 5 }),
    });
    type Stored = Record<string, unknown>;
    const cases: [string, (stored: Stored) => Stored | undefined, number | undefined, 'confirmed' | 'pending' | 'failed'][] = [
      ['readable and unchanged (control)', (stored) => stored, undefined, 'confirmed'],
      ['not found', () => undefined, undefined, 'pending'],
      ['a server error', (stored) => stored, 500, 'pending'],
      ['an unreadable body', ({ ledgerId: id, recordId, recordedAt }) => ({ ledgerId: id, recordId, recordedAt, sealed: 'c2VhbGVk' }), undefined, 'pending'],
      ['its decision fields gone', (stored) => ({ ...stored, surface: { kind: 'meeting' }, metadata: {} }), undefined, 'failed'],
      ['written in the earlier mapping', (stored) => {
        // The 27 November layout: a livekit surface with every field, the session too, in surface metadata.
        const surface = stored.surface as { metadata: { custom: Record<string, unknown> } };
        const { session, ...metadata } = stored.metadata as Record<string, unknown>;
        return { ...stored, surface: { kind: 'livekit', metadata: { ...surface.metadata.custom, sessionId: session } }, metadata };
      }, undefined, 'failed'],
      ['stored without its custom surface fields', (stored) => {
        const surface = stored.surface as { kind: string; metadata: Record<string, unknown> };
        return { ...stored, surface: { kind: surface.kind, metadata: { platform: surface.metadata.platform } } };
      }, undefined, 'failed'],
    ];
    for (const [index, [label, change, status, expected]] of cases.entries()) {
      const sessionId = `synthetic-room-${index}`;
      const submitted = await consent.submitDecision(decision({ sessionId }));
      assert.equal(submitted.confirmation.status, 'pending', label);
      const recordId = submitted.confirmation.status === 'pending' ? submitted.confirmation.recordId! : '';
      const { metadata, ...spec } = mapping({ ledgerId, submissionId: submitted.submissionId, decision: submitted.decision });
      const later = change({ ...spec, recordId, recordedAt: '2026-11-30T12:00:00.000000000Z', metadata });
      if (later) server.records.set(recordId, later);

      readStatus = status;
      const refreshed = await consent.refreshConfirmation({ sessionId, participantId: 'synthetic-alice', purposeId: 'recording' });
      readStatus = undefined;
      assert.equal(refreshed?.confirmation.status, expected, label);
      assert.deepEqual(
        await consent.checkPermission({ sessionId, purposeId: 'recording', participantIds: ['synthetic-alice'] }),
        expected === 'confirmed'
          ? { permitted: true }
          : { permitted: false, blocked: [{ participantId: 'synthetic-alice', reason: 'unconfirmed' }] },
        label,
      );
    }
    assert.equal(server.requests.filter((request) => request.method === 'POST').length, cases.length, 'one write per decision');
  } finally {
    await server.close();
  }
});

test('keeps decline and withdraw distinct in Ledger and enforces a withdrawal before Ledger confirms it', async () => {
  for (const ledgerAfterAccept of ['not readable yet', 'uncertain'] as const) {
    const server = await startFakeLedgerServer({ ledgerId, readToken: 'synthetic-read-token', ingestionDelayMs: 5 });
    try {
      let degraded = false;
      const client = createHttpLedgerClient({
        baseUrl: server.baseUrl, ledgerId, readToken: 'synthetic-read-token', timeoutMs: 1_000,
        // After the acceptance, Ledger either accepts writes without making them readable, or fails with 503.
        fetchImpl: async (url, init) => {
          if (degraded && ledgerAfterAccept === 'uncertain' && init?.method === 'POST') return new Response(null, { status: 503 });
          if (degraded && ledgerAfterAccept === 'not readable yet' && init?.method !== 'POST') return new Response(null, { status: 404 });
          return fetch(url, init);
        },
      });
      const consent = createConsentClient({
        confirmationTimeoutMs: 300,
        ledger: createLedgerConsentAdapter({ client, mapping, readBackIntervalMs: 5 }),
      });
      const scope = { sessionId: 'synthetic-room', purposeId: 'recording', participantIds: ['synthetic-alice'] };
      assert.equal((await consent.submitDecision(decision())).confirmation.status, 'confirmed');
      assert.deepEqual(await consent.checkPermission(scope), { permitted: true });

      degraded = true;
      const withdrawal = await consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
      assert.equal(withdrawal.decision.choice, 'withdraw');
      assert.equal(withdrawal.confirmation.status, ledgerAfterAccept === 'uncertain' ? 'unknown' : 'pending', ledgerAfterAccept);
      assert.deepEqual(await consent.checkPermission(scope), {
        permitted: false, blocked: [{ participantId: 'synthetic-alice', reason: 'withdrawn' }],
      }, `withdrawal enforced while Ledger is ${ledgerAfterAccept}`);

      // A withdrawal is a new record for the same metadata.user with empty categories; the
      // original choice keeps it distinct from a decline.
      await delay(20);
      const stored = [...server.records.values()].map((record) => ({
        action: record.action,
        categories: record.categories,
        choice: (record.surface as { metadata: { custom: Record<string, unknown> } }).metadata.custom.choice,
        revision: (record.surface as { metadata: { custom: Record<string, unknown> } }).metadata.custom.revision,
        user: (record.metadata as Record<string, unknown>).user,
      }));
      assert.deepEqual(stored, [
        { action: 'accept', categories: ['analytics'], choice: 'accept', revision: 1, user: 'synthetic-alice' },
        ...(ledgerAfterAccept === 'uncertain'
          ? []
          : [{ action: 'decline', categories: [], choice: 'withdraw', revision: 2, user: 'synthetic-alice' }]),
      ]);
      assert.equal(server.requests.filter((request) => request.method === 'POST').length,
        ledgerAfterAccept === 'uncertain' ? 1 : 2, 'an uncertain withdrawal write is not repeated');
    } finally {
      await server.close();
    }
  }
});

test('every new record names this integration, and its fields read back through one function', () => {
  assert.equal(INTEGRATION_ID, 'consent-ledger-livekit');
  for (const choice of ['accept', 'decline', 'withdraw'] as const) {
    const written = mapping({ ledgerId, submissionId: 'submission-7', decision: decision({ choice, revision: 3 }) });
    assert.equal(written.surface.metadata?.custom?.sdk, 'consent-ledger-livekit');
    const record = resource({
      ...written, recordId: '22222222-2222-4222-8222-222222222222', recordedAt: '2026-11-27T12:00:00Z',
      metadata: { ...written.metadata, country: 'CA', region: 'ON' },
    }) as LedgerRecord;
    assert.deepEqual(readReceiptFields(record), {
      integrationId: 'consent-ledger-livekit',
      submissionId: 'submission-7',
      sessionId: 'synthetic-room',
      participantId: 'synthetic-alice',
      purposeId: 'recording',
      choice,
      revision: 3,
      noticeVersion: 'notice-1',
    }, `the ${choice} receipt carries its purpose and original choice`);
  }
});

test('reads no decision fields from a record with missing or malformed ones', () => {
  const written = mapping({ ledgerId, submissionId: 's', decision: decision() });
  const base = resource({ ...written, recordId: '22222222-2222-4222-8222-222222222222', recordedAt: '2026-11-27T12:00:00Z' });
  const custom = written.surface.metadata?.custom;
  const surfaceWith = (change: Record<string, unknown>) => ({
    ...base, spec: { ...base.spec, surface: { kind: 'meeting', metadata: { ...written.surface.metadata, custom: { ...custom, ...change } } } },
  });
  // The 27 November mapping kept every field, the session too, in surface metadata, under a livekit surface.
  const earlierMapping = {
    ...base,
    metadata: { ...base.metadata, session: undefined },
    spec: {
      ...base.spec,
      surface: { kind: 'livekit', metadata: { ...custom, sessionId: written.metadata?.session } },
    },
  };
  // The layout prepared on 30 November kept the decision fields directly in surface metadata.
  const flatLayout = { ...base, spec: { ...base.spec, surface: { kind: 'meeting', metadata: { platform: 'livekit', ...custom } } } };
  const broken: [string, unknown][] = [
    ['no surface metadata', { ...base, spec: { ...base.spec, surface: { kind: 'meeting' } } }],
    ['no custom surface fields (stripped)', { ...base, spec: { ...base.spec, surface: { kind: 'meeting', metadata: { platform: 'livekit' } } } }],
    ['custom surface fields that are not an object', { ...base, spec: { ...base.spec, surface: { kind: 'meeting', metadata: { platform: 'livekit', custom: [custom] } } } }],
    ['no session', { ...base, metadata: { ...base.metadata, session: undefined } }],
    ['a blank session', { ...base, metadata: { ...base.metadata, session: '' } }],
    ['a session only in surface metadata (the 27 November mapping)', earlierMapping],
    ['decision fields directly in surface metadata (the 30 November layout)', flatLayout],
    ['a blank purpose', surfaceWith({ purposeId: '' })],
    ['an unknown choice', surfaceWith({ choice: 'maybe' })],
    ['a revision of zero', surfaceWith({ revision: 0 })],
    ['a revision as text', surfaceWith({ revision: '1' })],
    ['no integration', surfaceWith({ sdk: undefined })],
    ['no participant', { ...base, metadata: { ...base.metadata, user: undefined } }],
    ['no notice version', { ...base, metadata: { ...base.metadata, settings: undefined } }],
    ['banner settings instead of a notice version', { ...base, metadata: { ...base.metadata, settings: { mode: 'opt-in' } } }],
  ];
  for (const [label, record] of broken) {
    assert.equal(readReceiptFields(JSON.parse(JSON.stringify(record)) as LedgerRecord), undefined, label);
  }
});

test('a late acceptance receipt never replaces a newer withdrawal (Ledger API v1 over HTTP)', async () => {
  // The first write (the acceptance) becomes readable only after the withdrawal is current.
  const server = await startFakeLedgerServer({
    ledgerId, readToken: 'synthetic-read-token', ingestionDelayMs: 5, firstIngestionDelayMs: 250,
  });
  try {
    const client = createHttpLedgerClient({
      baseUrl: server.baseUrl, ledgerId, readToken: 'synthetic-read-token', timeoutMs: 1_000,
    });
    const consent = createConsentClient({
      confirmationTimeoutMs: 2_000,
      ledger: createLedgerConsentAdapter({ client, mapping, readBackIntervalMs: 5 }),
    });
    const scope = { sessionId: 'synthetic-room', participantId: 'synthetic-alice', purposeId: 'recording' };
    const acceptance = consent.submitDecision(decision());
    await delay(50);
    const withdrawal = await consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
    assert.equal(withdrawal.confirmation.status, 'confirmed');

    const late = await acceptance;
    assert.equal(late.confirmation.status, 'confirmed', 'the acceptance receipt itself is confirmed');
    const current = await consent.getCurrentDecision(scope);
    assert.equal(current?.decision.choice, 'withdraw', 'but the withdrawal stays current');
    assert.equal(current?.decision.revision, 2);
    assert.deepEqual(await consent.checkPermission({
      sessionId: scope.sessionId, purposeId: scope.purposeId, participantIds: [scope.participantId],
    }), {
      permitted: false, blocked: [{ participantId: 'synthetic-alice', reason: 'withdrawn' }],
    });
    assert.equal(server.requests.filter((request) => request.method === 'POST').length, 2, 'one write per decision');
  } finally {
    await server.close();
  }
});
