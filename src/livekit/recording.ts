import { randomUUID } from 'node:crypto';
import {
  EgressStatus,
  type EgressInfo,
  type EncodedOutputs,
  type ListEgressOptions,
  type ParticipantEgressOptions,
} from 'livekit-server-sdk';
import type { ConsentSubmission } from '../consent/model.js';
import { blockReason } from '../consent/policy.js';
import type { ConsentClient } from '../consent/service.js';
import type { CurrentDecisionSource } from '../consent/store.js';
import {
  createControllerStartStore,
  type RecordingJob,
  type RecordingJobStatus,
  type RecordingJobStore,
  type RecordingStart,
  type RecordingStartResolution,
  type RecordingStartStore,
  type RecordingTarget,
} from './jobs.js';

/** The part of livekit-server-sdk's EgressClient this controller uses. */
export interface ParticipantEgressClient {
  startParticipantEgress(
    roomName: string,
    identity: string,
    output: EncodedOutputs,
    opts?: ParticipantEgressOptions,
  ): Promise<EgressInfo>;
  stopEgress(egressId: string): Promise<EgressInfo>;
  listEgress(options?: ListEgressOptions): Promise<EgressInfo[]>;
}

export type RecordingSyncResult = RecordingTarget & {
  /** Whether current consent permits capture for this participant. */
  permitted: boolean;
} & (
  /** LiveKit accepted the start request; media may not be flowing yet. */
  | { action: 'started'; egressId: string }
  /**
   * LiveKit's answer to a start request was lost, or an earlier start for this participant is
   * still unresolved: the recording may be running. Its start record stays requested, and no new
   * start is made for the participant, until LiveKit's egress list shows its egress or the grace
   * period ends. A sync that finds nothing recording the participant and starts nothing answers
   * this, rather than unchanged, while such a start is unresolved.
   */
  | { action: 'start-unknown'; recordingId: string; reason: string }
  /**
   * LiveKit accepted the stop, and at least one affected egress is ending: it is still finalizing.
   * Lists every affected egress: those stopped, and any other the new list shows as not finished.
   */
  | { action: 'stopping'; egressIds: string[] }
  /** LiveKit reports every affected egress as finished: complete, failed, aborted, or limit reached. */
  | { action: 'stopped'; egressIds: string[] }
  | { action: 'unchanged'; egressIds: string[] }
  | { action: 'failed'; reason: string }
);

/** What output() receives for each recording. */
export type RecordingOutputTarget = RecordingTarget & {
  /** A new random ID for each recording. Build the file name from it rather than from the room or participant. */
  recordingId: string;
};

export type RecordingReconcileReport = {
  /**
   * One result for each participant whose current decision blocks capture, who has an unfinished
   * job, or who has a start with an unknown outcome; then one for each live acceptance whose
   * confirmed receipt it acted on (see reconcile()). A participant can appear twice. A participant
   * whom nothing records while a start of theirs still has an unknown outcome is reported as
   * start-unknown with that start's recordingId, not as unchanged.
   */
  results: RecordingSyncResult[];
  /**
   * Current decisions whose Ledger receipt only an operator can resolve: unknown, failed,
   * or pending without a record ID (its write may not have reached Ledger). Never sent again.
   */
  unresolved: ConsentSubmission[];
};

/** Fields read from livekit-server-sdk's WebhookEvent. Verify events with WebhookReceiver first. */
export type RecordingWebhookEvent = {
  event: string;
  room?: { name: string };
  participant?: { identity: string };
  egressInfo?: EgressInfo;
};

export type RecordingControllerOptions = {
  consent: ConsentClient;
  egress: ParticipantEgressClient;
  /**
   * The consent purpose this controller records for. It labels consent; it does not select
   * media tracks. One recording purpose per room is supported: a controller refuses to start
   * in a room where start records show that a recording for another purpose started or may
   * have started (a start record that is requested, started, or unmatched; one that never
   * reached LiveKit does not count). The refusal works only when every controller shares one
   * job store, and two purposes' first starts in a room at the same moment can both pass it.
   */
  purposeId: string;
  /**
   * Where to write each recording. Build a unique file name from `recordingId` and keep
   * participant identities out of it: the job store links each file to its participant.
   * The file name (a file's filepath, a segment output's playlistName or else filenamePrefix,
   * or an image output's filenamePrefix) also identifies a start whose answer was lost in
   * LiveKit's egress list; stream URLs are never saved or compared. A start whose output has
   * none of these cannot be identified there.
   * LiveKit Cloud requires an upload destination (s3, gcp, azure, or aliOSS) on the output.
   */
  output: (target: RecordingOutputTarget) => EncodedOutputs;
  egressOptions?: ParticipantEgressOptions;
  /** Receives the result of each sync started by a consent change. */
  onSync?: (result: RecordingSyncResult) => void;
  /** False disables automatic starts from consent notifications. Stops still run.
   * Explicit syncParticipant() can start after the host authorizes the operation. */
  startOnConsent?: boolean;
  /**
   * Saves each participant egress (its ID, storage reference, status, and whether
   * the integration asked it to stop) so unfinished work can be found after a restart, and a
   * start record before each start. Without it, start records are kept in this process
   * only: they are lost on restart and not shared with other instances, and a room's records
   * are dropped when it finishes and a resolved start an hour after its request. Long-running
   * hosts should pass a job store.
   */
  jobs?: RecordingJobStore;
  /** Lists current decisions for reconcile(), for example the SQLite consent store. */
  decisions?: CurrentDecisionSource;
  /**
   * How long a start whose outcome is unknown may take to appear in LiveKit's egress list
   * before it counts as not started; until then no new start is made for that participant.
   * The default is 120000 ms. It must exceed the time from saving a start record to LiveKit's
   * answer: the save (up to 2 s), a consent read, and two egress requests (the list taken just
   * before the start, then the start), each with failover. With livekit-server-sdk 2.19.1
   * defaults on LiveKit Cloud one request can take about 33 s (three attempts of 10 s, backoff,
   * and up to 2 s to discover regions), so about 70 s in all. If you raise the client's
   * requestTimeout, keep this above twice its time for one request plus a few seconds. Each
   * start record's requestedAt comes from the clock of the instance that saved it, so instances
   * sharing a job store need agreeing clocks (for example through NTP): a skew larger than the
   * slack between this period and that time can lead to a duplicate start. Shorten it only in tests.
   */
  startGraceMs?: number;
};

export interface RecordingController {
  /**
   * Checks one participant against consent: stops their recording when it is no longer permitted,
   * and starts one when it is permitted and nothing records them. With `{ start: false }` it only
   * checks and stops, for callers that decide separately who should be recorded (for example,
   * only participants who are in the room).
   */
  syncParticipant(target: RecordingTarget, options?: { start?: boolean }): Promise<RecordingSyncResult>;
  handleWebhookEvent(event: RecordingWebhookEvent): Promise<RecordingSyncResult | undefined>;
  /**
   * Finishes work that a restart, a missed event, or a failed call left behind. Run it
   * at startup and on an interval. It first stops recordings that current decisions do
   * not permit and checks unfinished jobs and starts whose outcome is unknown, then reads
   * pending Ledger receipts again. It never sends a decision to Ledger again, and it never
   * starts a recording except one that a live acceptance in this process already asked
   * for: an acceptance this controller saw become current, whose receipt is now confirmed
   * however that happened, which is still current, and which is not recording yet.
   * If current decisions, unfinished jobs, or unresolved start records cannot be read, it still
   * checks the participants the other lists name, then rejects with an error that names what
   * it could not read (the original error is its cause), without reading receipts again or
   * starting anything.
   */
  reconcile(): Promise<RecordingReconcileReport>;
  close(): void;
}

type EgressState = 'capturing' | 'ending' | 'finished' | 'unrecognized';

// When a sync may start a permitted participant who is not recording: never (recovery), on an
// explicit request, or only while a live acceptance still asks for it (an automatic start).
type StartPolicy = 'never' | 'explicit' | 'desired';

// A live acceptance this controller starts once its receipt is confirmed. `attempt` is a start
// made for the participant while it was wanted, whose outcome was unknown when last seen.
type DesiredStart = { target: RecordingTarget; submissionId: string; attempt?: string };

// Every known EgressStatus is listed. A status this integration does not recognize is
// never treated as stopped: the egress may still be capturing.
function egressState(status: EgressStatus): EgressState {
  switch (status) {
    case EgressStatus.EGRESS_STARTING:
    case EgressStatus.EGRESS_ACTIVE:
      return 'capturing';
    case EgressStatus.EGRESS_ENDING:
      return 'ending';
    case EgressStatus.EGRESS_COMPLETE:
    case EgressStatus.EGRESS_FAILED:
    case EgressStatus.EGRESS_ABORTED:
    case EgressStatus.EGRESS_LIMIT_REACHED:
      return 'finished';
    default:
      return 'unrecognized';
  }
}

function mayCapture(state: EgressState): boolean {
  return state === 'capturing' || state === 'unrecognized';
}

// Egress statuses only move forward, so the furthest report is the latest one.
const PROGRESS: Record<EgressState, number> = { capturing: 0, unrecognized: 0, ending: 1, finished: 2 };

const EGRESS_EVENTS = new Set(['egress_started', 'egress_updated', 'egress_ended']);

// The longest a sync waits for job bookkeeping before it starts or stops recording anyway.
const JOB_SAVE_WAIT_MS = 500;
// The longest a start waits for its start records. Without them, nothing is started.
const START_RECORD_WAIT_MS = 2_000;
// LiveKit's server SDK waits up to 10 s for each request and may repeat it in other regions.
const START_GRACE_MS = 120_000;
// How many participants reconcile() checks at once.
const RECONCILE_CONCURRENCY = 4;

const JOB_STORE_METHODS = [
  'save', 'listUnfinished', 'saveStart', 'resolveStart', 'listUnresolvedStarts', 'listStarts',
] as const satisfies readonly (keyof RecordingJobStore)[];

const EARLIER_START_UNKNOWN = 'An earlier start for this participant has no known outcome yet; nothing new was started.';
const OTHER_PURPOSE = 'A recording for another purpose has started, or may have started, in this room; only one recording purpose per room is supported.';

async function inBatches<T, R>(items: T[], task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(RECONCILE_CONCURRENCY, items.length) }, worker));
  return results;
}

// A receipt that reading Ledger again cannot settle.
function unresolved(submission: ConsentSubmission): boolean {
  const { confirmation } = submission;
  return confirmation.status === 'unknown' || confirmation.status === 'failed' ||
    (confirmation.status === 'pending' && confirmation.recordId === undefined);
}

// Bookkeeping nothing waits on for long: its result, or undefined when it fails or takes too long.
async function briefly<T>(task: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task.catch(() => undefined),
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), JOB_SAVE_WAIT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Bookkeeping a start depends on: it rejects when the task fails or takes too long.
async function within<T>(task: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Start record bookkeeping timed out.')), START_RECORD_WAIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function isNonblankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function targetKey(target: RecordingTarget): string {
  return JSON.stringify([target.room, target.participantId]);
}

function jobStatus(status: EgressStatus | undefined): RecordingJobStatus {
  switch (status) {
    case EgressStatus.EGRESS_STARTING: return 'starting';
    case EgressStatus.EGRESS_ACTIVE: return 'active';
    case EgressStatus.EGRESS_ENDING: return 'ending';
    case EgressStatus.EGRESS_COMPLETE: return 'complete';
    case EgressStatus.EGRESS_FAILED: return 'failed';
    case EgressStatus.EGRESS_ABORTED: return 'aborted';
    case EgressStatus.EGRESS_LIMIT_REACHED: return 'limit_reached';
    default: return 'unrecognized';
  }
}

// The participant an egress records, if it is a participant egress.
function participantOf(info: EgressInfo | undefined): RecordingTarget | undefined {
  if (info?.request?.case !== 'participant') return undefined;
  const room = info.roomName || info.request.value.roomName;
  const participantId = info.request.value.identity;
  return isNonblankString(room) && isNonblankString(participantId) ? { room, participantId } : undefined;
}

// The file name an output asks LiveKit to write: its file path, else its segment playlist name or
// filename prefix, else its image filename prefix. Never a stream URL, which can carry a stream key.
function outputPath(
  file: { filepath?: string } | undefined,
  segments: { playlistName?: string; filenamePrefix?: string } | undefined,
  images: { filenamePrefix?: string } | undefined,
): string | undefined {
  return [file?.filepath, segments?.playlistName, segments?.filenamePrefix, images?.filenamePrefix].find(isNonblankString);
}

// The file name an egress was asked to write, as LiveKit echoes its request, else as requested.
// Never copy the output itself: it carries the upload credentials.
function requestedPathOf(info: EgressInfo, output?: EncodedOutputs): string | undefined {
  const request = info.request?.case === 'participant' ? info.request.value : undefined;
  return outputPath(request?.fileOutputs?.[0], request?.segmentOutputs?.[0], request?.imageOutputs?.[0]) ??
    outputPath(output?.file, output?.segments, output?.images);
}

/**
 * Selects participant egress according to the latest checked consent. Track selection
 * is not acoustic isolation, and start/stop are remote operations. Withdrawal
 * also stops any room-composite egress in the room, because that would capture
 * everyone. Track, track-composite, and web egress started elsewhere are not managed.
 * Each start is saved as a start record before LiveKit is asked, so a start whose
 * answer is lost is reported as start-unknown, found again in LiveKit's egress list,
 * and never repeated meanwhile. Stop results distinguish stopping (LiveKit is
 * finalizing) from stopped (finished).
 */
export function createRecordingController(options: RecordingControllerOptions): RecordingController {
  const { consent, egress, purposeId, output, egressOptions, onSync, jobs, decisions } = options ?? {};
  const startGraceMs = options?.startGraceMs ?? START_GRACE_MS;
  if (!consent || typeof consent.checkPermission !== 'function' || typeof consent.subscribe !== 'function' ||
      typeof consent.getCurrentDecision !== 'function' ||
      !egress || typeof egress.startParticipantEgress !== 'function' ||
      typeof egress.stopEgress !== 'function' || typeof egress.listEgress !== 'function' ||
      !isNonblankString(purposeId) || typeof output !== 'function' ||
      (onSync !== undefined && typeof onSync !== 'function') ||
      (options.startOnConsent !== undefined && typeof options.startOnConsent !== 'boolean') ||
      !Number.isSafeInteger(startGraceMs) || startGraceMs < 1 || startGraceMs > 86_400_000 ||
      (jobs !== undefined && JOB_STORE_METHODS.some((name) => typeof jobs?.[name] !== 'function')) ||
      (decisions !== undefined && typeof decisions?.listCurrent !== 'function')) {
    throw new TypeError('Recording controller requires consent, egress, purposeId, and output.');
  }

  const queues = new Map<string, Promise<unknown>>();
  // Start records are shared through the job store. Without one they stay in this process, in a
  // store that forgets finished rooms and old resolved starts.
  const ownStarts = createControllerStartStore();
  const startStore: RecordingStartStore = jobs ?? ownStarts;
  // For each participant, the live acceptance this controller starts once its receipt is
  // confirmed. It is cleared when LiveKit acknowledges a start for them or they are found recording.
  const desired = new Map<string, DesiredStart>();

  function jobFor(target: RecordingTarget, info: EgressInfo, stopRequested: boolean, requested?: EncodedOutputs): RecordingJob {
    const requestedPath = requestedPathOf(info, requested);
    // LiveKit can report a single file in the result oneof rather than fileResults.
    const storageReference = [
      info.fileResults?.[0]?.filename,
      info.result?.case === 'file' ? info.result.value.filename : undefined,
    ].find(isNonblankString);
    return {
      ...target,
      egressId: info.egressId,
      purposeId,
      ...(requestedPath === undefined ? {} : { requestedPath }),
      ...(storageReference === undefined ? {} : { storageReference }),
      status: jobStatus(info.status),
      stopRequested,
    };
  }

  // Saves what LiveKit reported about this participant's egress. Bookkeeping never
  // blocks stopping: a save that fails is repeated by a later sync, and a slow one is
  // waited for only briefly.
  async function saveJobs(target: RecordingTarget, reports: (EgressInfo | undefined)[], stopping: Set<string>): Promise<void> {
    if (!jobs) return;
    const own = reports.filter((info): info is EgressInfo => isNonblankString(info?.egressId) &&
      participantOf(info)?.room === target.room && participantOf(info)?.participantId === target.participantId);
    if (own.length === 0) return;
    await briefly(Promise.all(own.map((info) => jobs.save(jobFor(target, info, stopping.has(info.egressId))))));
  }

  // A start made while a live acceptance wanted one answers it, unless LiveKit is found never to
  // have made it. One closed unmatched, whose outcome stayed unknown, is not made again automatically.
  function settleDesired(target: RecordingTarget, records: RecordingStart[]): void {
    const key = targetKey(target);
    const wanted = desired.get(key);
    if (wanted?.attempt === undefined) return;
    const outcome = records.find((record) => record.recordingId === wanted.attempt)?.outcome;
    if (outcome === 'requested') return;
    if (outcome === 'not-started') desired.set(key, { target: wanted.target, submissionId: wanted.submissionId });
    else desired.delete(key);
  }

  // Matches this participant's requested starts to the egress LiveKit lists for them, and
  // returns those whose outcome is still unknown. A start is matched by its requested file
  // name, which LiveKit's list echoes; one not listed by the end of its grace period was not
  // started. One without a file name cannot be told apart from other recordings of the
  // participant, so it is never matched: once its grace period is over and none of the
  // participant's egress is capturing or finishing, it is closed as unmatched, which claims
  // neither outcome.
  async function unresolvedStarts(target: RecordingTarget, relevant: EgressInfo[], records: RecordingStart[]): Promise<RecordingStart[]> {
    const listed = relevant.filter((info) => participantOf(info)?.participantId === target.participantId);
    const finishing = listed.some((info) => egressState(info.status) !== 'finished');
    const remaining: RecordingStart[] = [];
    const resolving: Promise<void>[] = [];
    const failed = new Set<string>();
    const latest = records.map((record): RecordingStart => {
      if (record.outcome !== 'requested' || record.participantId !== target.participantId) return record;
      const match = record.requestedPath === undefined
        ? undefined
        : listed.find((info) => requestedPathOf(info) === record.requestedPath);
      const graceOver = Date.now() - Date.parse(record.requestedAt) >= startGraceMs;
      const resolution: RecordingStartResolution | undefined = match ? { outcome: 'started', egressId: match.egressId }
        : graceOver && record.requestedPath !== undefined ? { outcome: 'not-started' }
        : graceOver && !finishing ? { outcome: 'unmatched' }
        : undefined;
      if (!resolution) {
        remaining.push(record);
        return record;
      }
      // A start LiveKit made is not started again, even when its egress has ended.
      if (match) desired.delete(targetKey(target));
      resolving.push(startStore.resolveStart(record.recordingId, resolution).then(() => {}, () => { failed.add(record.recordingId); }));
      const { outcome: _, ...intent } = record;
      return { ...intent, ...resolution };
    });
    await Promise.all(resolving);
    // A write that fails leaves the start requested: it is still reported, and a later sync resolves it.
    const kept = records.filter((record) => failed.has(record.recordingId));
    settleDesired(target, latest.map((record) => kept.find((original) => original.recordingId === record.recordingId) ?? record));
    return [...remaining, ...kept];
  }

  // Run syncs for one participant in order so concurrent events cannot start twice.
  function serialized<T>(key: string, task: () => Promise<T>): Promise<T> {
    const run = (queues.get(key) ?? Promise.resolve()).then(task, task);
    const settled = run.then(() => {}, () => {});
    queues.set(key, settled);
    void settled.then(() => { if (queues.get(key) === settled) queues.delete(key); });
    return run;
  }

  // Egress that captures this participant: their participant egress and any room composite.
  // Lists every status, not only active ones, so each status is classified here.
  async function relevantEgress(target: RecordingTarget): Promise<EgressInfo[]> {
    const listed = await egress.listEgress({ roomName: target.room });
    return listed.filter((info) => info.roomName === target.room && (info.request.case === 'roomComposite' ||
      (info.request.case === 'participant' && info.request.value.identity === target.participantId)));
  }

  // Asks LiveKit to stop these egress, then reports on every affected egress: those asked to stop,
  // and any other that the list the stop was decided from (`before`) or the new list shows as not
  // finished, such as one that started meanwhile or an earlier stop still finalizing.
  async function stopAll(target: RecordingTarget, permitted: boolean, egressIds: string[], before: EgressInfo[]): Promise<RecordingSyncResult> {
    const stops = await Promise.allSettled(egressIds.map((egressId) => egress.stopEgress(egressId)));
    let relisted: EgressInfo[] = [];
    try {
      relisted = await relevantEgress(target);
    } catch {
      // Then only the stop responses and the earlier list can show the result.
    }
    // Each report is saved; the job store keeps whichever is furthest along.
    const responses = stops.map((stop, index) =>
      stop.status === 'fulfilled' && stop.value?.egressId === egressIds[index] ? stop.value : undefined);
    await saveJobs(target, [...responses, ...relisted], new Set(egressIds));

    // The stop responses and both lists are LiveKit's reports, and a list can lag behind a stop,
    // so each egress counts as far along as any report shows. An egress asked to stop counts only
    // reports made after the request; any other also counts the earlier list, so one still
    // finalizing is not lost when the new list cannot be read.
    const reports = new Map<string, EgressState[]>(egressIds.map((egressId) => [egressId, []]));
    const report = (info: EgressInfo) => reports.set(info.egressId, [...(reports.get(info.egressId) ?? []), egressState(info.status)]);
    for (const response of responses) if (response && typeof response.status === 'number') report(response);
    for (const info of [...relisted, ...before.filter((info) => !egressIds.includes(info.egressId))]) report(info);
    const furthest = (states: EgressState[]): EgressState | undefined =>
      // Unknown evidence must not be hidden by an apparently final second report.
      states.includes('unrecognized') ? 'unrecognized' : states.reduce<EgressState | undefined>(
        (far, state) => (far === undefined || PROGRESS[state] > PROGRESS[far] ? state : far),
        undefined,
      );
    const counted = [...reports]
      .map(([egressId, states]) => ({ egressId, state: furthest(states) }))
      .filter(({ egressId, state }) => egressIds.includes(egressId) || state !== 'finished');
    const reported = counted.map(({ state }) => state);
    const affected = counted.map(({ egressId }) => egressId);

    const failed = (reason: string): RecordingSyncResult => ({ ...target, permitted, action: 'failed', reason });
    const capturing = reported.filter((state) => state === 'capturing').length;
    if (capturing > 0) return failed(`LiveKit still reports ${capturing} capturing egress after stop.`);
    const unrecognized = reported.filter((state) => state === 'unrecognized').length;
    if (unrecognized > 0) return failed(`LiveKit reports ${unrecognized} egress with an unrecognized status after stop.`);
    if (reported.includes(undefined)) return failed('Could not verify that LiveKit egress stopped.');
    return reported.every((state) => state === 'finished')
      ? { ...target, permitted, action: 'stopped', egressIds: affected }
      : { ...target, permitted, action: 'stopping', egressIds: affected };
  }

  async function isPermitted(target: RecordingTarget): Promise<boolean> {
    try {
      const permission = await consent.checkPermission({
        sessionId: target.room,
        purposeId,
        participantIds: [target.participantId],
      });
      return permission.permitted;
    } catch {
      // Unreadable consent is handled as no permission.
      return false;
    }
  }

  // A start waits for its start record, unlike stops: LiveKit is asked only once the record
  // is saved, so a start whose answer is lost can always be found again.
  async function startRecording(target: RecordingTarget, relevant: EgressInfo[], policy: StartPolicy): Promise<RecordingSyncResult> {
    const permitted = true;
    const key = targetKey(target);
    const failed = (reason: string): RecordingSyncResult => ({ ...target, permitted, action: 'failed', reason });
    const unknown = (recordingId: string, reason: string): RecordingSyncResult =>
      ({ ...target, permitted, action: 'start-unknown', recordingId, reason });
    // LiveKit may have made this start, so it answers a live acceptance that wants one, unless it
    // turns out not to have been made.
    const askedUnknown = (recordingId: string, reason: string): RecordingSyncResult => {
      const wanted = desired.get(key);
      if (wanted) desired.set(key, { ...wanted, attempt: recordingId });
      return unknown(recordingId, reason);
    };

    let earlier: RecordingStart | undefined;
    try {
      const records = await within(startStore.listStarts({ room: target.room }));
      // Only the starting controller writes start records, so they show which purpose records in this
      // room. A start that never reached LiveKit does not count.
      if (records.some((record) => record.purposeId !== purposeId && record.outcome !== 'not-started')) {
        return failed(OTHER_PURPOSE);
      }
      [earlier] = await within(unresolvedStarts(target, relevant, records));
    } catch {
      return failed('Could not check recording start records; nothing was started.');
    }
    if (earlier) return unknown(earlier.recordingId, EARLIER_START_UNKNOWN);
    // An automatic start already made, for example one whose answer was lost and whose egress has
    // since ended, is not made again.
    if (policy === 'desired' && !desired.has(key)) {
      return { ...target, permitted, action: 'unchanged', egressIds: [] };
    }

    const recordingId = randomUUID();
    const requested = output({ ...target, recordingId });
    const requestedPath = outputPath(requested?.file, requested?.segments, requested?.images);
    const saving = startStore.saveStart({
      ...target, recordingId, purposeId,
      ...(requestedPath === undefined ? {} : { requestedPath }),
      requestedAt: new Date().toISOString(),
    });
    let saved: boolean;
    try {
      saved = await within(saving);
    } catch {
      // A save that completes after this gave up records a start that was never requested.
      void saving.then((stored) => stored && startStore.resolveStart(recordingId, { outcome: 'not-started' })).catch(() => {});
      return failed('Could not save the recording start record; nothing was started.');
    }
    if (!saved) {
      // Another instance saved a start for this participant meanwhile.
      const latest = await within(startStore.listStarts(target)).catch(() => []);
      const other = latest.find((record) => record.outcome === 'requested');
      return other ? unknown(other.recordingId, EARLIER_START_UNKNOWN) : failed('Another start for this participant was in progress; nothing was started.');
    }

    // This start is now the participant's only requested one. Another instance's start that finished
    // meanwhile created its egress before resolving its record, so listing again shows that egress
    // even when the list this sync began with did not.
    let listedNow: EgressInfo[];
    try {
      listedNow = await relevantEgress(target);
    } catch {
      await briefly(startStore.resolveStart(recordingId, { outcome: 'not-started' }));
      return failed('Could not list LiveKit egress; nothing was started.');
    }
    const recording = listedNow
      .filter((info) => info.request.case === 'participant' && mayCapture(egressState(info.status)))
      .map((info) => info.egressId);
    if (recording.length > 0) {
      desired.delete(key);
      // LiveKit was never asked, so this start was definitely not made.
      await Promise.all([briefly(startStore.resolveStart(recordingId, { outcome: 'not-started' })), saveJobs(target, listedNow, new Set())]);
      return { ...target, permitted, action: 'unchanged', egressIds: recording };
    }

    // Listing and storage can take time. Recheck before the external start,
    // not only before listing and after capture has already begun.
    if (!(await isPermitted(target))) {
      await briefly(startStore.resolveStart(recordingId, { outcome: 'not-started' }));
      return sync(target, 'never');
    }
    let started: EgressInfo;
    try {
      started = await egress.startParticipantEgress(target.room, target.participantId, requested, egressOptions);
    } catch {
      // LiveKit may have started it and only its answer was lost. The start record stays requested.
      return askedUnknown(recordingId, 'LiveKit did not answer the start request; the recording may have started.');
    }
    if (!isNonblankString(started?.egressId)) {
      return askedUnknown(recordingId, 'LiveKit answered the start request without an egress ID; the recording may have started.');
    }
    desired.delete(key);
    // LiveKit is recording with permission; if these saves fail, the next sync or egress webhook makes them.
    await briefly(Promise.all([
      startStore.resolveStart(recordingId, { outcome: 'started', egressId: started.egressId }),
      jobs?.save(jobFor(target, started, false, requested)),
    ]));
    // Another instance may have received a withdrawal while this one was starting.
    if (!(await isPermitted(target))) return stopAll(target, false, [started.egressId], listedNow);
    // An egress with an ID was requested for this participant, so it is saved and
    // checked above even when the acknowledgement does not name them.
    const startedTarget = participantOf(started);
    if (startedTarget?.room !== target.room || startedTarget.participantId !== target.participantId) {
      return failed('LiveKit returned an invalid participant start acknowledgement; check its egress list before retrying.');
    }
    if (egressState(started.status) !== 'capturing') {
      return failed('LiveKit did not report a starting or active participant recording.');
    }
    return { ...target, permitted, action: 'started', egressId: started.egressId };
  }

  // With the policy never (reconcile), a permitted participant who is not recorded is left alone.
  async function sync(target: RecordingTarget, start: StartPolicy): Promise<RecordingSyncResult> {
    const permitted = await isPermitted(target);

    let relevant: EgressInfo[];
    try {
      relevant = await relevantEgress(target);
    } catch {
      return { ...target, permitted, action: 'failed', reason: 'Could not list LiveKit egress.' };
    }

    const toStop = permitted
      ? []
      : relevant.filter((info) => mayCapture(egressState(info.status))).map((info) => info.egressId);
    // Save what LiveKit reports, including that these recordings must stop, before asking it to stop them.
    await saveJobs(target, relevant, new Set(toStop));

    // An egress in an unrecognized state is not duplicated.
    const own = relevant
      .filter((info) => info.request.case === 'participant' && mayCapture(egressState(info.status)))
      .map((info) => info.egressId);
    if (permitted && own.length > 0) desired.delete(targetKey(target));
    if (permitted && own.length === 0 && start !== 'never') return startRecording(target, relevant, start);

    let result: RecordingSyncResult;
    if (permitted) {
      result = { ...target, permitted, action: 'unchanged', egressIds: own };
    } else if (toStop.length > 0) {
      result = await stopAll(target, permitted, toStop, relevant);
    } else {
      // Nothing captures; an earlier stop may still be finalizing.
      const ending = relevant.filter((info) => egressState(info.status) === 'ending').map((info) => info.egressId);
      result = ending.length > 0
        ? { ...target, permitted, action: 'stopping', egressIds: ending }
        : { ...target, permitted, action: 'unchanged', egressIds: [] };
    }
    // Bookkeeping, after any stop: starts whose answer was lost are matched to what LiveKit listed.
    const [unknown] = (await briefly(startStore.listStarts(target).then((records) => unresolvedStarts(target, relevant, records)))) ?? [];
    // Nothing records the participant, but a start that may have is still unresolved.
    if (unknown && result.action === 'unchanged' && result.egressIds.length === 0) {
      return { ...target, permitted, action: 'start-unknown', recordingId: unknown.recordingId, reason: EARLIER_START_UNKNOWN };
    }
    return result;
  }

  function syncTarget(target: RecordingTarget, start: StartPolicy): Promise<RecordingSyncResult> {
    if (!isNonblankString(target?.room) || !isNonblankString(target?.participantId)) {
      return Promise.reject(new TypeError('Recording target requires nonblank room and participantId strings.'));
    }
    const checked = { room: target.room, participantId: target.participantId };
    return serialized(targetKey(checked), () => sync(checked, start));
  }

  function syncParticipant(target: RecordingTarget, options?: { start?: boolean }): Promise<RecordingSyncResult> {
    if (options !== undefined && (options === null || typeof options !== 'object' ||
        (options.start !== undefined && typeof options.start !== 'boolean'))) {
      return Promise.reject(new TypeError('syncParticipant options must be { start?: boolean }.'));
    }
    return syncTarget(target, options?.start === false ? 'never' : 'explicit');
  }

  const unsubscribe = consent.subscribe((submission) => {
    if (submission.decision.purposeId !== purposeId) return;
    const target = { room: submission.decision.sessionId, participantId: submission.decision.participantId };
    const key = targetKey(target);
    const { submissionId, decision, confirmation } = submission;
    // Listeners hear only the current submission, and hear a pending receipt only for a decision
    // submitted in this process (when it becomes current, or when its own write ends pending),
    // never after a refresh (see the consent service tests). So a pending acceptance heard here
    // is live: it is started once its receipt is confirmed, however that happens. A receipt
    // confirmed for any other acceptance, such as one recovery found, never starts recording.
    if (confirmation.status === 'pending' && decision.choice === 'accept' && options.startOnConsent !== false) {
      desired.set(key, { target, submissionId });
    } else if (desired.get(key)?.submissionId !== submissionId || confirmation.status !== 'confirmed') {
      // A newer decision, or a receipt that failed or is unknown.
      desired.delete(key);
    }
    const mayStart = desired.get(key)?.submissionId === submissionId;
    void syncTarget(target, mayStart ? 'desired' : 'never').then((result) => {
      try { onSync?.(result); } catch { /* Reporting must not affect recording. */ }
    }, () => {});
  });

  return {
    syncParticipant,

    async handleWebhookEvent(event) {
      if (EGRESS_EVENTS.has(event?.event)) {
        // Egress webhooks carry LiveKit's latest report, including the finished file.
        const info = event.egressInfo;
        const target = participantOf(info);
        if (!info || !target || !isNonblankString(info.egressId)) return undefined;
        const saving = jobs ? jobs.save(jobFor(target, info, false)) : Promise.resolve();
        saving.catch(() => {});
        // An egress that captures is checked against consent, whoever started it. The check only
        // stops: the event reports a recording, so there is nothing to start, and a list that lags
        // behind the event must not lead to a second one.
        const result = mayCapture(egressState(info.status)) ? await syncTarget(target, 'never') : undefined;
        // A failed save is reported to the caller, so LiveKit can deliver the webhook again.
        await saving;
        return result;
      }
      const room = event?.room?.name;
      if (!isNonblankString(room)) return undefined;
      if (event.event === 'participant_joined' && isNonblankString(event.participant?.identity)) {
        return syncParticipant({ room, participantId: event.participant.identity });
      }
      if (event.event === 'room_finished') {
        await consent.endSession(room);
        for (const [key, entry] of desired) if (entry.target.room === room) desired.delete(key);
        // LiveKit ends every egress of a room it deletes, and room names are never reused.
        if (!jobs) ownStarts.forgetRoom(room);
      }
      return undefined;
    },

    async reconcile() {
      // Each list is read on its own, so one that cannot be read does not keep the participants
      // the others name from being checked.
      const unreadable = new Map<string, unknown>();
      const read = async <T>(source: string, list: () => Promise<T[]>): Promise<T[]> => {
        try {
          return await list();
        } catch (error) {
          unreadable.set(source, error);
          return [];
        }
      };
      // Start records are read alongside the other lists, and their participants checked after the
      // others', so no stop waits for start records. They are asked for last, because a client
      // with one connection runs queries in the order they are made.
      const lists = Promise.all([
        decisions ? read('current decisions', () => decisions.listCurrent({ purposeId })) : [],
        jobs ? read('unfinished recording jobs', () => jobs.listUnfinished({ purposeId })) : [],
      ]);
      const startsRead = read('unresolved recording starts', () => startStore.listUnresolvedStarts({ purposeId }));
      const [current, unfinished] = await lists;

      // Stop first, before any Ledger call: participants whose decision blocks capture, every
      // job LiveKit has not reported as finished, and every start whose outcome is unknown.
      const targets = new Map<string, RecordingTarget>();
      const add = (room: string, participantId: string) =>
        targets.set(targetKey({ room, participantId }), { room, participantId });
      for (const { decision } of current.filter((submission) => blockReason(submission) !== undefined)) {
        add(decision.sessionId, decision.participantId);
      }
      for (const job of unfinished) add(job.room, job.participantId);
      const results = await inBatches([...targets.values()], (target) => syncTarget(target, 'never'));
      const checked = new Set(targets.keys());
      for (const start of await startsRead) add(start.room, start.participantId);
      results.push(...await inBatches([...targets].filter(([key]) => !checked.has(key)).map(([, target]) => target),
        (target) => syncTarget(target, 'never')));

      if (unreadable.size > 0) {
        // A receipt read again can start a live acceptance, and so can the pass below, so neither runs.
        const sources = ['current decisions', 'unfinished recording jobs', 'unresolved recording starts']
          .filter((source) => unreadable.has(source));
        const errors = sources.map((source) => unreadable.get(source));
        throw new Error(`reconcile() could not read ${sources.map((source) => `the ${source}`).join(' or ')}. ` +
          'It checked only the participants the other lists named, and read no receipts and started nothing.',
        { cause: errors.length === 1 ? errors[0] : new AggregateError(errors) });
      }

      // Then read pending receipts again. Nothing is sent to Ledger again, and a receipt
      // confirmed here starts recording only for a live acceptance (see the listener above).
      const pending = current.filter(({ confirmation }) => confirmation.status === 'pending' && confirmation.recordId);
      await inBatches(pending, ({ decision: { sessionId, participantId } }) =>
        consent.refreshConfirmation({ sessionId, participantId, purposeId }).catch(() => undefined));

      // Live acceptances whose receipt is confirmed by now start, if they are still current. This
      // includes one confirmed by another instance, after which this process heard no change.
      const live = await inBatches([...desired.values()], async ({ target, submissionId }) => {
        let latest: ConsentSubmission | undefined;
        try {
          latest = await consent.getCurrentDecision({ sessionId: target.room, participantId: target.participantId, purposeId });
        } catch {
          return undefined;
        }
        const key = targetKey(target);
        if (desired.get(key)?.submissionId !== submissionId) return undefined;
        if (latest?.submissionId !== submissionId || latest.confirmation.status === 'failed' ||
            latest.confirmation.status === 'unknown') {
          desired.delete(key);
          return undefined;
        }
        return latest.confirmation.status === 'confirmed' ? syncTarget(target, 'desired') : undefined;
      });

      const after = decisions && pending.length > 0 ? await decisions.listCurrent({ purposeId }) : current;
      return {
        results: [...results, ...live.filter((result): result is RecordingSyncResult => result !== undefined)],
        unresolved: after.filter(unresolved),
      };
    },

    close() {
      unsubscribe();
      desired.clear();
    },
  };
}
