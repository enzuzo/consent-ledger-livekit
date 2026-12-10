import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  ConsentStoreError,
  ConsentValidationError,
  createConsentClient,
  createMemoryConsentStore,
  type Confirmation,
  type ConsentAdapterContext,
  type ConsentDecision,
  type ConsentLedgerAdapter,
  type ConsentScope,
  type ConsentStateStore,
  type ConsentSubmission,
} from '../../src/index.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function decision(overrides: Partial<ConsentDecision> = {}): ConsentDecision {
  return {
    sessionId: 'synthetic-session',
    participantId: 'synthetic-alice',
    purposeId: 'recording',
    noticeVersion: 'notice-1',
    revision: 1,
    choice: 'accept',
    ...overrides,
  };
}

function scopeOf(value: ConsentDecision): ConsentScope {
  return {
    sessionId: value.sessionId,
    participantId: value.participantId,
    purposeId: value.purposeId,
  };
}

function withoutId(submission: ConsentSubmission | undefined) {
  assert.ok(submission);
  const { submissionId, ...rest } = submission;
  assert.match(submissionId, uuidPattern);
  return rest;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

function confirming(): ConsentLedgerAdapter {
  return {
    source: 'fake-ledger',
    async submitDecision() { return { status: 'confirmed', recordId: 'synthetic-record' }; },
  };
}

test('validates decisions and enforces increasing revisions independently per scope', async () => {
  let calls = 0;
  const ledger: ConsentLedgerAdapter = {
    source: 'fake-ledger',
    async submitDecision() {
      calls += 1;
      return { status: 'confirmed', recordId: 'synthetic-record-' + calls };
    },
  };
  const client = createConsentClient({ ledger });
  const base = decision();
  const invalid: unknown[] = [
    null,
    ...['sessionId', 'participantId', 'purposeId', 'noticeVersion'].map(
      (field) => ({ ...base, [field]: '   ' }),
    ),
    { ...base, choice: 'yes' },
    // Unstorable characters: two different IDs could share one stored decision.
    { ...base, participantId: 'synthetic\u0000alice' },
    { ...base, participantId: 'synthetic-\uD800' },
    ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN].map(
      (revision) => ({ ...base, revision }),
    ),
    { ...base, revision: '1' },
    { ...base, unexpected: true },
  ];
  for (const value of invalid) {
    await assert.rejects(
      async () => client.submitDecision(value as ConsentDecision),
      ConsentValidationError,
    );
  }
  assert.equal(calls, 0);
  assert.equal(await client.getCurrentDecision(scopeOf(base)), undefined);
  await assert.rejects(
    client.getCurrentDecision({ ...scopeOf(base), participantId: ' ' }),
    ConsentValidationError,
  );
  for (const timeout of [0, 60_001, Number.NaN]) {
    assert.throws(
      () => createConsentClient({ ledger, confirmationTimeoutMs: timeout }),
      ConsentValidationError,
    );
  }
  assert.throws(
    () => createConsentClient({ ledger, store: {} as ConsentStateStore }),
    ConsentValidationError,
  );

  const independent = [
    base,
    decision({ participantId: 'synthetic-bob' }),
    decision({ purposeId: 'different-purpose' }),
    decision({ sessionId: 'different-session' }),
    decision({ sessionId: 'session:a', participantId: 'b' }),
    decision({ sessionId: 'session', participantId: 'a:b' }),
  ];
  for (const value of independent) {
    await client.submitDecision(value);
    assert.deepEqual((await client.getCurrentDecision(scopeOf(value)))?.decision, value);
  }
  await client.submitDecision(decision({ revision: 3 }));
  const acceptedCalls = calls;
  for (const value of [decision({ revision: 2 }), decision({ revision: 3, noticeVersion: 'notice-2' })]) {
    await assert.rejects(async () => client.submitDecision(value), ConsentValidationError);
  }
  assert.equal(calls, acceptedCalls, 'stale decisions must not reach the adapter');
  assert.equal((await client.getCurrentDecision(scopeOf(base)))?.decision.revision, 3);
});

test('installs pending immediately and keeps a newer withdrawal current after a late acceptance receipt', async () => {
  const acceptance = deferred<Confirmation>();
  const withdrawal = deferred<Confirmation>();
  let calls = 0;
  const client = createConsentClient({
    ledger: {
      source: 'fake-ledger',
      submitDecision(value) {
        calls += 1;
        return value.revision === 1 ? acceptance.promise : withdrawal.promise;
      },
    },
  });
  const first = decision();
  const scope = scopeOf(first);
  const accepting = client.submitDecision(first);
  assert.deepEqual(withoutId(await client.getCurrentDecision(scope)), {
    decision: first, source: 'fake-ledger', confirmation: { status: 'pending' },
  });

  const withdrawn = decision({ choice: 'withdraw', revision: 2, noticeVersion: 'notice-2' });
  const withdrawing = client.submitDecision(withdrawn);
  assert.deepEqual(withoutId(await client.getCurrentDecision(scope)), {
    decision: withdrawn, source: 'fake-ledger', confirmation: { status: 'pending' },
  });
  withdrawal.resolve({ status: 'confirmed', recordId: 'withdrawal-record' });
  const current = await withdrawing;
  assert.equal(current.decision.choice, 'withdraw');
  assert.deepEqual(current.confirmation, { status: 'confirmed', recordId: 'withdrawal-record' });

  acceptance.resolve({ status: 'confirmed', recordId: 'acceptance-record' });
  const historical = await accepting;
  assert.equal(historical.decision.choice, 'accept');
  assert.deepEqual(historical.confirmation, { status: 'confirmed', recordId: 'acceptance-record' });
  assert.notEqual(historical.submissionId, current.submissionId);
  assert.deepEqual(await client.getCurrentDecision(scope), current);
  assert.equal(calls, 2);
});

test('preserves explicit outcomes and treats adapter errors or malformed receipts as unknown without retrying', async () => {
  const outcomes: { run: () => Promise<Confirmation>; expected: Confirmation }[] = [
    {
      run: async () => ({ status: 'confirmed', recordId: 'decline-record' }),
      expected: { status: 'confirmed', recordId: 'decline-record' },
    },
    { run: async () => ({ status: 'failed' }), expected: { status: 'failed' } },
    { run: async () => ({ status: 'pending' }), expected: { status: 'pending' } },
    {
      run: async () => ({ status: 'pending', recordId: 'accepted-for-processing' }),
      expected: { status: 'pending', recordId: 'accepted-for-processing' },
    },
    { run: async () => ({ status: 'unknown' }), expected: { status: 'unknown' } },
    {
      run: async () => { throw new Error('Synthetic transport failure'); },
      expected: { status: 'unknown' },
    },
    {
      run: async () => ({ status: 'confirmed' }) as Confirmation,
      expected: { status: 'unknown' },
    },
    {
      run: async () => ({ status: 'confirmed', recordId: ' ' }),
      expected: { status: 'unknown' },
    },
    {
      run: async () => null as unknown as Confirmation,
      expected: { status: 'unknown' },
    },
  ];
  let calls = 0;
  const client = createConsentClient({
    ledger: {
      source: 'fake-ledger',
      submitDecision() { return outcomes[calls++].run(); },
    },
  });
  for (const [index, outcome] of outcomes.entries()) {
    const submitted = await client.submitDecision(decision({ choice: 'decline', revision: index + 1 }));
    assert.deepEqual(submitted.confirmation, outcome.expected);
    assert.equal(submitted.decision.choice, 'decline', 'receipt confirmation does not change the choice');
    assert.equal(submitted.source, 'fake-ledger');
    assert.equal(calls, index + 1, 'each decision must be submitted exactly once');
  }
});

test('isolates caller, adapter, returned, and read-back objects and keeps instance state separate', async () => {
  const received = deferred<{ value: Readonly<ConsentDecision>; context: ConsentAdapterContext }>();
  const receipt = deferred<Confirmation>();
  const ledger: ConsentLedgerAdapter = {
    source: 'fake-ledger',
    submitDecision(value, context) {
      received.resolve({ value, context });
      return receipt.promise;
    },
  };
  const client = createConsentClient({ ledger });
  const input = decision();
  const original = { ...input };
  const scope = scopeOf(input);
  const before = Date.now();
  const submitting = client.submitDecision(input);
  input.choice = 'withdraw';
  input.revision = 50;
  input.sessionId = 'mutated-session';

  const { value: adapterInput, context } = await received.promise;
  assert.deepEqual(adapterInput, original);
  assert.notStrictEqual(adapterInput, input);
  assert.ok(Object.isFrozen(adapterInput));
  assert.ok(Object.isFrozen(context));
  assert.equal(Reflect.set(adapterInput, 'choice', 'decline'), false);
  assert.ok(context.deadline >= before + 5_000 && context.deadline <= Date.now() + 5_000);
  assert.deepEqual((await client.getCurrentDecision(scope))?.decision, original);

  const providerReceipt: Confirmation = { status: 'confirmed', recordId: 'original-record' };
  receipt.resolve(providerReceipt);
  const returned = await submitting;
  assert.equal(returned.submissionId, context.submissionId);
  providerReceipt.recordId = 'mutated-provider-record';
  assert.deepEqual(returned.confirmation, { status: 'confirmed', recordId: 'original-record' });
  Reflect.set(returned.decision, 'choice', 'withdraw');
  Reflect.set(returned.confirmation, 'recordId', 'mutated-returned-record');
  const snapshot = (await client.getCurrentDecision(scope))!;
  assert.deepEqual(snapshot.decision, original);
  assert.deepEqual(snapshot.confirmation, { status: 'confirmed', recordId: 'original-record' });
  Reflect.set(snapshot.decision, 'revision', 99);
  Reflect.set(snapshot.confirmation, 'status', 'failed');
  const fresh = (await client.getCurrentDecision(scope))!;
  assert.notStrictEqual(fresh, snapshot);
  assert.deepEqual(fresh.decision, original);
  assert.deepEqual(fresh.confirmation, { status: 'confirmed', recordId: 'original-record' });
  assert.equal(await createConsentClient({ ledger }).getCurrentDecision(scope), undefined);
});

test('aborts confirmation deadlines and ignores late receipts, including receipts resolved by abort listeners', async () => {
  for (const resolveOnAbort of [false, true]) {
    const started = deferred<AbortSignal>();
    const late = deferred<Confirmation>();
    let calls = 0;
    const client = createConsentClient({
      confirmationTimeoutMs: 20,
      ledger: {
        source: 'fake-ledger',
        submitDecision(_value, { signal }) {
          calls += 1;
          started.resolve(signal);
          if (resolveOnAbort) {
            signal.addEventListener('abort', () => {
              late.resolve({ status: 'confirmed', recordId: 'abort-listener-record' });
            }, { once: true });
          }
          return late.promise;
        },
      },
    });
    const input = decision();
    const submitting = client.submitDecision(input);
    const signal = await started.promise;
    assert.equal(signal.aborted, false);
    const timedOut = await submitting;
    assert.equal(signal.aborted, true);
    assert.deepEqual(timedOut.confirmation, { status: 'unknown' });
    assert.equal(timedOut.source, 'fake-ledger');
    late.resolve({ status: 'confirmed', recordId: 'late-record' });
    await nextTurn();
    assert.deepEqual(timedOut.confirmation, { status: 'unknown' });
    assert.deepEqual(await client.getCurrentDecision(scopeOf(input)), timedOut);
    assert.equal(calls, 1, 'timeouts must not trigger automatic submission retries');
  }
});

test('permits capture only for confirmed acceptances and reports every blocking participant', async () => {
  const outcomes = new Map<string, Confirmation>([
    ['alice', { status: 'confirmed', recordId: 'alice-record' }],
    ['bob', { status: 'confirmed', recordId: 'bob-record' }],
    ['carol', { status: 'confirmed', recordId: 'carol-record' }],
    ['dave', { status: 'failed' }],
    ['erin', { status: 'unknown' }],
    ['frank', { status: 'pending', recordId: 'frank-record' }],
  ]);
  const client = createConsentClient({
    ledger: {
      source: 'fake-ledger',
      async submitDecision(value) { return outcomes.get(value.participantId)!; },
    },
  });
  await client.submitDecision(decision({ participantId: 'alice' }));
  await client.submitDecision(decision({ participantId: 'bob', choice: 'decline' }));
  await client.submitDecision(decision({ participantId: 'carol' }));
  await client.submitDecision(decision({ participantId: 'carol', choice: 'withdraw', revision: 2 }));
  for (const participantId of ['dave', 'erin', 'frank']) {
    await client.submitDecision(decision({ participantId }));
  }
  await client.submitDecision(decision({ participantId: 'grace', purposeId: 'other-purpose' }));

  const request = { sessionId: 'synthetic-session', purposeId: 'recording' };
  assert.deepEqual(
    await client.checkPermission({ ...request, participantIds: ['alice', 'alice'] }),
    { permitted: true },
  );
  assert.deepEqual(
    await client.checkPermission({
      ...request,
      participantIds: ['alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'grace'],
    }),
    {
      permitted: false,
      blocked: [
        { participantId: 'bob', reason: 'declined' },
        { participantId: 'carol', reason: 'withdrawn' },
        { participantId: 'dave', reason: 'unconfirmed' },
        { participantId: 'erin', reason: 'unconfirmed' },
        { participantId: 'frank', reason: 'unconfirmed' },
        { participantId: 'grace', reason: 'missing' },
      ],
    },
  );
  for (const invalid of [
    { ...request, participantIds: [] },
    { ...request, participantIds: [' '] },
    { ...request, purposeId: '' , participantIds: ['alice'] },
  ]) {
    await assert.rejects(client.checkPermission(invalid), ConsentValidationError);
  }
});

test('ends sessions without affecting others and ignores receipts for ended sessions', async () => {
  const late = deferred<Confirmation>();
  const client = createConsentClient({
    ledger: {
      source: 'fake-ledger',
      submitDecision(value) {
        return value.participantId === 'late' ? late.promise : Promise.resolve({ status: 'confirmed', recordId: 'record' });
      },
    },
  });
  const ending = decision();
  const other = decision({ sessionId: 'other-session' });
  await client.submitDecision(ending);
  await client.submitDecision(other);
  const lateSubmission = client.submitDecision(decision({ participantId: 'late' }));

  await client.endSession('synthetic-session');
  assert.equal(await client.getCurrentDecision(scopeOf(ending)), undefined);
  assert.equal((await client.getCurrentDecision(scopeOf(other)))?.decision.revision, 1);
  late.resolve({ status: 'confirmed', recordId: 'late-record' });
  await lateSubmission;
  assert.equal(await client.getCurrentDecision({ ...scopeOf(ending), participantId: 'late' }), undefined);

  await client.submitDecision(ending);
  assert.equal((await client.getCurrentDecision(scopeOf(ending)))?.decision.revision, 1);
  await assert.rejects(client.endSession(' '), ConsentValidationError);
});

test('notifies listeners when decisions become current and when receipts settle, never for historical receipts', async () => {
  const acceptance = deferred<Confirmation>();
  const client = createConsentClient({
    ledger: {
      source: 'fake-ledger',
      submitDecision(value) {
        return value.revision === 1 ? acceptance.promise : Promise.resolve({ status: 'confirmed', recordId: 'withdrawal' });
      },
    },
  });
  const seen: string[] = [];
  client.subscribe(() => { throw new Error('Synthetic listener failure'); });
  client.subscribe(async () => { throw new Error('Synthetic async listener failure'); });
  const unsubscribe = client.subscribe((submission) => {
    seen.push(`${submission.decision.choice}:${submission.confirmation.status}`);
    Reflect.set(submission.decision, 'choice', 'decline');
  });

  const accepting = client.submitDecision(decision());
  await client.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
  acceptance.resolve({ status: 'confirmed', recordId: 'acceptance' });
  await accepting;
  assert.deepEqual(seen, ['accept:pending', 'withdraw:pending', 'withdraw:confirmed']);
  assert.equal((await client.getCurrentDecision(scopeOf(decision())))?.decision.choice, 'withdraw');

  unsubscribe();
  await client.submitDecision(decision({ choice: 'withdraw', revision: 3 }));
  assert.equal(seen.length, 3);
  assert.throws(() => client.subscribe('not a function' as never), ConsentValidationError);
});

test('notifies a pending receipt only for a decision submitted through this client, never after a refresh', async () => {
  // The recording controller relies on this to tell a live acceptance, which it may start once
  // confirmed, from one that recovery found: only a live decision is ever heard while pending.
  const readBack = deferred<Confirmation>();
  const refreshes: Confirmation[] = [{ status: 'pending', recordId: 'record-1' }, { status: 'confirmed', recordId: 'record-1' }];
  const seen: string[] = [];
  const store = createMemoryConsentStore();
  const client = createConsentClient({
    store,
    ledger: {
      source: 'fake-ledger',
      submitDecision(_value, context) {
        seen.push('Ledger write');
        context.accepted?.('record-1');
        return readBack.promise;
      },
      async refreshConfirmation() { return refreshes.shift()!; },
    },
  });
  client.subscribe(({ confirmation }) => {
    seen.push(`${confirmation.status}${'recordId' in confirmation && confirmation.recordId ? `:${confirmation.recordId}` : ''}`);
  });
  const scope = scopeOf(decision());

  const submitting = client.submitDecision(decision());
  while ((await store.get(scope))?.confirmation.status !== 'pending' || !('recordId' in (await store.get(scope))!.confirmation)) {
    await nextTurn();
  }
  assert.deepEqual(seen, ['pending', 'Ledger write'],
    'installed: pending without a record ID, before Ledger is called; saving the record ID notifies no one');
  // The write's own read-back ends before Ledger can confirm the record.
  readBack.resolve({ status: 'pending', recordId: 'record-1' });
  await submitting;
  assert.deepEqual(seen, ['pending', 'Ledger write', 'pending:record-1']);

  // A refresh notifies only a definite outcome.
  await client.refreshConfirmation(scope);
  assert.deepEqual(seen, ['pending', 'Ledger write', 'pending:record-1']);
  await client.refreshConfirmation(scope);
  assert.deepEqual(seen, ['pending', 'Ledger write', 'pending:record-1', 'confirmed:record-1']);
});

test('refreshes pending receipts only to a definite outcome and never replaces a newer decision', async () => {
  const refreshes: Confirmation[] = [
    { status: 'unknown' },
    { status: 'confirmed', recordId: 'pending-record' },
  ];
  let refreshCalls = 0;
  const client = createConsentClient({
    ledger: {
      source: 'fake-ledger',
      async submitDecision() { return { status: 'pending', recordId: 'pending-record' }; },
      async refreshConfirmation(submission, context) {
        refreshCalls += 1;
        assert.ok(Object.isFrozen(submission));
        assert.equal(submission.submissionId, context.submissionId);
        assert.deepEqual(submission.confirmation, { status: 'pending', recordId: 'pending-record' });
        return refreshes.shift()!;
      },
    },
  });
  const scope = scopeOf(decision());
  assert.equal(await client.refreshConfirmation(scope), undefined);
  await client.submitDecision(decision());

  const unchanged = await client.refreshConfirmation(scope);
  assert.deepEqual(unchanged?.confirmation, { status: 'pending', recordId: 'pending-record' });
  const confirmed = await client.refreshConfirmation(scope);
  assert.deepEqual(confirmed?.confirmation, { status: 'confirmed', recordId: 'pending-record' });
  await client.refreshConfirmation(scope);
  assert.equal(refreshCalls, 2, 'settled receipts are not refreshed');

  const withoutRefresh = createConsentClient({
    ledger: { source: 'fake-ledger', async submitDecision() { return { status: 'pending' }; } },
  });
  await withoutRefresh.submitDecision(decision());
  assert.deepEqual((await withoutRefresh.refreshConfirmation(scope))?.confirmation, { status: 'pending' });

  const slow = deferred<Confirmation>();
  const racing = createConsentClient({
    ledger: {
      source: 'fake-ledger',
      async submitDecision(value) {
        return value.revision === 1 ? { status: 'pending', recordId: 'old' } : { status: 'confirmed', recordId: 'new' };
      },
      refreshConfirmation() { return slow.promise; },
    },
  });
  await racing.submitDecision(decision());
  const refreshing = racing.refreshConfirmation(scope);
  await racing.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
  slow.resolve({ status: 'confirmed', recordId: 'old' });
  const after = await refreshing;
  assert.equal(after?.decision.choice, 'withdraw');
  assert.deepEqual(after?.confirmation, { status: 'confirmed', recordId: 'new' });
});

test('uses an injected store atomically and fails safe when it misbehaves', async () => {
  const memory = createMemoryConsentStore();
  let installs = 0;
  const shared: ConsentStateStore = {
    ...memory,
    install(next) { installs += 1; return memory.install(next); },
  };
  const first = createConsentClient({ ledger: confirming(), store: shared });
  const second = createConsentClient({ ledger: confirming(), store: shared });
  await first.submitDecision(decision());
  assert.equal((await second.getCurrentDecision(scopeOf(decision())))?.decision.revision, 1);
  await assert.rejects(second.submitDecision(decision()), ConsentValidationError);
  assert.equal(installs, 2);

  const failing = createConsentClient({
    ledger: confirming(),
    store: {
      ...memory,
      async install() { throw new Error('Synthetic store outage'); },
      async get() { throw new Error('Synthetic store outage'); },
      async deleteSession() { throw new Error('Synthetic store outage'); },
    },
  });
  await assert.rejects(failing.submitDecision(decision({ revision: 5 })), ConsentStoreError);
  await assert.rejects(failing.getCurrentDecision(scopeOf(decision())), ConsentStoreError);
  await assert.rejects(failing.endSession('synthetic-session'), ConsentStoreError);
  assert.deepEqual(
    await failing.checkPermission({ sessionId: 'synthetic-session', purposeId: 'recording', participantIds: ['synthetic-alice'] }),
    { permitted: false, blocked: [{ participantId: 'synthetic-alice', reason: 'unavailable' }] },
  );

  const corrupt = createConsentClient({
    ledger: confirming(),
    store: {
      ...memory,
      async get() {
        return { submissionId: 'x', decision: decision({ participantId: 'someone-else' }), source: 'ledger', confirmation: { status: 'confirmed', recordId: 'r' } };
      },
    },
  });
  await assert.rejects(corrupt.getCurrentDecision(scopeOf(decision())), ConsentStoreError);
});

test('never lets a decision confirmed through another Ledger source permit capture or be refreshed', async () => {
  const store = createMemoryConsentStore();
  let refreshes = 0;
  const demo = createConsentClient({ ledger: confirming(), store });
  const real = createConsentClient({
    ledger: {
      source: 'ledger',
      async submitDecision() { return { status: 'pending', recordId: 'real-record' }; },
      async refreshConfirmation() { refreshes += 1; return { status: 'confirmed', recordId: 'real-record' }; },
    },
    store,
  });
  const request = { sessionId: 'synthetic-session', purposeId: 'recording', participantIds: ['synthetic-alice'] };
  await demo.submitDecision(decision());
  assert.deepEqual(await demo.checkPermission(request), { permitted: true });
  assert.deepEqual(await real.checkPermission(request),
    { permitted: false, blocked: [{ participantId: 'synthetic-alice', reason: 'unconfirmed' }] });

  await real.submitDecision(decision({ revision: 2 }));
  assert.equal((await demo.refreshConfirmation(scopeOf(decision())))?.confirmation.status, 'pending');
  assert.equal(refreshes, 0, 'the demo adapter does not check the real submission');
  assert.equal((await real.refreshConfirmation(scopeOf(decision())))?.confirmation.status, 'confirmed');
  assert.deepEqual(await real.checkPermission(request), { permitted: true });
});
