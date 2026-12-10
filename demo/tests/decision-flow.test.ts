import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  availableChoices,
  type Choice,
  type ConfirmationState,
  type DecisionRequest,
  type DecisionResult,
  type HistoryEntry,
  type MeetingSnapshot,
  type RequestOutcome,
} from '../shared/contracts.js';
import {
  ApiError,
  CALL_DEADLINE_MS,
  DECISION_DEADLINE_MS,
  REPLAY_DELAYS_MS,
  UnreachableError,
  createDecisionFlow,
  errorFrom,
  outcomeMessage,
  outcomeUnknown,
  pendingText,
  reconcileDecision,
  withDeadline,
  type DecisionFlowState,
} from '../shared/decision-flow.js';

// The Consent Ledger LiveKit Meeting Application's browser logic for sending a choice and finding out what became of it, run
// without a browser: the server's answers are stand-ins, and time is mocked.
const sessionId = 'consent-ledger-meeting-0b5a3c1e-7f0d-4c2b-9a51-3e8f6d2c4b1a';
const participantId = 'synthetic-alice';

type Shown = Pick<HistoryEntry, 'requestId' | 'choice' | 'revision' | 'outcome'> & Partial<HistoryEntry>;

// What GET /api/demo/sessions/:id returns to Alice: her current decision and her own requests.
function snapshot(shown: {
  decision?: { choice: Choice; revision: number };
  confirmation?: ConfirmationState;
  allowed?: boolean;
  history?: Shown[];
} = {}): MeetingSnapshot {
  const { decision } = shown;
  const blocked = { accept: 'unconfirmed', decline: 'declined', withdraw: 'withdrawn' } as const;
  return {
    meeting: {
      sessionId,
      label: 'Meeting A',
      status: 'open',
      createdAt: '2026-11-05T10:00:00.000Z',
      closedAt: null,
      purposeId: 'meeting-recording',
      mediaEnabled: false,
      recordingEnabled: false,
      recordingOn: false,
    },
    notice: { version: 'demo-notice-1', text: 'Synthetic notice for tests.' },
    viewer: { role: 'participant', participantId },
    participants: [{
      participantId,
      displayName: 'Alice',
      decision: decision ? { ...decision, submissionId: `synthetic-submission-${decision.revision}`, savedAt: '2026-11-05T10:00:01.000Z' } : null,
      confirmation: decision
        ? { state: shown.confirmation ?? 'pending', recordId: shown.confirmation === 'confirmed' ? 'synthetic-record' : null }
        : null,
      permission: shown.allowed ? { allowed: true, because: null } : { allowed: false, because: decision ? blocked[decision.choice] : 'missing' },
      recording: { state: 'disabled' },
    }],
    history: (shown.history ?? []).map((entry) => ({
      participantId,
      purposeId: 'meeting-recording',
      noticeVersion: 'demo-notice-1',
      reason: null,
      receivedAt: '2026-11-05T10:00:01.000Z',
      savedAt: null,
      submissionId: null,
      ledgerRecordId: null,
      confirmation: 'pending',
      ...entry,
    })),
    generatedAt: '2026-11-05T10:00:03.000Z',
  };
}

const savedAs = (request: DecisionRequest, revision: number): DecisionResult =>
  ({ requestId: request.requestId, outcome: 'saved', choice: request.choice, revision, submissionId: randomUUID() });

// The server's error answer, as the page reads it.
const answered = (status: number, code: string, message: string) => errorFrom(status, { error: { code, message } });

// An answer that never arrives. Like fetch, the call ends only when its signal aborts.
function noAnswer(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

// A decision flow whose calls to the server are recorded and answered by `answer`.
function flowWith(answer: (request: DecisionRequest, signal: AbortSignal, attempt: number) => Promise<DecisionResult>) {
  const calls: Array<{ request: DecisionRequest; signal: AbortSignal }> = [];
  const states: DecisionFlowState[] = [];
  const flow = createDecisionFlow({
    send(request, signal) {
      calls.push({ request: { ...request }, signal });
      return answer(request, signal, calls.length);
    },
    onChange: (state) => { states.push(state); },
  });
  return { flow, calls, states };
}

async function advance(t: TestContext, ms: number): Promise<void> {
  t.mock.timers.tick(ms);
  await nextTurn();
}

test('a lost answer to Accept no longer keeps Withdraw disabled once a status read shows the acceptance saved', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // The server saves and confirms the acceptance, but its answer never reaches the page; like
  // api.decide, the call would give up only at its deadline.
  const { flow, calls } = flowWith((request, signal) => (request.choice === 'accept'
    ? withDeadline(DECISION_DEADLINE_MS, signal, noAnswer)
    : Promise.resolve(savedAs(request, 2))));
  const acceptance: DecisionRequest = { choice: 'accept', expectedRevision: 0, requestId: randomUUID() };
  assert.equal(flow.submit(acceptance), true);
  assert.deepEqual(flow.state.pending, { request: acceptance, phase: 'sending' });
  assert.equal(pendingText(flow.state.pending!), 'Sending Accept to the server...');

  // Three seconds later, status polling shows Accepted / Confirmed / Allowed, and Withdraw appears.
  await advance(t, 3_000);
  const shown = snapshot({
    decision: { choice: 'accept', revision: 1 },
    confirmation: 'confirmed',
    allowed: true,
    history: [{ requestId: acceptance.requestId, choice: 'accept', revision: 1, outcome: 'saved', confirmation: 'confirmed' }],
  });
  assert.deepEqual(availableChoices(shown.participants[0].decision!.choice), ['withdraw']);
  flow.reconcile(shown);
  assert.equal(flow.state.pending, null, 'the page is no longer busy, long before the call\'s deadline');
  assert.deepEqual(flow.state.outcome, { kind: 'saved', request: acceptance, revision: 1 });
  assert.deepEqual(outcomeMessage(flow.state.outcome!),
    { kind: 'info', text: 'Accept is saved on the server. Consent Ledger confirmation is shown under Status.' });
  assert.equal(calls[0].signal.aborted, true, 'the outstanding call is abandoned, so a late answer changes nothing');

  // Withdraw is sent at once: a new request ID, from the revision the page now shows.
  const withdrawal: DecisionRequest = { choice: 'withdraw', expectedRevision: 1, requestId: randomUUID() };
  assert.equal(flow.submit(withdrawal), true);
  await nextTurn();
  assert.deepEqual(flow.state, { pending: null, outcome: { kind: 'saved', request: withdrawal, revision: 2 } });

  // The acceptance is never sent again, under its own request ID or a new one.
  await advance(t, 60_000);
  assert.deepEqual(calls.map((call) => call.request), [acceptance, withdrawal]);
});

test('a status read settles a request by its own history entry, or as superseded once the saved revision reaches the one it would have taken', async () => {
  // Alice declined (revision 1) and now accepts, which would be revision 2.
  const acceptance: DecisionRequest = { choice: 'accept', expectedRevision: 1, requestId: randomUUID() };
  const declined = { requestId: randomUUID(), choice: 'decline', revision: 1, outcome: 'saved' } as const;
  const mine = (outcome: RequestOutcome, reason: string | null = null): Shown =>
    ({ requestId: acceptance.requestId, choice: 'accept', revision: 2, outcome, reason });
  const settle = (shown: Parameters<typeof snapshot>[0]) => reconcileDecision(acceptance, snapshot(shown));

  // While the request may still change something, the page keeps waiting.
  for (const history of [[declined], [declined, mine('saving')], [declined, mine('unknown', 'interrupted')]]) {
    assert.equal(settle({ decision: { choice: 'decline', revision: 1 }, history }), undefined);
  }

  // Its own history entry, once final, decides.
  const saved = settle({ decision: { choice: 'accept', revision: 2 }, history: [declined, mine('saved')] });
  assert.deepEqual(saved, { kind: 'saved', request: acceptance, revision: 2 });
  // Another page's acceptance took revision 2 first, so this one was refused.
  const refused = settle({ decision: { choice: 'accept', revision: 2 }, history: [declined, mine('not-saved', 'stale')] });
  assert.deepEqual(refused, { kind: 'not-saved', request: acceptance, reason: 'stale' });
  assert.deepEqual(outcomeMessage(refused!), {
    kind: 'error',
    text: 'Accept was not saved. A newer choice was saved first. Check your saved choice, then choose again if needed.',
  });

  // The server already holds revision 2 or newer: whatever this request's entry says, it can no
  // longer change anything, because a late arrival is refused as stale.
  for (const history of [[declined], [declined, mine('saving')]]) {
    const same = settle({ decision: { choice: 'accept', revision: 2 }, history });
    assert.deepEqual(same, { kind: 'superseded', request: acceptance, current: { choice: 'accept', revision: 2 } });
    assert.deepEqual(outcomeMessage(same!),
      { kind: 'info', text: 'Accept is your saved choice on the server. Consent Ledger confirmation is shown under Status.' });
  }
  const replaced = settle({ decision: { choice: 'withdraw', revision: 3 }, history: [declined, mine('unknown', 'interrupted')] });
  assert.deepEqual(replaced, { kind: 'superseded', request: acceptance, current: { choice: 'withdraw', revision: 3 } });
  assert.deepEqual(outcomeMessage(replaced!), {
    kind: 'warning',
    text: 'Withdraw is now your saved choice, so this Accept request can no longer change it. Choose again if needed.',
  });

  // In the page: a status read with a newer revision and no entry for the request settles it at once.
  const { flow, calls } = flowWith((_request, signal) => noAnswer(signal));
  flow.submit(acceptance);
  flow.reconcile(snapshot({ decision: { choice: 'decline', revision: 1 }, history: [declined] }));
  assert.equal(flow.state.pending?.phase, 'sending', 'the revision the page showed: still waiting');
  flow.reconcile(snapshot({ decision: { choice: 'withdraw', revision: 3 }, history: [declined] }));
  assert.deepEqual(flow.state, { pending: null, outcome: { kind: 'superseded', request: acceptance, current: { choice: 'withdraw', revision: 3 } } });
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(flow.submit({ choice: 'accept', expectedRevision: 3, requestId: randomUUID() }), true);
  flow.stop();
});

test('an unknown outcome is asked about again with the same request ID and body after 2, 4, and 8 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { flow, calls, states } = flowWith((request, signal, attempt) => {
    // The first answer never arrives, so the call gives up at its deadline.
    if (attempt === 1) return withDeadline(DECISION_DEADLINE_MS, signal, noAnswer);
    if (attempt === 2) return Promise.reject(new UnreachableError());
    if (attempt === 3) {
      return Promise.reject(answered(503, 'outcome-unknown',
        'The server could not confirm whether your choice was saved. Reload to see your saved choice before choosing again.'));
    }
    return Promise.resolve(savedAs(request, 1));
  });
  const acceptance: DecisionRequest = { choice: 'accept', expectedRevision: 0, requestId: randomUUID() };
  flow.submit(acceptance);
  await nextTurn();
  assert.equal(flow.submit({ choice: 'decline', expectedRevision: 0, requestId: randomUUID() }), false, 'one choice at a time');

  await advance(t, DECISION_DEADLINE_MS - 1);
  assert.equal(flow.state.pending?.phase, 'sending');
  await advance(t, 1);
  assert.equal(flow.state.pending?.phase, 'checking', 'at the deadline the outcome is unknown, not failed');
  assert.equal(pendingText(flow.state.pending!), 'Checking whether Accept was saved...');

  assert.deepEqual(REPLAY_DELAYS_MS, [2_000, 4_000, 8_000]);
  for (const [index, wait] of REPLAY_DELAYS_MS.entries()) {
    await advance(t, wait - 1);
    assert.equal(calls.length, index + 1, `nothing is sent again before ${wait} ms`);
    await advance(t, 1);
    assert.equal(calls.length, index + 2, `asked again after ${wait} ms`);
  }
  assert.deepEqual(calls.map((call) => call.request), [acceptance, acceptance, acceptance, acceptance]);
  assert.deepEqual(flow.state, { pending: null, outcome: { kind: 'saved', request: acceptance, revision: 1 } });
  assert.deepEqual(states.map((state) => state.pending?.phase ?? state.outcome?.kind), ['sending', 'checking', 'saved']);
});

test('only the server saying nothing was saved is final: no answer, a timeout, or a server failure is asked about again', async (t) => {
  const unknown = [
    new UnreachableError(),
    new UnreachableError(true),
    // The development proxy answers for a stopped backend without an error body of ours.
    errorFrom(502, undefined),
    errorFrom(503, undefined),
    errorFrom(504, undefined),
    answered(503, 'outcome-unknown', 'The server could not confirm whether your choice was saved. Reload to see your saved choice before choosing again.'),
    answered(503, 'database-unavailable', 'The database could not be reached. Reload to see the saved state.'),
    answered(503, 'shutting-down', 'The server is restarting. Try again in a moment.'),
    answered(500, 'internal', 'Something went wrong. Reload to see the saved state.'),
  ];
  const definite = [
    answered(503, 'not-saved', 'Nothing was saved. Try again in a moment.'),
    answered(400, 'invalid-request', 'Send a choice, the revision shown, and a request ID.'),
    answered(401, 'signed-out', 'Your session has ended. Enter an invitation code to continue.'),
    answered(403, 'csrf', 'Request refused. Reload the page and try again.'),
    answered(404, 'meeting-not-found', 'This meeting does not exist, or you were not invited to it.'),
    answered(409, 'stale', 'Your page was out of date, so nothing was saved. Check your saved choice, then choose again if needed.'),
    answered(409, 'meeting-not-open', 'This meeting has ended, so it no longer accepts choices.'),
    answered(429, 'rate-limited', 'Too many requests. Wait a minute and try again.'),
  ];
  const label = (error: Error) => (error instanceof ApiError ? `${error.status} ${error.code}` : error.message);
  for (const error of unknown) assert.equal(outcomeUnknown(error), true, label(error));
  for (const error of definite) assert.equal(outcomeUnknown(error), false, label(error));

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const acceptance: DecisionRequest = { choice: 'accept', expectedRevision: 0, requestId: randomUUID() };
  for (const error of unknown) {
    const { flow, calls } = flowWith((request, _signal, attempt) => (attempt === 1 ? Promise.reject(error) : Promise.resolve(savedAs(request, 1))));
    flow.submit(acceptance);
    await nextTurn();
    await advance(t, REPLAY_DELAYS_MS[0]);
    assert.deepEqual(calls.map((call) => call.request), [acceptance, acceptance], `${label(error)} is asked about again`);
    assert.equal(flow.state.outcome?.kind, 'saved');
  }
  for (const error of definite) {
    const { flow, calls } = flowWith(() => Promise.reject(error));
    flow.submit(acceptance);
    await nextTurn();
    await advance(t, 10 * 60_000);
    assert.equal(calls.length, 1, `${label(error)} is never sent again`);
    assert.deepEqual(flow.state, { pending: null, outcome: { kind: 'refused', request: acceptance, error } });
    assert.deepEqual(outcomeMessage(flow.state.outcome!), { kind: 'error', text: error.message }, 'the server\'s own message');
  }
});

test('after the last replay the page stops asking, says the outcome is not known yet, and lets the person choose again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { flow, calls } = flowWith(() => Promise.reject(new UnreachableError()));
  const acceptance: DecisionRequest = { choice: 'accept', expectedRevision: 0, requestId: randomUUID() };
  flow.submit(acceptance);
  await nextTurn();
  for (const wait of REPLAY_DELAYS_MS) await advance(t, wait);
  assert.equal(calls.length, 1 + REPLAY_DELAYS_MS.length, 'the first attempt and three replays');
  assert.deepEqual(flow.state, { pending: null, outcome: { kind: 'unknown', request: acceptance } });
  assert.deepEqual(outcomeMessage(flow.state.outcome!), {
    kind: 'warning',
    text: 'It is not known yet whether Accept was saved. The Status panel shows your saved choice; check it before choosing again.',
  });
  await advance(t, 10 * 60_000);
  assert.equal(calls.length, 4, 'nothing more is sent');

  // A later status read still settles it.
  flow.reconcile(snapshot({
    decision: { choice: 'accept', revision: 1 },
    history: [{ requestId: acceptance.requestId, choice: 'accept', revision: 1, outcome: 'saved' }],
  }));
  assert.deepEqual(flow.state, { pending: null, outcome: { kind: 'saved', request: acceptance, revision: 1 } });

  // The buttons work again. A new click is a new request; the server refuses it if the page was out of date.
  const withdrawal: DecisionRequest = { choice: 'withdraw', expectedRevision: 1, requestId: randomUUID() };
  assert.equal(flow.submit(withdrawal), true);
  assert.deepEqual(calls.at(-1)?.request, withdrawal);
  flow.stop();
});

test('settling or stopping a request ends its outstanding call and its replays without unhandled rejections', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => { process.off('unhandledRejection', onUnhandled); });
  const acceptance: DecisionRequest = { choice: 'accept', expectedRevision: 0, requestId: randomUUID() };
  const savedShown = snapshot({
    decision: { choice: 'accept', revision: 1 },
    history: [{ requestId: acceptance.requestId, choice: 'accept', revision: 1, outcome: 'saved' }],
  });

  // Settled while waiting to ask again: no replay follows.
  const waiting = flowWith(() => Promise.reject(new UnreachableError()));
  waiting.flow.submit(acceptance);
  await nextTurn();
  assert.equal(waiting.flow.state.pending?.phase, 'checking');
  waiting.flow.reconcile(savedShown);
  await advance(t, 10 * 60_000);
  assert.equal(waiting.calls.length, 1);
  assert.equal(waiting.flow.state.outcome?.kind, 'saved');

  // Settled while a replay is outstanding: the replay is aborted, and its failure changes nothing.
  const replaying = flowWith((_request, signal, attempt) => (attempt === 1
    ? Promise.reject(new UnreachableError())
    : withDeadline(DECISION_DEADLINE_MS, signal, noAnswer)));
  replaying.flow.submit(acceptance);
  await nextTurn();
  await advance(t, REPLAY_DELAYS_MS[0]);
  assert.equal(replaying.calls.length, 2);
  replaying.flow.reconcile(savedShown);
  await advance(t, 10 * 60_000);
  assert.equal(replaying.calls[1].signal.aborted, true);
  assert.equal(replaying.calls.length, 2);
  assert.equal(replaying.flow.state.outcome?.kind, 'saved');

  // Stopped while the first call is outstanding, as when the page closes: the page is idle, and
  // nothing more is sent or reported for the request.
  const closing = flowWith((_request, signal) => withDeadline(DECISION_DEADLINE_MS, signal, noAnswer));
  closing.flow.submit(acceptance);
  closing.flow.stop();
  assert.deepEqual(closing.flow.state, { pending: null, outcome: null });
  await advance(t, 10 * 60_000);
  assert.equal(closing.calls[0].signal.aborted, true);
  assert.equal(closing.calls.length, 1);
  assert.deepEqual(closing.states, [{ pending: { request: acceptance, phase: 'sending' }, outcome: null }, { pending: null, outcome: null }]);

  await nextTurn();
  assert.deepEqual(unhandled, []);
});

test('a call that never settles rejects as unknown at its deadline and aborts its own work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  assert.equal(CALL_DEADLINE_MS, 10_000);
  assert.equal(DECISION_DEADLINE_MS, 15_000);
  let work: AbortSignal | undefined;
  // Like a read whose answer never arrives, even one that ignores its signal.
  const call = withDeadline(CALL_DEADLINE_MS, undefined, (signal) => {
    work = signal;
    return new Promise<never>(() => {});
  }).then(() => 'answered', (error: unknown) => error);
  const soFar = () => Promise.race([call, nextTurn().then(() => 'not settled')]);
  await advance(t, CALL_DEADLINE_MS - 1);
  assert.equal(await soFar(), 'not settled');
  await advance(t, 1);
  const failure = await soFar();
  assert.ok(failure instanceof UnreachableError && failure.timedOut, 'rejected as timed out');
  assert.equal(outcomeUnknown(failure), true);
  assert.equal(work?.aborted, true, 'the fetch behind it is aborted too');

  // The caller can stop it sooner; an answer within the deadline is returned as it is.
  const controller = new AbortController();
  const cancelled = withDeadline(CALL_DEADLINE_MS, controller.signal, noAnswer);
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.equal(await withDeadline(CALL_DEADLINE_MS, undefined, async () => 'answer'), 'answer');
});
