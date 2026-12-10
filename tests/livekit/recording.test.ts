import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  EgressClient,
  EgressInfo,
  EgressStatus,
  EncodedFileOutput,
  ImageOutput,
  ParticipantEgressRequest,
  RoomCompositeEgressRequest,
  SegmentedFileOutput,
  StreamOutput,
  type EncodedOutputs,
  type WebhookEvent,
} from 'livekit-server-sdk';
import {
  createConsentClient,
  createMemoryConsentStore,
  type Confirmation,
  type ConsentDecision,
  type ConsentLedgerAdapter,
  type ConsentStateStore,
  type ConsentClient,
} from '../../src/index.js';
import {
  createMemoryRecordingJobStore,
  createRecordingController,
  recordingFile,
  type ParticipantEgressClient,
  type RecordingControllerOptions,
  type RecordingJob,
  type RecordingJobStore,
  type RecordingSyncResult,
  type RecordingWebhookEvent,
} from '../../src/livekit/index.js';
import { createControllerStartStore } from '../../src/livekit/jobs.js';

// LiveKit's real EgressClient and webhook events satisfy the controller's interfaces.
const realClientFits: (client: EgressClient) => ParticipantEgressClient = (client) => client;
const realEventFits: (event: WebhookEvent) => RecordingWebhookEvent = (event) => event;
void realClientFits;
void realEventFits;

const room = 'synthetic-room';

function decision(overrides: Partial<ConsentDecision> = {}): ConsentDecision {
  return {
    sessionId: room,
    participantId: 'alice',
    purposeId: 'recording',
    noticeVersion: 'notice-1',
    revision: 1,
    choice: 'accept',
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

type FakeEgressOptions = {
  /**
   * How stopEgress answers: like LiveKit (the default); without any effect; with
   * LiveKit's answer while the egress list still shows the old status, as LiveKit's
   * list can; or with the given status while the list is unchanged.
   */
  stop?: 'livekit' | 'no-effect' | 'lagging-list' | number;
  /** LiveKit reports a new egress as starting until media flows, then active. */
  startStatus?: EgressStatus;
  failList?: boolean;
  startDelayMs?: number;
};

// LiveKit's stop: a starting egress is aborted, an active one moves to ending.
function statusAfterStop(status: EgressStatus): EgressStatus {
  if (status === EgressStatus.EGRESS_STARTING) return EgressStatus.EGRESS_ABORTED;
  if (status === EgressStatus.EGRESS_ACTIVE) return EgressStatus.EGRESS_ENDING;
  return status;
}

function fakeEgress(options: FakeEgressOptions = {}) {
  const egresses: EgressInfo[] = [];
  const started: { identity: string; output: EncodedOutputs }[] = [];
  const stopped: string[] = [];
  const client: ParticipantEgressClient = {
    async startParticipantEgress(roomName, identity, output) {
      if (options.startDelayMs) await delay(options.startDelayMs);
      started.push({ identity, output });
      const info = new EgressInfo({
        egressId: `egress-${egresses.length + 1}`,
        roomName,
        status: options.startStatus ?? EgressStatus.EGRESS_STARTING,
        // LiveKit echoes the request, including where the files go.
        request: {
          case: 'participant',
          value: new ParticipantEgressRequest({
            roomName,
            identity,
            fileOutputs: output.file ? [output.file] : [],
            segmentOutputs: output.segments ? [output.segments] : [],
            imageOutputs: output.images ? [output.images] : [],
            streamOutputs: output.stream ? [output.stream] : [],
          }),
        },
      });
      egresses.push(info);
      return info;
    },
    async stopEgress(egressId) {
      stopped.push(egressId);
      const info = egresses.find((candidate) => candidate.egressId === egressId)!;
      const mode = options.stop ?? 'livekit';
      if (mode === 'no-effect') return info;
      if (mode === 'livekit') {
        if (info.status > EgressStatus.EGRESS_ENDING) throw new Error('Synthetic 412: egress cannot be stopped');
        info.status = statusAfterStop(info.status);
        return info;
      }
      const response = info.clone();
      response.status = mode === 'lagging-list' ? statusAfterStop(info.status) : mode;
      return response;
    },
    async listEgress(filter) {
      if (options.failList) throw new Error('Synthetic LiveKit outage');
      return egresses.filter((info) => info.roomName === filter?.roomName &&
        (!filter.active || info.status < EgressStatus.EGRESS_COMPLETE));
    },
  };
  function addRoomComposite() {
    egresses.push(new EgressInfo({
      egressId: 'room-composite',
      roomName: room,
      status: EgressStatus.EGRESS_ACTIVE,
      request: { case: 'roomComposite', value: new RoomCompositeEgressRequest({ roomName: room }) },
    }));
  }
  return { client, egresses, started, stopped, addRoomComposite };
}

function output({ room: roomName, participantId }: { room: string; participantId: string }): EncodedOutputs {
  return { file: new EncodedFileOutput({ filepath: `recordings/${roomName}/${participantId}.mp4` }) };
}

function setup(
  egressOptions: FakeEgressOptions = {},
  receipts?: Map<number, Promise<Confirmation>>,
  jobs?: RecordingJobStore,
  controllerOptions: Partial<RecordingControllerOptions> = {},
) {
  const store = createMemoryConsentStore();
  const consent = createConsentClient({
    ledger: {
      source: 'fake-ledger',
      submitDecision(value) {
        return receipts?.get(value.revision) ?? Promise.resolve({ status: 'confirmed', recordId: `record-${value.revision}` });
      },
    },
    store,
  });
  const egress = fakeEgress(egressOptions);
  const results: RecordingSyncResult[] = [];
  const recording = createRecordingController({
    consent,
    egress: egress.client,
    purposeId: 'recording',
    output,
    onSync: (result) => { results.push(result); },
    jobs,
    decisions: store,
    ...controllerOptions,
  });
  return { consent, store, egress, recording, results };
}

async function settled(): Promise<void> {
  await delay(5);
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Waits until Ledger's record ID is saved with Alice's pending decision, as the adapter's accepted() does.
async function recordIdSaved(store: ConsentStateStore): Promise<void> {
  for (;;) {
    const current = await store.get({ sessionId: room, participantId: 'alice', purposeId: 'recording' });
    if (current?.confirmation.status === 'pending' && current.confirmation.recordId) return;
    await settled();
  }
}

// Ledger accepts the write at once, so its record ID is saved, but its own read-back answers only
// when confirm() is called. Reading the receipt again confirms it at once.
function slowReadBack(): { ledger: ConsentLedgerAdapter; confirm: () => void } {
  const readBack = deferred<Confirmation>();
  return {
    ledger: {
      source: 'fake-ledger',
      submitDecision(_value, context) {
        context.accepted?.('receipt-1');
        return readBack.promise;
      },
      async refreshConfirmation() { return { status: 'confirmed', recordId: 'receipt-1' }; },
    },
    confirm: () => readBack.resolve({ status: 'confirmed', recordId: 'receipt-1' }),
  };
}

test('starts a confirmed participant once and never records participants without permission', async () => {
  const { consent, egress, recording, results } = setup();
  await consent.submitDecision(decision());
  await consent.submitDecision(decision({ participantId: 'bob', choice: 'decline' }));
  await consent.submitDecision(decision({ purposeId: 'transcription', participantId: 'carol' }));
  await settled();

  assert.deepEqual(egress.started.map((entry) => entry.identity), ['alice']);
  assert.equal(egress.started[0].output.file?.filepath, `recordings/${room}/alice.mp4`);
  const actionsFor = (participantId: string) =>
    results.filter((result) => result.participantId === participantId).map((result) => result.action);
  assert.deepEqual(actionsFor('alice'), ['unchanged', 'started'], 'a pending acceptance waits for its receipt');
  assert.deepEqual(actionsFor('bob'), ['unchanged', 'unchanged']);
  assert.deepEqual(actionsFor('carol'), [], 'other purposes are ignored');
  assert.deepEqual(await recording.syncParticipant({ room, participantId: 'alice' }), {
    room, participantId: 'alice', permitted: true, action: 'unchanged', egressIds: ['egress-1'],
  });
  assert.deepEqual(await recording.syncParticipant({ room, participantId: 'dave' }), {
    room, participantId: 'dave', permitted: false, action: 'unchanged', egressIds: [],
  });
  await assert.rejects(recording.syncParticipant({ room: ' ', participantId: 'alice' }), TypeError);
});

test('stops recording as soon as a withdrawal is current, before Ledger confirms it', async () => {
  const withdrawalReceipt = deferred<Confirmation>();
  const { consent, egress, results } = setup({}, new Map([[2, withdrawalReceipt.promise]]));
  await consent.submitDecision(decision());
  await settled();
  egress.addRoomComposite();

  const withdrawing = consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
  await settled();
  assert.deepEqual(egress.stopped.sort(), ['egress-1', 'room-composite']);
  // Alice's egress was still starting, so LiveKit aborts it; the room composite is still ending.
  assert.deepEqual(results.at(-1), {
    room, participantId: 'alice', permitted: false, action: 'stopping', egressIds: ['egress-1', 'room-composite'],
  });
  assert.equal((await consent.getCurrentDecision({ sessionId: room, participantId: 'alice', purposeId: 'recording' }))
    ?.confirmation.status, 'pending');

  withdrawalReceipt.resolve({ status: 'confirmed', recordId: 'withdrawal' });
  await withdrawing;
  await settled();
  assert.deepEqual(results.at(-1), {
    room, participantId: 'alice', permitted: false, action: 'stopping', egressIds: ['room-composite'],
  }, 'nothing is stopped twice; the composite is reported until it finishes');
});

test('keeps meetings separate: a decline in meeting B never stops or starts recording in meeting A', async () => {
  const { consent, egress, recording } = setup();
  await consent.submitDecision(decision({ sessionId: 'session-a' }));
  await consent.submitDecision(decision({ sessionId: 'session-b', choice: 'decline' }));
  await settled();

  assert.deepEqual(egress.started.map((entry) => entry.identity), ['alice']);
  assert.equal(egress.started[0].output.file?.filepath, 'recordings/session-a/alice.mp4');
  assert.deepEqual(egress.stopped, []);
  assert.deepEqual(await recording.syncParticipant({ room: 'session-a', participantId: 'alice' }), {
    room: 'session-a', participantId: 'alice', permitted: true, action: 'unchanged', egressIds: ['egress-1'],
  });
  assert.deepEqual(await recording.syncParticipant({ room: 'session-b', participantId: 'alice' }), {
    room: 'session-b', participantId: 'alice', permitted: false, action: 'unchanged', egressIds: [],
  });

  await recording.handleWebhookEvent({ event: 'room_finished', room: { name: 'session-a' } });
  assert.equal((await consent.getCurrentDecision({ sessionId: 'session-b', participantId: 'alice', purposeId: 'recording' }))
    ?.decision.choice, 'decline');
});

test('distinguishes stopping from stopped and never counts an unrecognized status as a stop', async () => {
  // Alice accepts, then withdraws. The withdrawal's first result comes before its
  // receipt is confirmed; the second sync follows the receipt.
  async function withdrawn(options: FakeEgressOptions, prepare?: (run: ReturnType<typeof setup>) => void) {
    const run = setup(options);
    prepare?.(run);
    await run.consent.submitDecision(decision());
    await settled();
    await run.consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
    await settled();
    return { ...run, first: run.results.at(-2), latest: run.results.at(-1) };
  }
  const alice = { room, participantId: 'alice', permitted: false };
  const failed = (reason: string) => ({ ...alice, action: 'failed', reason });

  // A starting egress is aborted, a final status: stopped.
  assert.deepEqual((await withdrawn({})).first, { ...alice, action: 'stopped', egressIds: ['egress-1'] });

  // An active egress moves to ending: LiveKit is still finalizing, so stopping until it finishes.
  const active = await withdrawn({ startStatus: EgressStatus.EGRESS_ACTIVE });
  assert.deepEqual(active.first, { ...alice, action: 'stopping', egressIds: ['egress-1'] });
  assert.deepEqual(active.latest, { ...alice, action: 'stopping', egressIds: ['egress-1'] });
  active.egress.egresses[0].status = EgressStatus.EGRESS_COMPLETE;
  assert.deepEqual(await active.recording.syncParticipant({ room, participantId: 'alice' }),
    { ...alice, action: 'unchanged', egressIds: [] });

  // The stop response says ending while LiveKit's list still says active.
  const lagging = await withdrawn({ startStatus: EgressStatus.EGRESS_ACTIVE, stop: 'lagging-list' });
  assert.deepEqual(lagging.first, { ...alice, action: 'stopping', egressIds: ['egress-1'] });

  // Unrecognized statuses, in a stop response or in the list, are never a stop.
  const unknownResponse = await withdrawn({ startStatus: EgressStatus.EGRESS_ACTIVE, stop: 999 });
  assert.deepEqual(unknownResponse.first, failed('LiveKit reports 1 egress with an unrecognized status after stop.'));
  const unknownListed = await withdrawn({}, (run) => {
    const start = run.egress.client.startParticipantEgress;
    run.egress.client.startParticipantEgress = async (...args) => {
      const info = await start(...args);
      info.status = 999 as EgressStatus;
      return info;
    };
  });
  assert.deepEqual(unknownListed.first, failed('LiveKit reports 1 egress with an unrecognized status after stop.'));
  await unknownListed.consent.submitDecision(decision({ choice: 'accept', revision: 3 }));
  await settled();
  assert.deepEqual(await unknownListed.recording.syncParticipant({ room, participantId: 'alice' }),
    { ...alice, permitted: true, action: 'unchanged', egressIds: ['egress-1'] },
    'an egress in an unrecognized state is not duplicated');

  // A stop with no effect, or a response without a status, leaves capture unconfirmed.
  assert.deepEqual((await withdrawn({ stop: 'no-effect' })).first, failed('LiveKit still reports 1 capturing egress after stop.'));
  const malformed = await withdrawn({}, (run) => { run.egress.client.stopEgress = async () => ({}) as never; });
  assert.deepEqual(malformed.first, failed('LiveKit still reports 1 capturing egress after stop.'));

  // Without a fresh list, the stop responses alone decide.
  const blind = await withdrawn({}, (run) => {
    const list = run.egress.client.listEgress;
    run.egress.client.listEgress = async (filter) => {
      if (run.egress.stopped.length > 0) throw new Error('Synthetic LiveKit outage');
      return list(filter);
    };
  });
  assert.deepEqual(blind.first, { ...alice, action: 'stopped', egressIds: ['egress-1'] });

  const unreachable = setup({ failList: true });
  assert.deepEqual(await unreachable.recording.syncParticipant({ room, participantId: 'alice' }),
    failed('Could not list LiveKit egress.'));
});

test('serializes concurrent syncs so a participant is started only once', async () => {
  const { consent, egress, recording } = setup({ startDelayMs: 10 });
  await consent.submitDecision(decision());
  await Promise.all([
    recording.syncParticipant({ room, participantId: 'alice' }),
    recording.syncParticipant({ room, participantId: 'alice' }),
    recording.syncParticipant({ room, participantId: 'alice' }),
  ]);
  await delay(30);
  assert.equal(egress.started.length, 1);
});

test('a sync with { start: false } stops a recording that is no longer permitted, but never starts one', async () => {
  const base = setup();
  base.recording.close();
  let blocked = false;
  // Like an application's own rule on top of consent, such as a host switch.
  const gated: ConsentClient = {
    submitDecision: (value) => base.consent.submitDecision(value),
    getCurrentDecision: (scope) => base.consent.getCurrentDecision(scope),
    refreshConfirmation: (scope) => base.consent.refreshConfirmation(scope),
    endSession: (sessionId) => base.consent.endSession(sessionId),
    subscribe: (listener) => base.consent.subscribe(listener),
    async checkPermission(request) {
      if (!blocked) return base.consent.checkPermission(request);
      return { permitted: false, blocked: request.participantIds.map((participantId) => ({ participantId, reason: 'unavailable' as const })) };
    },
  };
  const recording = createRecordingController({ consent: gated, egress: base.egress.client, purposeId: 'recording', output, startOnConsent: false });
  const alice = { room, participantId: 'alice' };
  await base.consent.submitDecision(decision());
  await settled();

  assert.deepEqual(await recording.syncParticipant(alice, { start: false }),
    { ...alice, permitted: true, action: 'unchanged', egressIds: [] }, 'permitted, but not started');
  assert.equal(base.egress.started.length, 0);
  assert.equal((await recording.syncParticipant(alice)).action, 'started');

  blocked = true;
  const stopped = await recording.syncParticipant(alice, { start: false });
  assert.equal(stopped.permitted, false);
  assert.ok(stopped.action === 'stopping' || stopped.action === 'stopped', stopped.action);
  assert.deepEqual(base.egress.stopped, ['egress-1']);

  blocked = false;
  assert.equal((await recording.syncParticipant(alice, { start: false })).action, 'unchanged');
  assert.equal(base.egress.started.length, 1, 'still not started again');
  await assert.rejects(recording.syncParticipant(alice, { start: 'no' } as never), TypeError);
  recording.close();
});

test('an egress webhook only checks and stops: a list that lags behind it never leads to a second recording', async () => {
  const { consent, egress, recording } = setup({}, undefined, undefined, { startOnConsent: false });
  await consent.submitDecision(decision());
  await settled();
  // LiveKit reports Alice's egress before its list shows it.
  const reported = new EgressInfo({
    egressId: 'egress-reported',
    roomName: room,
    status: EgressStatus.EGRESS_ACTIVE,
    request: { case: 'participant', value: new ParticipantEgressRequest({ roomName: room, identity: 'alice' }) },
  });
  const result = await recording.handleWebhookEvent({ event: 'egress_started', egressInfo: reported });
  assert.equal(result?.permitted, true);
  assert.equal(egress.started.length, 0, 'nothing is started from an egress report');
  recording.close();
});

test('handles webhooks: joins sync the participant, finished rooms end the consent session', async () => {
  const { consent, egress, recording } = setup();
  recording.close();
  await consent.submitDecision(decision());
  await settled();
  assert.equal(egress.started.length, 0, 'closed controllers ignore consent changes');

  const joined = await recording.handleWebhookEvent({
    event: 'participant_joined',
    room: { name: room },
    participant: { identity: 'alice' },
  });
  assert.equal(joined?.action, 'started');
  assert.equal(await recording.handleWebhookEvent({ event: 'track_published', room: { name: room } }), undefined);
  assert.equal(await recording.handleWebhookEvent({ event: 'participant_joined', room: { name: room } }), undefined);

  await recording.handleWebhookEvent({ event: 'room_finished', room: { name: room } });
  assert.equal(await consent.getCurrentDecision({ sessionId: room, participantId: 'alice', purposeId: 'recording' }), undefined);
  assert.throws(() => createRecordingController({} as never), TypeError);
});

test('saves each recording job: its paths, that it must stop before the stop request, and LiveKit\'s later reports', async () => {
  const jobs = createMemoryRecordingJobStore();
  const { consent, egress, recording } = setup({ startStatus: EgressStatus.EGRESS_ACTIVE }, undefined, jobs);
  const alice = (overrides: Partial<RecordingJob> = {}): RecordingJob => ({
    room, participantId: 'alice', egressId: 'egress-1', purposeId: 'recording',
    requestedPath: `recordings/${room}/alice.mp4`, status: 'active', stopRequested: false, ...overrides,
  });

  await consent.submitDecision(decision());
  await settled();
  assert.deepEqual(await jobs.list({ room }), [alice()]);

  // The stop request is saved before LiveKit is asked to stop.
  const savedAtStop: RecordingJob[][] = [];
  const stop = egress.client.stopEgress;
  egress.client.stopEgress = async (egressId) => {
    savedAtStop.push(await jobs.list({ room }));
    return stop(egressId);
  };
  await consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
  await settled();
  assert.deepEqual(savedAtStop, [[alice({ stopRequested: true })]]);
  assert.deepEqual(await jobs.listUnfinished(), [alice({ status: 'ending', stopRequested: true })]);

  // LiveKit's egress webhooks report the file it wrote.
  const ended = new EgressInfo({
    ...egress.egresses[0],
    status: EgressStatus.EGRESS_COMPLETE,
    fileResults: [{ filename: `recordings/${room}/alice.mp4` }],
  });
  assert.equal(await recording.handleWebhookEvent({ event: 'egress_ended', egressInfo: ended }), undefined);
  assert.deepEqual(await jobs.list({ room }),
    [alice({ status: 'complete', stopRequested: true, storageReference: `recordings/${room}/alice.mp4` })]);
  assert.deepEqual(await jobs.listUnfinished(), []);

  // Room composites, malformed events, and unrelated events are not jobs.
  egress.addRoomComposite();
  await recording.handleWebhookEvent({ event: 'egress_started', egressInfo: egress.egresses[1] });
  await recording.handleWebhookEvent({ event: 'egress_updated' });
  await recording.handleWebhookEvent({ event: 'egress_updated', egressInfo: {} as never });
  assert.equal((await jobs.list({ room })).length, 1);
});

test('stores single-file Egress results, preferring a nonblank fileResults filename when both are present', async () => {
  for (const modern of ['missing', 'blank', 'present']) {
    const jobs = createMemoryRecordingJobStore();
    const { consent, egress, recording } = setup({ startStatus: EgressStatus.EGRESS_ACTIVE }, undefined, jobs);
    try {
      await consent.submitDecision(decision());
      await settled();
      const ended = new EgressInfo({
        ...egress.egresses[0],
        status: EgressStatus.EGRESS_COMPLETE,
        fileResults: modern === 'missing' ? [] : [{ filename: modern === 'present' ? 'recordings/modern.mp4' : '' }],
        result: { case: 'file', value: { filename: 'recordings/single-file.mp4' } },
      });
      await recording.handleWebhookEvent({ event: 'egress_ended', egressInfo: ended });
      const [job] = await jobs.list({ room });
      assert.equal(job.status, 'complete');
      assert.equal(job.storageReference, modern === 'present' ? 'recordings/modern.mp4' : 'recordings/single-file.mp4', modern);
      assert.equal(recordingFile(job), job.storageReference);
    } finally {
      recording.close();
    }
  }
});

test('gives each recording a new opaque ID for its file name', async () => {
  const targets: { room: string; participantId: string; recordingId: string }[] = [];
  const run = setup({}, undefined);
  run.recording.close();
  const { consent, egress } = run;
  const recording = createRecordingController({
    consent, egress: egress.client, purposeId: 'recording',
    output: (target) => {
      targets.push(target);
      return { file: new EncodedFileOutput({ filepath: `recordings/${target.recordingId}.mp4` }) };
    },
  });
  await consent.submitDecision(decision());
  await settled();
  await consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
  await settled();
  await consent.submitDecision(decision({ revision: 3 }));
  await settled();
  recording.close();
  // Alice is recorded twice in one meeting; the second file never replaces the first.
  assert.equal(targets.length, 2);
  assert.ok(targets.every((target) => uuid.test(target.recordingId) && target.room === room && target.participantId === 'alice'));
  assert.notEqual(targets[0].recordingId, targets[1].recordingId);
  const paths = egress.started.map((entry) => entry.output.file?.filepath);
  assert.deepEqual(paths, targets.map((target) => `recordings/${target.recordingId}.mp4`));
});

test('never lets job bookkeeping block a stop, and reports what LiveKit did when saving fails or stalls', async () => {
  for (const save of [
    async () => { throw new Error('Synthetic database outage'); },
    () => new Promise<void>(() => {}),
  ]) {
    // Start records work; only the job saves fail or stall.
    const jobs: RecordingJobStore = {
      ...createMemoryRecordingJobStore(), save, async listUnfinished() { return []; }, async list() { return []; },
    };
    const { consent, egress, results } = setup({ startStatus: EgressStatus.EGRESS_ACTIVE }, undefined, jobs);
    await consent.submitDecision(decision());
    await delay(600);
    assert.equal(results.at(-1)?.action, 'started');
    const withdrawn = Date.now();
    await consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
    while (egress.stopped.length === 0 && Date.now() - withdrawn < 2_000) await delay(10);
    assert.deepEqual(egress.stopped, ['egress-1']);
    assert.ok(Date.now() - withdrawn < 1_000, 'a stalled save delays the stop by at most half a second');
  }
  const { consent, egress } = setup();
  for (const jobs of [{} as never, undefined]) {
    assert.throws(() => createRecordingController({
      consent, egress: egress.client, purposeId: 'recording', output, jobs, decisions: {} as never,
    }), TypeError);
  }
});

test('stops a recording it just started when another instance received a withdrawal meanwhile', async () => {
  const { consent, egress, recording, results } = setup();
  recording.close();
  await consent.submitDecision(decision());
  // While this instance asks LiveKit to start, Alice withdraws through another instance.
  const start = egress.client.startParticipantEgress;
  egress.client.startParticipantEgress = async (...args) => {
    const info = await start(...args);
    await consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
    return info;
  };
  const late = createRecordingController({ consent, egress: egress.client, purposeId: 'recording', output });
  const result = await late.syncParticipant({ room, participantId: 'alice' });
  assert.deepEqual(result, { room, participantId: 'alice', permitted: false, action: 'stopped', egressIds: ['egress-1'] });
  assert.deepEqual(egress.stopped, ['egress-1']);
  late.close();
  assert.equal(results.length, 0);
});

test('checks a capturing egress reported by a webhook against consent, whoever started it', async () => {
  const jobs = createMemoryRecordingJobStore();
  const { egress, recording } = setup({ startStatus: EgressStatus.EGRESS_ACTIVE }, undefined, jobs);
  // Another system starts recording Bob, who has not consented.
  const info = await egress.client.startParticipantEgress(room, 'bob', output({ room, participantId: 'bob' }));
  const result = await recording.handleWebhookEvent({ event: 'egress_started', egressInfo: info });
  assert.deepEqual(result, { room, participantId: 'bob', permitted: false, action: 'stopping', egressIds: ['egress-1'] });
  assert.deepEqual((await jobs.list({ room, participantId: 'bob' })).map(({ status, stopRequested }) => ({ status, stopRequested })),
    [{ status: 'ending', stopRequested: true }]);

  // A failed save is reported to the webhook caller, after consent was enforced.
  const failing = setup({ startStatus: EgressStatus.EGRESS_ACTIVE }, undefined, {
    ...createMemoryRecordingJobStore(),
    async save() { throw new Error('Synthetic database outage'); },
    async listUnfinished() { return []; },
    async list() { return []; },
  });
  const other = await failing.egress.client.startParticipantEgress(room, 'bob', output({ room, participantId: 'bob' }));
  await assert.rejects(failing.recording.handleWebhookEvent({ event: 'egress_started', egressInfo: other }), /Synthetic database outage/);
  assert.deepEqual(failing.egress.stopped, ['egress-1']);
});

test('reconciles after a restart: stops what consent no longer permits first, never starts, and reports unresolved receipts', async () => {
  const jobs = createMemoryRecordingJobStore();
  const before = setup({ startStatus: EgressStatus.EGRESS_ACTIVE }, new Map([
    [3, new Promise<Confirmation>(() => {})],
  ]), jobs);
  await before.consent.submitDecision(decision());
  await before.consent.submitDecision(decision({ participantId: 'carol' }));
  await settled();
  assert.deepEqual(before.egress.started.map((entry) => entry.identity), ['alice', 'carol']);
  // The process stops listening (it is going down) before Alice withdraws and Bob accepts.
  before.recording.close();
  await before.consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
  await before.consent.submitDecision(decision({ participantId: 'bob' }));
  // Dave's write never got an answer from Ledger: it may or may not have arrived.
  await before.store.install({
    submissionId: 'dave-1', decision: decision({ participantId: 'dave' }), source: 'fake-ledger', confirmation: { status: 'pending' },
  });

  const refreshed: string[] = [];
  const after = createRecordingController({
    consent: { ...before.consent, async refreshConfirmation(scope) { refreshed.push(scope.participantId); return before.consent.refreshConfirmation(scope); } },
    egress: before.egress.client, purposeId: 'recording', output, jobs, decisions: before.store,
  });
  const report = await after.reconcile();
  assert.deepEqual(report.results.map((result) => [result.participantId, result.action]), [
    ['alice', 'stopping'], ['dave', 'unchanged'], ['carol', 'unchanged'],
  ], 'blocked decisions first, then unfinished jobs; Carol keeps recording');
  assert.deepEqual(before.egress.started.map((entry) => entry.identity), ['alice', 'carol'], 'Bob is not started by reconcile');
  assert.deepEqual(before.egress.stopped, ['egress-1']);
  assert.deepEqual(report.unresolved.map((submission) => submission.submissionId), ['dave-1']);
  assert.deepEqual(refreshed, [], 'only receipts with a record ID are read again');

  // Reconciling again is safe and changes nothing.
  const again = await after.reconcile();
  assert.deepEqual(again.results.map((result) => [result.participantId, result.action]), [
    ['alice', 'stopping'], ['dave', 'unchanged'], ['carol', 'unchanged'],
  ]);
  assert.deepEqual(before.egress.stopped, ['egress-1']);
  after.close();
  assert.deepEqual(await createRecordingController({
    consent: before.consent, egress: before.egress.client, purposeId: 'recording', output,
  }).reconcile(), { results: [], unresolved: [] }, 'without stores there is nothing to reconcile');
});

test('recovery receipt refresh never starts a previously unrecorded participant', async () => {
  const store = createMemoryConsentStore();
  await store.install({ submissionId: 'pending-1', decision: decision(), source: 'fake-ledger',
    confirmation: { status: 'pending', recordId: 'receipt-1' } });
  const consent = createConsentClient({ store, ledger: {
    source: 'fake-ledger',
    async submitDecision() { throw new Error('Recovery must not submit'); },
    async refreshConfirmation() { return { status: 'confirmed', recordId: 'receipt-1' }; },
  } });
  const egress = fakeEgress();
  const recording = createRecordingController({ consent, egress: egress.client,
    purposeId: 'recording', output, decisions: store });
  await recording.reconcile();
  await settled();
  assert.equal((await consent.getCurrentDecision({ sessionId: room, participantId: 'alice', purposeId: 'recording' }))?.confirmation.status, 'confirmed');
  assert.equal(egress.started.length, 0, 'refresh notification may not create an egress');
  recording.close();
});

test('startOnConsent false allows explicit starts but still responds to withdrawals', async () => {
  const original = setup({ startStatus: EgressStatus.EGRESS_ACTIVE });
  original.recording.close();
  const recording = createRecordingController({ consent: original.consent, egress: original.egress.client,
    purposeId: 'recording', output, startOnConsent: false });
  await original.consent.submitDecision(decision());
  await settled();
  assert.equal(original.egress.started.length, 0);
  assert.equal((await recording.syncParticipant({ room, participantId: 'alice' })).action, 'started');
  await original.consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
  await settled();
  assert.deepEqual(original.egress.stopped, ['egress-1']);
  recording.close();
});

test('permission revoked while listing does not reach the external start', async () => {
  const original = setup();
  original.recording.close();
  await original.consent.submitDecision(decision());
  let revoked = false;
  const list = original.egress.client.listEgress;
  original.egress.client.listEgress = async (filter) => {
    if (!revoked) {
      revoked = true;
      await original.consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
    }
    return list(filter);
  };
  const recording = createRecordingController({ consent: original.consent, egress: original.egress.client,
    purposeId: 'recording', output, startOnConsent: false });
  const result = await recording.syncParticipant({ room, participantId: 'alice' });
  assert.equal(result.permitted, false);
  assert.equal(original.egress.started.length, 0);
  recording.close();
});

test('a stop acknowledgement for a different job cannot establish a completed stop', async () => {
  const original = setup();
  await original.consent.submitDecision(decision());
  await settled();
  original.egress.client.stopEgress = async () => new EgressInfo({
    egressId: 'some-other-job', status: EgressStatus.EGRESS_COMPLETE,
  });
  await original.consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
  await settled();
  assert.equal(original.results.at(-1)?.action, 'failed');
  original.recording.close();
});

test('reconcile holds back only the receipts it reads again, not other participants\' starts', async () => {
  const run = setup();
  await run.consent.submitDecision(decision({ participantId: 'bob', choice: 'decline' }));
  await settled();
  // Reconcile checks Bob's decline and waits on LiveKit while Alice accepts.
  const list = run.egress.client.listEgress;
  const liveKit = deferred<void>();
  run.egress.client.listEgress = async (filter) => { await liveKit.promise; return list(filter); };
  const reconciling = run.recording.reconcile();
  await settled();
  await run.consent.submitDecision(decision());
  liveKit.resolve();
  await reconciling;
  await settled();
  assert.deepEqual(run.egress.started.map(({ identity }) => identity), ['alice']);
  run.recording.close();
});

test('while reconcile reads one receipt again, other participants still start, and overlapping reads never start', async () => {
  const store = createMemoryConsentStore();
  await store.install({ submissionId: 'pending-1', decision: decision(), source: 'fake-ledger',
    confirmation: { status: 'pending', recordId: 'receipt-1' } });
  const reads: { resolve: (value: Confirmation) => void }[] = [];
  const consent = createConsentClient({ store, ledger: {
    source: 'fake-ledger',
    async submitDecision(value) { return { status: 'confirmed', recordId: `record-${value.participantId}` }; },
    refreshConfirmation() {
      const read = deferred<Confirmation>();
      reads.push(read);
      return read.promise;
    },
  } });
  const egress = fakeEgress();
  const recording = createRecordingController({ consent, egress: egress.client,
    purposeId: 'recording', output, decisions: store });
  // Two overlapping reconciles both hold Alice's receipt read open.
  const first = recording.reconcile();
  const second = recording.reconcile();
  while (reads.length < 2) await settled();
  await consent.submitDecision(decision({ participantId: 'bob' }));
  await settled();
  assert.deepEqual(egress.started.map(({ identity }) => identity), ['bob']);
  reads[0].resolve({ status: 'pending', recordId: 'receipt-1' });
  await settled();
  reads[1].resolve({ status: 'confirmed', recordId: 'receipt-1' });
  await Promise.all([first, second]);
  await settled();
  assert.deepEqual(egress.started.map(({ identity }) => identity), ['bob'], 'Alice\'s re-read receipt does not start her');
  recording.close();
});

test('after reconcile reads a receipt again, later consent changes start recording as usual', async () => {
  const store = createMemoryConsentStore();
  await store.install({ submissionId: 'pending-1', decision: decision(), source: 'fake-ledger',
    confirmation: { status: 'pending', recordId: 'receipt-1' } });
  const consent = createConsentClient({ store, ledger: {
    source: 'fake-ledger',
    async submitDecision(value) { return { status: 'confirmed', recordId: `record-${value.revision}` }; },
    async refreshConfirmation() { return { status: 'confirmed', recordId: 'receipt-1' }; },
  } });
  const egress = fakeEgress();
  const recording = createRecordingController({ consent, egress: egress.client,
    purposeId: 'recording', output, decisions: store });
  await recording.reconcile();
  await settled();
  assert.equal(egress.started.length, 0);
  await consent.submitDecision(decision({ revision: 2 }));
  await settled();
  assert.deepEqual(egress.started.map(({ identity }) => identity), ['alice']);
  recording.close();
});

test('a start acknowledgement that does not name the participant is saved and checked, never reported as started', async () => {
  const jobs = createMemoryRecordingJobStore();
  const unnamed = setup({}, undefined, jobs);
  const start = unnamed.egress.client.startParticipantEgress;
  unnamed.egress.client.startParticipantEgress = async (...args) => {
    const info = await start(...args);
    return new EgressInfo({ egressId: info.egressId, roomName: info.roomName, status: info.status });
  };
  await unnamed.consent.submitDecision(decision());
  await settled();
  assert.deepEqual(unnamed.results.at(-1), { room, participantId: 'alice', permitted: true, action: 'failed',
    reason: 'LiveKit returned an invalid participant start acknowledgement; check its egress list before retrying.' });
  assert.deepEqual((await jobs.listUnfinished({ purposeId: 'recording' })).map(({ egressId }) => egressId), ['egress-1']);
  unnamed.recording.close();

  // A withdrawal through another instance during that start still stops the egress.
  const { consent, egress, recording } = setup();
  recording.close();
  await consent.submitDecision(decision());
  const startLater = egress.client.startParticipantEgress;
  egress.client.startParticipantEgress = async (...args) => {
    const info = await startLater(...args);
    await consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
    return new EgressInfo({ egressId: info.egressId, roomName: info.roomName, status: info.status });
  };
  const late = createRecordingController({ consent, egress: egress.client, purposeId: 'recording', output });
  assert.deepEqual(await late.syncParticipant({ room, participantId: 'alice' }),
    { room, participantId: 'alice', permitted: false, action: 'stopped', egressIds: ['egress-1'] });
  late.close();
});

test('a start acknowledged with a final status is not reported as started', async () => {
  const run = setup({ startStatus: EgressStatus.EGRESS_FAILED });
  await run.consent.submitDecision(decision());
  await settled();
  assert.deepEqual(run.results.at(-1), { room, participantId: 'alice', permitted: true, action: 'failed',
    reason: 'LiveKit did not report a starting or active participant recording.' });
  run.recording.close();
  assert.throws(() => createRecordingController({ consent: run.consent, egress: run.egress.client,
    purposeId: 'recording', output, startOnConsent: 'no' as never }), TypeError);
});

test('an unrecognized status in the egress list is not hidden by a final stop response', async () => {
  const run = setup({ startStatus: EgressStatus.EGRESS_ACTIVE });
  await run.consent.submitDecision(decision());
  await settled();
  run.egress.client.stopEgress = async (egressId) => {
    const listed = run.egress.egresses.find((info) => info.egressId === egressId)!;
    listed.status = 999 as EgressStatus;
    const response = listed.clone();
    response.status = EgressStatus.EGRESS_COMPLETE;
    return response;
  };
  await run.consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
  await settled();
  assert.deepEqual(run.results.at(-1), { room, participantId: 'alice', permitted: false, action: 'failed',
    reason: 'LiveKit reports 1 egress with an unrecognized status after stop.' });
  run.recording.close();
});

test('a start whose answer is lost is reported as unknown, saved first as a start record, adopted by reconcile, never repeated, and still stopped by a withdrawal', async () => {
  const jobs = createMemoryRecordingJobStore();
  const run = setup({ startStatus: EgressStatus.EGRESS_ACTIVE }, undefined, jobs, { startOnConsent: false });
  // LiveKit accepts the request and starts recording, but its answer never arrives.
  const start = run.egress.client.startParticipantEgress;
  run.egress.client.startParticipantEgress = async (...args) => {
    await start(...args);
    throw new Error('Synthetic lost response');
  };
  const alice = { room, participantId: 'alice' };
  await run.consent.submitDecision(decision());
  const unknown = await run.recording.syncParticipant(alice);
  assert.equal(unknown.action, 'start-unknown', 'a lost answer is not a failed start');
  assert.ok(unknown.action === 'start-unknown');
  assert.deepEqual(unknown, { ...alice, permitted: true, action: 'start-unknown', recordingId: unknown.recordingId,
    reason: 'LiveKit did not answer the start request; the recording may have started.' });
  assert.match(unknown.recordingId, uuid);
  const requested = { ...alice, recordingId: unknown.recordingId, purposeId: 'recording', requestedPath: `recordings/${room}/alice.mp4` };
  const [saved, ...others] = await jobs.listStarts({ room });
  const { requestedAt, ...record } = saved;
  assert.deepEqual([record, others], [{ ...requested, outcome: 'requested' }, []], 'the start was saved before LiveKit was asked');
  assert.ok(Math.abs(Date.parse(requestedAt) - Date.now()) < 5_000);
  assert.deepEqual(await jobs.list({ room }), [], 'LiveKit never named the egress, so there is no job yet');
  assert.equal(run.egress.egresses[0].status, EgressStatus.EGRESS_ACTIVE, 'yet LiveKit is recording');

  // Recovery finds the start through its record, lists the room, and adopts the egress that has the requested file.
  let listCalls = 0;
  const list = run.egress.client.listEgress;
  run.egress.client.listEgress = async (filter) => { listCalls += 1; return list(filter); };
  const report = await run.recording.reconcile();
  assert.deepEqual(report.results, [{ ...alice, permitted: true, action: 'unchanged', egressIds: ['egress-1'] }]);
  assert.ok(listCalls > 0);
  assert.deepEqual(await jobs.list({ room }), [{ ...alice, egressId: 'egress-1', purposeId: 'recording',
    requestedPath: requested.requestedPath, status: 'active', stopRequested: false }]);
  assert.deepEqual(await jobs.listStarts({ room }), [{ ...requested, requestedAt, outcome: 'started', egressId: 'egress-1' }]);

  // It is never started twice, and a withdrawal stops it.
  assert.deepEqual(await run.recording.syncParticipant(alice), { ...alice, permitted: true, action: 'unchanged', egressIds: ['egress-1'] });
  assert.equal(run.egress.started.length, 1);
  await run.consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
  await settled();
  assert.deepEqual(run.egress.stopped, ['egress-1']);
  run.recording.close();
});

test('a start that fails before LiveKit creates anything blocks a repeat, from any instance, until its grace period ends', async () => {
  const jobs = createMemoryRecordingJobStore();
  const options = { startOnConsent: false, startGraceMs: 100 };
  const run = setup({}, undefined, jobs, options);
  // The first request never reaches LiveKit, but the integration cannot tell that from a lost answer.
  const start = run.egress.client.startParticipantEgress;
  let attempts = 0;
  run.egress.client.startParticipantEgress = async (...args) => {
    attempts += 1;
    if (attempts === 1) throw new Error('Synthetic network failure');
    return start(...args);
  };
  const alice = { room, participantId: 'alice' };
  await run.consent.submitDecision(decision());
  const first = await run.recording.syncParticipant(alice);
  assert.equal(first.action, 'start-unknown', 'a failed request is no proof that nothing started');
  assert.ok(first.action === 'start-unknown');

  // Within the grace period neither this instance nor another one sharing the store starts again.
  const other = createRecordingController({ consent: run.consent, egress: run.egress.client, purposeId: 'recording', output, jobs, ...options });
  for (const controller of [run.recording, other]) {
    assert.deepEqual(await controller.syncParticipant(alice), { ...alice, permitted: true, action: 'start-unknown',
      recordingId: first.recordingId, reason: 'An earlier start for this participant has no known outcome yet; nothing new was started.' });
  }
  assert.equal(attempts, 1);

  // After the grace period, with nothing in LiveKit's list, the start counts as not started and a new one is made.
  await delay(150);
  assert.deepEqual(await run.recording.syncParticipant(alice), { ...alice, permitted: true, action: 'started', egressId: 'egress-1' });
  assert.equal(attempts, 2);
  assert.deepEqual((await jobs.listStarts({ room })).map(({ recordingId, outcome }) => [recordingId === first.recordingId, outcome]),
    [[true, 'not-started'], [false, 'started']]);
  other.close();
  run.recording.close();
  for (const startGraceMs of [0, 1.5, 86_400_001, '100' as never]) {
    assert.throws(() => createRecordingController({ consent: run.consent, egress: run.egress.client, purposeId: 'recording',
      output, startGraceMs }), TypeError);
  }
});

test('a start acknowledged without an egress ID is unknown until LiveKit\'s list shows its file', async () => {
  const jobs = createMemoryRecordingJobStore();
  const run = setup({}, undefined, jobs, { startOnConsent: false });
  const start = run.egress.client.startParticipantEgress;
  run.egress.client.startParticipantEgress = async (...args) => {
    const info = await start(...args);
    return new EgressInfo({ roomName: info.roomName, status: info.status });
  };
  const alice = { room, participantId: 'alice' };
  await run.consent.submitDecision(decision());
  const unknown = await run.recording.syncParticipant(alice);
  assert.ok(unknown.action === 'start-unknown');
  assert.equal(unknown.reason, 'LiveKit answered the start request without an egress ID; the recording may have started.');
  assert.deepEqual(await run.recording.syncParticipant(alice), { ...alice, permitted: true, action: 'unchanged', egressIds: ['egress-1'] });
  assert.deepEqual((await jobs.listStarts({ room })).map((start) => [start.outcome, start.outcome === 'started' && start.egressId]),
    [['started', 'egress-1']]);
  run.recording.close();
});

test('a start without a file name cannot be matched, so it stays unresolved while any egress of the participant is unfinished, then is closed as unmatched', async () => {
  const jobs = createMemoryRecordingJobStore();
  const run = setup({}, undefined, jobs, { startOnConsent: false, startGraceMs: 50, output: () => ({}) });
  const start = run.egress.client.startParticipantEgress;
  run.egress.client.startParticipantEgress = async (...args) => {
    await start(...args);
    throw new Error('Synthetic lost response');
  };
  const alice = { room, participantId: 'alice' };
  await run.consent.submitDecision(decision());
  assert.equal((await run.recording.syncParticipant(alice)).action, 'start-unknown');
  await delay(80);
  // The grace period is over, but the egress LiveKit lists for Alice could be the one it started.
  assert.deepEqual(await run.recording.syncParticipant(alice), { ...alice, permitted: true, action: 'unchanged', egressIds: ['egress-1'] });
  assert.deepEqual((await jobs.listStarts({ room })).map(({ outcome }) => outcome), ['requested']);
  // Once nothing of hers is capturing or finishing, it is closed as unmatched, not as not started:
  // it may have created an egress that has since ended.
  await run.consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
  await settled();
  assert.deepEqual(run.egress.stopped, ['egress-1']);
  assert.deepEqual((await jobs.listStarts({ room })).map(({ outcome }) => outcome), ['unmatched']);
  run.recording.close();
});

test('a start whose outcome cannot be written stays reported as unknown until a later sync writes it', async () => {
  let failing = true;
  const memory = createMemoryRecordingJobStore();
  const jobs: RecordingJobStore = { ...memory, async resolveStart(recordingId, resolution) {
    if (failing) throw new Error('Synthetic database outage');
    return memory.resolveStart(recordingId, resolution);
  } };
  const run = setup({}, undefined, jobs, { startOnConsent: false, startGraceMs: 50, output: () => ({}) });
  run.egress.client.startParticipantEgress = async () => { throw new Error('Synthetic network failure'); };
  const alice = { room, participantId: 'alice' };
  await run.consent.submitDecision(decision());
  const unknown = await run.recording.syncParticipant(alice);
  assert.ok(unknown.action === 'start-unknown');
  await delay(80);
  // The grace period is over and LiveKit lists nothing for Alice, but closing her record fails.
  assert.deepEqual((await run.recording.reconcile()).results, [{ ...alice, permitted: true, action: 'start-unknown',
    recordingId: unknown.recordingId, reason: 'An earlier start for this participant has no known outcome yet; nothing new was started.' }]);
  assert.deepEqual((await jobs.listStarts({ room })).map(({ outcome }) => outcome), ['requested']);
  // The run that closes it still names her, now that nothing of hers is left unknown.
  failing = false;
  assert.deepEqual((await run.recording.reconcile()).results, [{ ...alice, permitted: true, action: 'unchanged', egressIds: [] }]);
  assert.deepEqual((await jobs.listStarts({ room })).map(({ outcome }) => outcome), ['unmatched']);
  assert.deepEqual((await run.recording.reconcile()).results, []);
  run.recording.close();
});

test('a start waits for its start record: when it cannot be saved, LiveKit is never asked', async () => {
  for (const saveStart of [
    async () => { throw new Error('Synthetic database outage'); },
    () => new Promise<boolean>(() => {}),
  ]) {
    const run = setup({}, undefined, { ...createMemoryRecordingJobStore(), saveStart }, { startOnConsent: false });
    await run.consent.submitDecision(decision());
    const began = Date.now();
    assert.deepEqual(await run.recording.syncParticipant({ room, participantId: 'alice' }), { room, participantId: 'alice',
      permitted: true, action: 'failed', reason: 'Could not save the recording start record; nothing was started.' });
    assert.equal(run.egress.started.length, 0);
    assert.ok(Date.now() - began < 3_000, 'a stalled save is waited for at most two seconds');
    run.recording.close();
  }
});

test('a live acceptance whose receipt reconcile() confirms starts recording once, though its own write then reports no change', async () => {
  const store = createMemoryConsentStore();
  const { ledger, confirm } = slowReadBack();
  const consent = createConsentClient({ store, ledger });
  const egress = fakeEgress();
  const recording = createRecordingController({ consent, egress: egress.client, purposeId: 'recording', output, decisions: store });
  const submitting = consent.submitDecision(decision());
  await recordIdSaved(store);
  // Recovery reads the pending receipt again and confirms it before the write's own read-back does.
  await recording.reconcile();
  confirm();
  assert.equal((await submitting).confirmation.status, 'confirmed');
  await settled();
  assert.deepEqual(await consent.checkPermission({ sessionId: room, purposeId: 'recording', participantIds: ['alice'] }),
    { permitted: true });
  assert.equal(egress.started.length, 1, 'the acceptance this controller saw become current starts recording once');
  await recording.reconcile();
  await settled();
  assert.equal(egress.started.length, 1);
  recording.close();
});

test('a live acceptance confirmed through another instance is started by the next reconcile(), once', async () => {
  const store = createMemoryConsentStore();
  const { ledger, confirm } = slowReadBack();
  const here = createConsentClient({ store, ledger });
  const elsewhere = createConsentClient({ store, ledger });
  const egress = fakeEgress();
  const recording = createRecordingController({ consent: here, egress: egress.client, purposeId: 'recording', output, decisions: store });
  const submitting = here.submitDecision(decision());
  await recordIdSaved(store);
  // Another instance confirms the receipt; this instance's write then changes nothing and notifies no one.
  await elsewhere.refreshConfirmation({ sessionId: room, participantId: 'alice', purposeId: 'recording' });
  confirm();
  await submitting;
  await settled();
  assert.equal(egress.started.length, 0, 'no consent change was heard here');
  await recording.reconcile();
  await settled();
  assert.deepEqual(egress.started.map(({ identity }) => identity), ['alice']);
  await recording.reconcile();
  await settled();
  assert.equal(egress.started.length, 1, 'never twice');
  recording.close();
});

test('a live acceptance is started automatically once, even when its first recording ended at once', async () => {
  const store = createMemoryConsentStore();
  const { ledger, confirm } = slowReadBack();
  const consent = createConsentClient({ store, ledger });
  // LiveKit answers slowly, and the recording it starts has already failed, as when the participant has left.
  const egress = fakeEgress({ startStatus: EgressStatus.EGRESS_FAILED, startDelayMs: 10 });
  const results: RecordingSyncResult[] = [];
  const recording = createRecordingController({ consent, egress: egress.client, purposeId: 'recording', output,
    decisions: store, onSync: (result) => { results.push(result); } });
  const submitting = consent.submitDecision(decision());
  await recordIdSaved(store);
  // The receipt read confirms the acceptance, which starts it; reconcile() then checks the same live acceptance.
  const report = await recording.reconcile();
  confirm();
  await submitting;
  await settled();
  assert.equal(egress.started.length, 1, 'the automatic start is not repeated');
  assert.equal(results.at(-1)?.action, 'failed');
  assert.deepEqual(report.results.at(-1), { room, participantId: 'alice', permitted: true, action: 'unchanged', egressIds: [] });
  recording.close();
});

test('a receipt confirmed by any refresh starts nothing for an acceptance this controller never saw become current', async () => {
  const store = createMemoryConsentStore();
  await store.install({ submissionId: 'pending-1', decision: decision(), source: 'fake-ledger',
    confirmation: { status: 'pending', recordId: 'receipt-1' } });
  const consent = createConsentClient({ store, ledger: {
    source: 'fake-ledger',
    async submitDecision() { throw new Error('Recovery must not submit'); },
    async refreshConfirmation() { return { status: 'confirmed', recordId: 'receipt-1' }; },
  } });
  const egress = fakeEgress();
  const recording = createRecordingController({ consent, egress: egress.client, purposeId: 'recording', output, decisions: store });
  // The application reads the receipt again itself, outside reconcile().
  assert.equal((await consent.refreshConfirmation({ sessionId: room, participantId: 'alice', purposeId: 'recording' }))
    ?.confirmation.status, 'confirmed');
  await recording.reconcile();
  await settled();
  assert.equal(egress.started.length, 0, 'only an acceptance seen live here is started automatically');
  // A participant_joined webhook or an explicit sync still starts a permitted participant.
  assert.equal((await recording.syncParticipant({ room, participantId: 'alice' })).action, 'started');
  recording.close();
});

test('a stop reports stopping, naming every affected egress, while another egress of the participant is still ending', async () => {
  const run = setup();
  await run.consent.submitDecision(decision());
  await settled();
  run.egress.egresses[0].status = EgressStatus.EGRESS_ACTIVE;
  // Alice withdraws: LiveKit is still finalizing her first recording.
  await run.consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
  await settled();
  // She accepts again and withdraws before her new recording leaves starting, so LiveKit aborts it at once.
  await run.consent.submitDecision(decision({ revision: 3 }));
  await settled();
  await run.consent.submitDecision(decision({ choice: 'withdraw', revision: 4 }));
  await settled();
  assert.deepEqual(run.egress.egresses.map(({ status }) => status), [EgressStatus.EGRESS_ENDING, EgressStatus.EGRESS_ABORTED]);
  assert.deepEqual(run.egress.stopped, ['egress-1', 'egress-2']);
  assert.deepEqual(run.results.at(-2), { room, participantId: 'alice', permitted: false, action: 'stopping',
    egressIds: ['egress-2', 'egress-1'] }, 'her first recording is still finalizing, so she is not yet stopped');
  run.recording.close();
});

const otherPurpose = 'A recording for another purpose has started, or may have started, in this room; only one recording purpose per room is supported.';

function confirmingConsent(store: ConsentStateStore): ConsentClient {
  return createConsentClient({ store, ledger: {
    source: 'fake-ledger',
    async submitDecision(value) { return { status: 'confirmed', recordId: `record-${value.participantId}-${value.revision}` }; },
  } });
}

test('one recording purpose per room: a controller for a second purpose refuses to start where the first has started recordings', async () => {
  const store = createMemoryConsentStore();
  const consent = confirmingConsent(store);
  const egress = fakeEgress();
  const jobs = createMemoryRecordingJobStore();
  const [audio, video] = ['audio-recording', 'video-recording'].map((purposeId) =>
    createRecordingController({ consent, egress: egress.client, purposeId, output, jobs, decisions: store }));
  await consent.submitDecision(decision({ purposeId: 'audio-recording' }));
  await settled();
  assert.deepEqual(egress.started.map(({ identity }) => identity), ['alice']);

  // Bob accepts the second purpose in the same room.
  await consent.submitDecision(decision({ participantId: 'bob', purposeId: 'video-recording' }));
  await settled();
  assert.deepEqual(egress.started.map(({ identity }) => identity), ['alice'], 'the second purpose starts nothing in this room');
  assert.deepEqual(await video.syncParticipant({ room, participantId: 'bob' }), { room, participantId: 'bob', permitted: true,
    action: 'failed', reason: otherPurpose });

  // In another room the second purpose records as usual.
  await consent.submitDecision(decision({ sessionId: 'other-room', participantId: 'bob', purposeId: 'video-recording' }));
  await settled();
  assert.deepEqual(egress.started.map(({ identity }) => identity), ['alice', 'bob']);
  audio.close();
  video.close();
});

test('unsupported configuration: with two recording purposes in one room, a decline under one stops the participant egress the other started', async () => {
  // A purposeId labels consent; it does not select media tracks, so two purposes may capture the
  // same media. Stops stay fail-safe: a decline stops the participant's egress whoever started it.
  const store = createMemoryConsentStore();
  const consent = confirmingConsent(store);
  const egress = fakeEgress({ startStatus: EgressStatus.EGRESS_ACTIVE });
  const [audio, video] = ['audio-recording', 'video-recording'].map((purposeId) =>
    createRecordingController({ consent, egress: egress.client, purposeId, output, decisions: store }));
  await consent.submitDecision(decision({ purposeId: 'audio-recording' }));
  await settled();
  assert.deepEqual(egress.started.map(({ identity }) => identity), ['alice']);
  await consent.submitDecision(decision({ purposeId: 'video-recording', choice: 'decline' }));
  await settled();
  assert.deepEqual(egress.stopped, ['egress-1']);
  assert.deepEqual(await consent.checkPermission({ sessionId: room, purposeId: 'audio-recording', participantIds: ['alice'] }),
    { permitted: true }, 'the audio purpose still permits capture, yet its recording was stopped');
  audio.close();
  video.close();
});

test('reconcile() still stops what the lists it can read name when another list fails, then rejects naming that list', async () => {
  for (const source of ['current decisions', 'unfinished recording jobs', 'unresolved recording starts']) {
    const jobs = createMemoryRecordingJobStore();
    const run = setup({ startStatus: EgressStatus.EGRESS_ACTIVE }, undefined, jobs);
    await run.consent.submitDecision(decision());
    await settled();
    // The process stops listening before Alice withdraws, so only reconcile() can stop her recording.
    run.recording.close();
    await run.consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));

    // One list cannot be read, for example a table that is missing or not granted yet. Alice's withdrawal
    // and her unfinished job still name her.
    const outage = new Error('Synthetic outage');
    const fail = async (): Promise<never> => { throw outage; };
    const failing: Partial<RecordingControllerOptions> = source === 'current decisions' ? { decisions: { listCurrent: fail } }
      : source === 'unfinished recording jobs' ? { jobs: { ...jobs, listUnfinished: fail } }
      : { jobs: { ...jobs, listUnresolvedStarts: fail } };
    const restarted = createRecordingController({ consent: run.consent, egress: run.egress.client, purposeId: 'recording', output,
      jobs, decisions: run.store, ...failing });
    const error = await restarted.reconcile().then(() => undefined, (rejection: Error) => rejection);
    assert.deepEqual(run.egress.stopped, ['egress-1'], `stopped although the ${source} could not be read`);
    assert.ok(error instanceof Error);
    assert.match(error.message, new RegExp(`could not read the ${source}`));
    assert.equal(error.cause, outage);
    restarted.close();
  }
});

test('reconcile() stops what the other lists name without waiting for start records', async () => {
  const jobs = createMemoryRecordingJobStore();
  const run = setup({ startStatus: EgressStatus.EGRESS_ACTIVE }, undefined, jobs);
  await run.consent.submitDecision(decision());
  await settled();
  run.recording.close();
  await run.consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
  // Reading start records waits, for example on a database lock.
  const slow = deferred<void>();
  const restarted = createRecordingController({ consent: run.consent, egress: run.egress.client, purposeId: 'recording', output,
    decisions: run.store, jobs: { ...jobs, async listUnresolvedStarts(filter) {
      await slow.promise;
      return jobs.listUnresolvedStarts(filter);
    } } });
  const reconciling = restarted.reconcile();
  await delay(50);
  assert.deepEqual(run.egress.stopped, ['egress-1'], 'stopped while start records were still being read');
  slow.resolve();
  assert.deepEqual((await reconciling).results.map(({ participantId, action }) => [participantId, action]), [['alice', 'stopping']]);
  restarted.close();
});

test('when reconcile() cannot read a list, it starts no live acceptance until a later run can', async () => {
  const store = createMemoryConsentStore();
  const { ledger, confirm } = slowReadBack();
  const here = createConsentClient({ store, ledger });
  const elsewhere = createConsentClient({ store, ledger });
  const egress = fakeEgress();
  const jobs = createMemoryRecordingJobStore();
  let outage = true;
  const recording = createRecordingController({ consent: here, egress: egress.client, purposeId: 'recording', output, decisions: store,
    jobs: { ...jobs, async listUnresolvedStarts(filter) {
      if (outage) throw new Error('Synthetic outage');
      return jobs.listUnresolvedStarts(filter);
    } } });
  const submitting = here.submitDecision(decision());
  await recordIdSaved(store);
  // Another instance confirms the receipt, so only reconcile() can start this live acceptance.
  await elsewhere.refreshConfirmation({ sessionId: room, participantId: 'alice', purposeId: 'recording' });
  confirm();
  await submitting;
  await assert.rejects(recording.reconcile(), /could not read the unresolved recording starts/);
  await settled();
  assert.equal(egress.started.length, 0);
  outage = false;
  await recording.reconcile();
  await settled();
  assert.deepEqual(egress.started.map(({ identity }) => identity), ['alice']);
  recording.close();
});

test('a stop still counts an egress the first list showed as ending when the list after the stop cannot be read', async () => {
  const alice = { room, participantId: 'alice' };
  async function twoRecordings() {
    const run = setup({}, undefined, undefined, { startOnConsent: false });
    await run.consent.submitDecision(decision());
    assert.equal((await run.recording.syncParticipant(alice)).action, 'started');
    // Her first recording is still finalizing when her second one starts.
    run.egress.egresses[0].status = EgressStatus.EGRESS_ENDING;
    return run;
  }

  // A withdrawal stops her second recording, which LiveKit aborts at once, and then the list fails.
  const run = await twoRecordings();
  assert.equal((await run.recording.syncParticipant(alice)).action, 'started');
  const list = run.egress.client.listEgress;
  let lists = 0;
  run.egress.client.listEgress = async (filter) => {
    lists += 1;
    if (lists > 1) throw new Error('Synthetic LiveKit outage');
    return list(filter);
  };
  await run.consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
  await settled();
  // The withdrawal's first sync; the second, after its receipt is confirmed, cannot list LiveKit at all.
  assert.deepEqual(run.results.at(-2), { ...alice, permitted: false, action: 'stopping', egressIds: ['egress-2', 'egress-1'] },
    'her first recording is still finalizing, so she is not yet stopped');
  run.recording.close();

  // The same when another instance receives the withdrawal while this one starts her second recording.
  const late = await twoRecordings();
  const start = late.egress.client.startParticipantEgress;
  const lateList = late.egress.client.listEgress;
  let withdrawn = false;
  late.egress.client.startParticipantEgress = async (...args) => {
    const info = await start(...args);
    await late.consent.submitDecision(decision({ choice: 'withdraw', revision: 2 }));
    withdrawn = true;
    return info;
  };
  late.egress.client.listEgress = async (filter) => {
    if (withdrawn) throw new Error('Synthetic LiveKit outage');
    return lateList(filter);
  };
  assert.deepEqual(await late.recording.syncParticipant(alice),
    { ...alice, permitted: false, action: 'stopping', egressIds: ['egress-2', 'egress-1'] });
  late.recording.close();
});

test('two instances never start one participant twice, even when one decides from a list taken before the other started', async () => {
  const jobs = createMemoryRecordingJobStore();
  const first = setup({}, undefined, jobs, { startOnConsent: false });
  await first.consent.submitDecision(decision());
  // The second instance's first list is in transit: LiveKit built it before the first instance started.
  const inTransit = deferred<void>();
  let lists = 0;
  const second = createRecordingController({ consent: first.consent, purposeId: 'recording', output, jobs, startOnConsent: false,
    egress: { ...first.egress.client, async listEgress(filter) {
      const listed = await first.egress.client.listEgress(filter);
      lists += 1;
      if (lists === 1) await inTransit.promise;
      return listed;
    } } });
  const alice = { room, participantId: 'alice' };
  const fromSecond = second.syncParticipant(alice);
  await settled();
  // Meanwhile the first instance saves its start record, LiveKit creates the egress, and the record is resolved.
  assert.deepEqual(await first.recording.syncParticipant(alice), { ...alice, permitted: true, action: 'started', egressId: 'egress-1' });
  inTransit.resolve();
  assert.deepEqual(await fromSecond, { ...alice, permitted: true, action: 'unchanged', egressIds: ['egress-1'] });
  assert.equal(first.egress.started.length, 1, 'LiveKit was asked once');
  // Both records can share one millisecond, and then their order is that of their random IDs.
  const starts = (await jobs.listStarts({ room })).map((start) => [start.outcome, start.outcome === 'started' ? start.egressId : null]);
  assert.deepEqual(starts.sort(), [['not-started', null], ['started', 'egress-1']],
    'the second start record is closed as not started: LiveKit was never asked');
  first.recording.close();
  second.close();
});

test('an automatic start whose outcome stayed unknown and could not be matched is closed as unmatched and never made again', async () => {
  const alice = { room, participantId: 'alice' };
  for (const closer of ['this instance', 'another instance']) {
    const jobs = createMemoryRecordingJobStore();
    // The output names no file, so LiveKit's list cannot show which egress a start created.
    const options = { startGraceMs: 50, output: () => ({}) };
    const run = setup({ startStatus: EgressStatus.EGRESS_FAILED }, undefined, jobs, options);
    // LiveKit creates the egress, which fails at once, as when the participant has left, but its answer is lost.
    const start = run.egress.client.startParticipantEgress;
    run.egress.client.startParticipantEgress = async (...args) => {
      await start(...args);
      throw new Error('Synthetic lost response');
    };
    await run.consent.submitDecision(decision());
    await settled();
    assert.equal(run.results.at(-1)?.action, 'start-unknown');
    await delay(80);
    if (closer === 'another instance') {
      const other = createRecordingController({ consent: run.consent, egress: run.egress.client, purposeId: 'recording', jobs, ...options });
      await other.reconcile();
      other.close();
    }
    await run.recording.reconcile();
    await settled();
    assert.equal(run.egress.started.length, 1, `the automatic start is not made again (closed by ${closer})`);
    assert.deepEqual((await jobs.listStarts({ room })).map(({ outcome }) => outcome), ['unmatched'],
      'it is not claimed as not started: it may have created the egress that ended');
    // It no longer blocks new starts: an explicit sync may start her.
    run.egress.client.startParticipantEgress = start;
    await run.recording.syncParticipant(alice);
    assert.equal(run.egress.started.length, 2);
    run.recording.close();
  }
});

test('a start writing segments or images is matched by their file names, and a stream URL is never saved', async () => {
  const alice = { room, participantId: 'alice' };
  const outputs: [string, (recordingId: string) => EncodedOutputs, (recordingId: string) => string][] = [
    ['segment playlist', (id) => ({
      segments: new SegmentedFileOutput({ filenamePrefix: `recordings/${id}/segment`, playlistName: `recordings/${id}.m3u8` }),
      stream: new StreamOutput({ urls: ['rtmps://stream.invalid/live/synthetic-stream-key'] }),
    }), (id) => `recordings/${id}.m3u8`],
    ['segment prefix', (id) => ({ segments: new SegmentedFileOutput({ filenamePrefix: `recordings/${id}/segment` }) }),
      (id) => `recordings/${id}/segment`],
    ['image prefix', (id) => ({ images: new ImageOutput({ filenamePrefix: `recordings/${id}/frame` }) }), (id) => `recordings/${id}/frame`],
  ];
  for (const [kind, build, path] of outputs) {
    const jobs = createMemoryRecordingJobStore();
    const run = setup({}, undefined, jobs, { startOnConsent: false, output: ({ recordingId }) => build(recordingId) });
    const start = run.egress.client.startParticipantEgress;
    run.egress.client.startParticipantEgress = async (...args) => {
      await start(...args);
      throw new Error('Synthetic lost response');
    };
    await run.consent.submitDecision(decision());
    const unknown = await run.recording.syncParticipant(alice);
    assert.ok(unknown.action === 'start-unknown', kind);
    const requestedPath = path(unknown.recordingId);
    assert.equal((await jobs.listStarts({ room }))[0].requestedPath, requestedPath, kind);
    // LiveKit's list echoes the request, so the next sync finds the egress by that name.
    assert.deepEqual(await run.recording.syncParticipant(alice), { ...alice, permitted: true, action: 'unchanged', egressIds: ['egress-1'] });
    assert.deepEqual((await jobs.listStarts({ room })).map(({ outcome }) => outcome), ['started'], kind);
    assert.equal((await jobs.list({ room }))[0].requestedPath, requestedPath, kind);
    assert.doesNotMatch(JSON.stringify([await jobs.listStarts({ room }), await jobs.list({ room })]), /rtmps|stream-key/, kind);
    run.recording.close();
  }
});

test('one recording purpose per room counts only another purpose\'s starts that reached, or may have reached, LiveKit', async () => {
  const jobs = createMemoryRecordingJobStore();
  const video = (sessionId: string) => ({ room: sessionId, participantId: 'bob', recordingId: randomUUID(), purposeId: 'video-recording',
    requestedPath: 'recordings/video.mp4', requestedAt: new Date().toISOString() });
  // A start for another purpose that never reached LiveKit does not count.
  const never = video(room);
  await jobs.saveStart(never);
  await jobs.resolveStart(never.recordingId, { outcome: 'not-started' });
  const run = setup({}, undefined, jobs, { startOnConsent: false });
  await run.consent.submitDecision(decision());
  assert.equal((await run.recording.syncParticipant({ room, participantId: 'alice' })).action, 'started');

  // One closed without proof either way does.
  const unmatched = video('other-room');
  await jobs.saveStart(unmatched);
  await jobs.resolveStart(unmatched.recordingId, { outcome: 'unmatched' });
  await run.consent.submitDecision(decision({ sessionId: 'other-room' }));
  assert.deepEqual(await run.recording.syncParticipant({ room: 'other-room', participantId: 'alice' }),
    { room: 'other-room', participantId: 'alice', permitted: true, action: 'failed', reason: otherPurpose });
  assert.equal(run.egress.started.length, 1);
  run.recording.close();
});

test('reconcile() reports a start whose outcome is still unknown as start-unknown, not as unchanged', async () => {
  const jobs = createMemoryRecordingJobStore();
  const run = setup({}, undefined, jobs, { startOnConsent: false });
  // The request never reaches LiveKit, but the integration cannot tell that from a lost answer.
  run.egress.client.startParticipantEgress = async () => { throw new Error('Synthetic network failure'); };
  const alice = { room, participantId: 'alice' };
  await run.consent.submitDecision(decision());
  const first = await run.recording.syncParticipant(alice);
  assert.ok(first.action === 'start-unknown');
  assert.deepEqual((await run.recording.reconcile()).results, [{ ...alice, permitted: true, action: 'start-unknown',
    recordingId: first.recordingId, reason: 'An earlier start for this participant has no known outcome yet; nothing new was started.' }]);
  run.recording.close();
});

test('without a job store, a controller forgets a room\'s start records when the room finishes', async () => {
  const run = setup({}, undefined, undefined, { startOnConsent: false });
  run.egress.client.startParticipantEgress = async () => { throw new Error('Synthetic network failure'); };
  await run.consent.submitDecision(decision());
  assert.equal((await run.recording.syncParticipant({ room, participantId: 'alice' })).action, 'start-unknown');
  assert.deepEqual((await run.recording.reconcile()).results.map(({ participantId }) => participantId), ['alice']);
  // LiveKit ends every egress of a room it deletes, so nothing in that room is left to check.
  await run.recording.handleWebhookEvent({ event: 'room_finished', room: { name: room } });
  assert.deepEqual((await run.recording.reconcile()).results, []);
  run.recording.close();
});

test('without a job store, a controller keeps a resolved start record for an hour after its request', async () => {
  const starts = createControllerStartStore();
  const hourAgo = new Date(Date.now() - 3_600_001).toISOString();
  const start = (participantId: string, requestedAt: string) =>
    ({ room, participantId, recordingId: randomUUID(), purposeId: 'recording', requestedAt });
  const resolved = start('alice', hourAgo);
  assert.equal(await starts.saveStart(resolved), true);
  assert.equal(await starts.resolveStart(resolved.recordingId, { outcome: 'not-started' }), true);
  // A start whose outcome is still unknown is kept however old it is.
  assert.equal(await starts.saveStart(start('bob', hourAgo)), true);
  assert.equal(await starts.saveStart(start('carol', new Date().toISOString())), true);
  assert.deepEqual((await starts.listStarts({ room })).map(({ participantId }) => participantId), ['bob', 'carol'],
    'saving a start drops resolved ones requested more than an hour earlier');
  starts.forgetRoom(room);
  assert.deepEqual(await starts.listStarts({ room }), []);
});

test('gives a recording file only for a complete job, preferring the file LiveKit reported', () => {
  const job: RecordingJob = {
    room, participantId: 'alice', egressId: 'EG_file', purposeId: 'recording',
    requestedPath: 'recordings/requested.mp4', status: 'complete', stopRequested: false,
  };
  assert.equal(recordingFile(job), 'recordings/requested.mp4', 'a complete job without a report falls back to the requested path');
  assert.equal(recordingFile({ ...job, storageReference: 'recordings/reported.mp4' }), 'recordings/reported.mp4');
  for (const status of ['starting', 'active', 'ending', 'failed', 'aborted', 'limit_reached', 'unrecognized'] as const) {
    assert.equal(recordingFile({ ...job, status, storageReference: 'recordings/reported.mp4' }), undefined, status);
  }
  const { requestedPath: _, ...nothing } = job;
  assert.equal(recordingFile(nothing), undefined, 'a complete job with no path has no file');
});
