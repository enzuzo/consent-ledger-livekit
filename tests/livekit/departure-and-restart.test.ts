import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { EgressClient, EgressStatus, EncodedFileOutput, RoomServiceClient, type EgressInfo } from 'livekit-server-sdk';
import { createConsentClient, type ConsentDecision, type ConsentLedgerAdapter } from '../../src/index.js';
import {
  createMemoryRecordingJobStore,
  createRecordingController,
  recordingFile,
  type RecordingControllerOptions,
  type RecordingJob,
} from '../../src/livekit/index.js';
import { startFakeLiveKitServer, type FakeLiveKitServer } from '../support/fake-livekit-server.js';
import { backendKinds, type BackendKind, type StorageBackend } from '../support/storage-backends.js';

// Participants who leave a meeting, and a process that restarts, on the persistent
// SQLite stores. Recordings go through the real
// LiveKit client to the local LiveKit stand-in. LiveKit ends a participant egress by itself when its
// participant leaves; the integration learns of it from LiveKit's egress webhooks or, when those are
// missed, from reconcile(). The saved recording jobs are what a restarted process has to go on.
const credentials = { apiKey: 'synthetic-api-key', apiSecret: 'synthetic-api-secret-for-local-tests' };
const room = 'meeting-departures';
const purposeId = 'meeting-recording';

function decision(participantId: string, revision: number, choice: ConsentDecision['choice']): ConsentDecision {
  return { sessionId: room, participantId, purposeId, noticeVersion: 'recording-notice-1', revision, choice };
}

// Every receipt is confirmed at once: these tests are about recordings, not receipts.
const ledger: ConsentLedgerAdapter = {
  source: 'fake-ledger',
  async submitDecision() {
    return { status: 'confirmed', recordId: randomUUID() };
  },
};

const output: RecordingControllerOptions['output'] = ({ recordingId }) =>
  ({ file: new EncodedFileOutput({ filepath: `recordings/${recordingId}.mp4` }) });

async function eventually(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail(`Timed out waiting for ${what}.`);
}

type World = { backend: StorageBackend; livekit: FakeLiveKitServer; egress: EgressClient };

async function world(kind: BackendKind): Promise<World> {
  const backend = await kind.open();
  const livekit = await startFakeLiveKitServer(credentials);
  await new RoomServiceClient(livekit.url, credentials.apiKey, credentials.apiSecret).createRoom({ name: room });
  return { backend, livekit, egress: new EgressClient(livekit.url, credentials.apiKey, credentials.apiSecret) };
}

// One application process. Its stores use the backend's current connection, so after reopen() a new
// process knows only what the database kept.
function instance({ backend, egress }: World) {
  const store = backend.consentStore();
  const jobs = backend.jobStore();
  const consent = createConsentClient({ ledger, store });
  const recording = createRecordingController({ consent, egress, purposeId, output, jobs, decisions: store });
  return { store, jobs, consent, recording };
}

// LiveKit's own report on one egress, as its egress webhooks carry it.
async function report(egress: EgressClient, egressId: string): Promise<EgressInfo> {
  const [info] = await egress.listEgress({ egressId });
  assert.ok(info, `LiveKit lists ${egressId}`);
  return info;
}

async function status(egress: EgressClient, egressId: string): Promise<EgressStatus | undefined> {
  return (await egress.listEgress({ roomName: room })).find((info) => info.egressId === egressId)?.status;
}

const jobOf = (jobs: RecordingJob[], participantId: string): RecordingJob => {
  const job = jobs.find((candidate) => candidate.participantId === participantId);
  assert.ok(job, `a recording job for ${participantId}`);
  return job;
};

for (const kind of backendKinds) {
  test(`a participant who leaves: LiveKit ends their recording by itself, participant_left needs nothing, egress_ended records the file, and on their return they are recorded again in a new file (${kind.name})`, async () => {
    const state = await world(kind);
    const app = instance(state);
    try {
      state.livekit.join(room, 'alice');
      assert.equal((await app.consent.submitDecision(decision('alice', 1, 'accept'))).confirmation.status, 'confirmed');
      await eventually(async () => (await app.jobs.list({ room })).length === 1, 'her recording to start');
      const [first] = await app.jobs.list({ room });
      await eventually(async () => (await status(state.egress, first.egressId)) === EgressStatus.EGRESS_ACTIVE, 'her recording to capture');
      await app.recording.handleWebhookEvent({ event: 'egress_updated', egressInfo: await report(state.egress, first.egressId) });
      assert.equal((await app.jobs.list({ room }))[0].status, 'active');

      // Alice closes the page. LiveKit stops her participant egress; the integration asks LiveKit for nothing.
      state.livekit.leave(room, 'alice');
      const callsAtLeave = state.livekit.calls.length;
      assert.equal(await app.recording.handleWebhookEvent({
        event: 'participant_left', room: { name: room }, participant: { identity: 'alice' },
      }), undefined);
      assert.deepEqual(state.livekit.calls.slice(callsAtLeave), [], 'a participant_left webhook makes no LiveKit call');
      await eventually(async () => (await status(state.egress, first.egressId)) === EgressStatus.EGRESS_COMPLETE, 'LiveKit to finish her file');
      assert.ok(!state.livekit.calls.includes('Egress/StopEgress'), 'the integration never asked LiveKit to stop it');

      // LiveKit's egress_ended webhook reports the finished file.
      await app.recording.handleWebhookEvent({ event: 'egress_ended', egressInfo: await report(state.egress, first.egressId) });
      const [ended] = await app.jobs.list({ room });
      assert.equal(ended.status, 'complete');
      assert.equal(recordingFile(ended), first.requestedPath);
      assert.deepEqual(await app.jobs.listUnfinished({ purposeId }), []);
      // Leaving is not withdrawing: her decision for this meeting stands.
      assert.equal((await app.consent.checkPermission({ sessionId: room, purposeId, participantIds: ['alice'] })).permitted, true);

      // She comes back. LiveKit's participant_joined webhook starts a new recording, in a new file.
      state.livekit.join(room, 'alice');
      const rejoined = await app.recording.handleWebhookEvent({
        event: 'participant_joined', room: { name: room }, participant: { identity: 'alice' },
      });
      assert.equal(rejoined?.action, 'started');
      const jobs = await app.jobs.list({ room, participantId: 'alice' });
      assert.equal(jobs.length, 2);
      assert.ok(rejoined?.action === 'started' && jobs.some((job) => job.egressId === rejoined.egressId));
      assert.notEqual(jobs[0].requestedPath, jobs[1].requestedPath, 'the second recording never replaces the first file');
    } finally {
      app.recording.close();
      await Promise.allSettled([state.backend.close(), state.livekit.close()]);
    }
  });

  test(`after a restart, the saved jobs tell the new process what was recording: reconcile() records a recording LiveKit ended while no process ran, and the new process stops the one still running (${kind.name})`, async () => {
    const state = await world(kind);
    const first = instance(state);
    let second: ReturnType<typeof instance> | undefined;
    try {
      state.livekit.join(room, 'alice');
      state.livekit.join(room, 'bob');
      await first.consent.submitDecision(decision('alice', 1, 'accept'));
      await first.consent.submitDecision(decision('bob', 1, 'accept'));
      await eventually(async () => (await first.jobs.list({ room })).length === 2 &&
        (await first.jobs.listUnresolvedStarts()).length === 0, 'both recordings to start');
      const started = await first.jobs.list({ room });
      const alice = jobOf(started, 'alice');
      const bob = jobOf(started, 'bob');
      await eventually(async () => (await status(state.egress, alice.egressId)) === EgressStatus.EGRESS_ACTIVE &&
        (await status(state.egress, bob.egressId)) === EgressStatus.EGRESS_ACTIVE, 'both recordings to capture');

      // The process goes down: nothing in its memory survives, and its database connection closes.
      first.recording.close();
      await state.backend.reopen();
      // Meanwhile Alice leaves. LiveKit ends her recording, and its webhooks reach no one.
      state.livekit.leave(room, 'alice');
      await eventually(async () => (await status(state.egress, alice.egressId)) === EgressStatus.EGRESS_COMPLETE, 'LiveKit to finish her file');

      // Without the saved jobs a new process cannot tell that anything was recording: with both
      // decisions still permitted, recovery has nothing to check, and Bob's recording runs unwatched.
      const decisions = state.backend.consentStore();
      const forgetful = createRecordingController({
        consent: createConsentClient({ ledger, store: decisions }), egress: state.egress, purposeId, output,
        jobs: createMemoryRecordingJobStore(), decisions,
      });
      assert.deepEqual(await forgetful.reconcile(), { results: [], unresolved: [] });
      forgetful.close();

      // With the job store on the same database, the new process finds both recordings.
      second = instance(state);
      assert.deepEqual((await second.jobs.listUnfinished({ purposeId })).map((job) => job.participantId).sort(), ['alice', 'bob']);
      const recovered = await second.recording.reconcile();
      assert.deepEqual(recovered.results.map((result) => [result.participantId, result.action]).sort(),
        [['alice', 'unchanged'], ['bob', 'unchanged']]);
      assert.deepEqual(recovered.unresolved, []);
      const after = await second.jobs.list({ room });
      assert.equal(jobOf(after, 'alice').status, 'complete', 'her recording ended while no process was running');
      assert.equal(recordingFile(jobOf(after, 'alice')), alice.requestedPath, 'and its file is known');
      assert.equal(jobOf(after, 'bob').status, 'active');
      assert.deepEqual((await second.jobs.listUnfinished({ purposeId })).map((job) => job.participantId), ['bob']);
      assert.equal(state.livekit.egresses.length, 2, 'recovery started nothing');

      // Bob withdraws through the new process, which stops a recording it did not start.
      await second.consent.submitDecision(decision('bob', 2, 'withdraw'));
      await eventually(async () => (await status(state.egress, bob.egressId)) === EgressStatus.EGRESS_COMPLETE, 'his recording to finish');
      assert.equal(jobOf(await second.jobs.list({ room }), 'bob').stopRequested, true);
    } finally {
      first.recording.close();
      second?.recording.close();
      await Promise.allSettled([state.backend.close(), state.livekit.close()]);
    }
  });
}
