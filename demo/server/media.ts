import {
  EgressClient,
  EncodedFileOutput,
  EncodedFileType,
  ParticipantInfo_State,
  RoomServiceClient,
  S3Upload,
  ServerError,
} from 'livekit-server-sdk';
import type { CurrentDecisionSource, ConsentClient } from '../../src/index.js';
import {
  createRecordingController,
  createRoomToken,
  type RecordingController,
  type RecordingJob,
  type RecordingJobStore,
  type RecordingStart,
  type RecordingSyncResult,
} from '../../src/livekit/index.js';
import type { MediaAccess, RecordingState } from '../shared/contracts.js';
import { mediaIdentity, type Viewer } from './access.js';
import { RECORDING_PREFIX } from './bucket.js';
import { PURPOSE_ID, type LiveKitConfig, type RecordingStorageConfig } from './context.js';

// One LiveKit request waits at most this long, and is not repeated in other regions, so a start
// whose answer is lost is well inside the recording controller's two-minute grace period.
const API_OPTIONS = { requestTimeout: 15, failover: false };

// ParticipantInfo_Kind.STANDARD, a person's own client. livekit-server-sdk does not re-export the
// enum. Egress, ingress, SIP, and agent participants have other kinds and are never removed.
const STANDARD_PARTICIPANT = 0;

export type RoomPerson = { identity: string; publishing: boolean };

export type DemoMedia = {
  /** A five-minute token to join this meeting's room with microphone and camera, and nothing else. */
  access(viewer: Viewer, sessionId: string): Promise<MediaAccess>;
  /**
   * The people in the room: connected, standard participants only (never LiveKit's own egress or
   * agent participants), and whether each publishes a track. Empty when the room does not exist.
   */
  people(sessionId: string): Promise<RoomPerson[]>;
  /** Disconnects one person from the room. Nothing happens if they already left. */
  remove(sessionId: string, identity: string): Promise<void>;
  /** Disconnects everyone and ends every egress in the room. */
  deleteRoom(sessionId: string): Promise<void>;
  /** Present only when recording is enabled on the server. */
  recorder?: RecordingController;
};

/**
 * Where LiveKit writes each recording. The file name is the recording ID only, never a person's ID.
 * The container is always MP4, also for someone with only a microphone on, so the file is what its
 * name says. Path-style addressing is used for other providers' endpoints and for bucket names with
 * dots, which AWS's virtual-hosted certificates do not cover.
 */
export function recordingOutput(storage: RecordingStorageConfig) {
  const upload = new S3Upload({
    bucket: storage.bucket,
    region: storage.region,
    accessKey: storage.accessKey,
    secret: storage.secret,
    endpoint: storage.endpoint,
    forcePathStyle: storage.endpoint.length > 0 || storage.bucket.includes('.'),
  });
  return ({ recordingId }: { recordingId: string }) => ({
    file: new EncodedFileOutput({
      fileType: EncodedFileType.MP4,
      filepath: `${RECORDING_PREFIX}${recordingId}.mp4`,
      output: { case: 's3', value: upload },
    }),
  });
}

export type DemoMediaOptions = {
  livekit: LiveKitConfig;
  /** Recording: the gated consent client, where files go, and the durable stores. */
  recording?: {
    consent: ConsentClient;
    storage: RecordingStorageConfig;
    jobs: RecordingJobStore;
    decisions: CurrentDecisionSource;
    onSync?: (result: RecordingSyncResult) => void;
  };
};

export function createDemoMedia(options: DemoMediaOptions): DemoMedia {
  const { livekit, recording } = options;
  const rooms = new RoomServiceClient(livekit.apiUrl, livekit.apiKey, livekit.apiSecret, API_OPTIONS);

  const recorder = recording && createRecordingController({
    consent: recording.consent,
    egress: new EgressClient(livekit.apiUrl, livekit.apiKey, livekit.apiSecret, API_OPTIONS),
    purposeId: PURPOSE_ID,
    output: recordingOutput(recording.storage),
    jobs: recording.jobs,
    decisions: recording.decisions,
    // Consent changes still stop recordings at once. Starts happen only when the application asks,
    // for participants who are in the room, in a meeting where the host turned recording on.
    startOnConsent: false,
    onSync: recording.onSync,
  });

  return {
    async access(viewer, sessionId) {
      const identity = mediaIdentity(viewer);
      const token = await createRoomToken(
        { apiKey: livekit.apiKey, apiSecret: livekit.apiSecret, room: sessionId },
        identity,
        { name: viewer.displayName.slice(0, 100) },
      );
      return { serverUrl: livekit.url, token, identity };
    },

    async people(sessionId) {
      let participants;
      try {
        participants = await rooms.listParticipants(sessionId);
      } catch (error) {
        // LiveKit creates a room when someone first joins and removes it once it is empty.
        if (error instanceof ServerError && error.status === 404) return [];
        throw error;
      }
      return participants
        .filter((person) => person.state !== ParticipantInfo_State.DISCONNECTED && person.kind === STANDARD_PARTICIPANT)
        .map((person) => ({ identity: person.identity, publishing: person.tracks.length > 0 }));
    },

    async remove(sessionId, identity) {
      try {
        await rooms.removeParticipant(sessionId, identity);
      } catch (error) {
        if (error instanceof ServerError && error.status === 404) return;
        throw error;
      }
    },

    async deleteRoom(sessionId) {
      try {
        await rooms.deleteRoom(sessionId);
      } catch (error) {
        if (error instanceof ServerError && error.status === 404) return;
        throw error;
      }
    },

    ...(recorder ? { recorder } : {}),
  };
}

/**
 * What the page shows as a participant's actual recording, from the job and start records the
 * recording controller saved. A recording is shown as finished only once LiveKit reported a final
 * status; until then it is stopping.
 */
export function recordingStateOf(jobs: RecordingJob[], starts: RecordingStart[]): RecordingState {
  const statuses = new Set(jobs.map((job) => job.status));
  if (statuses.has('active')) return 'active';
  if (statuses.has('unrecognized')) return 'unknown';
  if (statuses.has('starting') || starts.some((start) => start.outcome === 'requested')) return 'starting';
  if (statuses.has('ending')) return 'stopping';
  const last = jobs.at(-1);
  if (!last) return 'not-started';
  return last.status === 'failed' || last.status === 'limit_reached' ? 'failed' : 'finished';
}

/** One recording's state on its own. */
export function jobStateOf(job: RecordingJob): RecordingState {
  switch (job.status) {
    case 'active': return 'active';
    case 'starting': return 'starting';
    case 'ending': return 'stopping';
    case 'unrecognized': return 'unknown';
    case 'failed':
    case 'limit_reached': return 'failed';
    default: return 'finished';
  }
}
