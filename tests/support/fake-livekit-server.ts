import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  EgressInfo,
  EgressStatus,
  EncodedFileOutput,
  ParticipantEgressRequest,
  ParticipantInfo,
  ParticipantInfo_State,
  Room,
  TokenVerifier,
  TrackInfo,
  TrackType,
} from 'livekit-server-sdk';

/**
 * A local stand-in for the LiveKit server API (Twirp over JSON) covering the
 * room, participant, and egress calls the integration and the meeting app make. It verifies each
 * request's signed token and grant, like the real server. Media is simulated:
 * a participant egress becomes active only while its participant has joined
 * with media; a stopped active egress, or one whose participant leaves, is
 * ending, then complete with a file. Without media it stays starting and is
 * aborted when stopped, when its participant leaves, or when its room is deleted.
 */
export type FakeLiveKitServer = {
  url: string;
  rooms: Set<string>;
  egresses: EgressInfo[];
  calls: string[];
  /** A participant joins the room and publishes audio and video. */
  join(room: string, identity: string): void;
  /**
   * A participant leaves the room by themselves, as when they close the page. As LiveKit documents for
   * participant egress, their egress stops recording: an active one ends, then completes with its file;
   * one that never received media is aborted. Nothing is sent to the integration: no webhook is delivered.
   */
  leave(room: string, identity: string): void;
  /** Identities in a room now. */
  present(room: string): string[];
  close(): Promise<void>;
};

// ListEgress with active=true returns every egress that has not reached a final status.
const NOT_FINAL = new Set([EgressStatus.EGRESS_STARTING, EgressStatus.EGRESS_ACTIVE, EgressStatus.EGRESS_ENDING]);
const MEDIA_DELAY_MS = 50;
const FINALIZE_DELAY_MS = 150;

function twirpError(response: ServerResponse, status: number, code: string, msg: string): void {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ code, msg }));
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

export async function startFakeLiveKitServer(credentials: { apiKey: string; apiSecret: string }): Promise<FakeLiveKitServer> {
  const verifier = new TokenVerifier(credentials.apiKey, credentials.apiSecret);
  const rooms = new Set<string>();
  const egresses: EgressInfo[] = [];
  const calls: string[] = [];
  const publishing = new Map<string, Set<string>>();
  const filepaths = new Map<string, string>();
  const files = new Map<string, Record<string, string>>();
  const startedAt = new Map<string, bigint>();
  const timers = new Set<NodeJS.Timeout>();

  function later(ms: number, task: () => void): void {
    const timer = setTimeout(() => {
      timers.delete(timer);
      task();
    }, ms);
    timers.add(timer);
  }

  function identityOf(info: EgressInfo): string | undefined {
    return info.request.case === 'participant' ? info.request.value.identity : undefined;
  }

  // Recording starts once media from the participant reaches the egress.
  function activateWhenPublishing(info: EgressInfo): void {
    const identity = identityOf(info);
    if (!identity || !publishing.get(info.roomName)?.has(identity)) return;
    later(MEDIA_DELAY_MS, () => {
      if (info.status !== EgressStatus.EGRESS_STARTING) return;
      info.status = EgressStatus.EGRESS_ACTIVE;
      startedAt.set(info.egressId, process.hrtime.bigint());
    });
  }

  function complete(info: EgressInfo): void {
    info.status = EgressStatus.EGRESS_COMPLETE;
    const filepath = filepaths.get(info.egressId) ?? `${info.egressId}.mp4`;
    files.set(info.egressId, {
      filename: filepath,
      location: `https://storage.invalid/${filepath}`,
      size: '1048576',
      duration: String(process.hrtime.bigint() - (startedAt.get(info.egressId) ?? process.hrtime.bigint())),
    });
  }

  function egressJson(info: EgressInfo): unknown {
    const file = files.get(info.egressId);
    return file ? { ...(info.toJson() as object), fileResults: [file] } : info.toJson();
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const route = /^\/twirp\/livekit\.([A-Za-z]+)\/([A-Za-z]+)$/.exec(new URL(request.url ?? '/', 'http://localhost').pathname);
    if (request.method !== 'POST' || !route) return twirpError(response, 404, 'bad_route', 'no handler');
    const [, service, method] = route;

    let grants: { roomCreate?: boolean; roomList?: boolean; roomRecord?: boolean; roomAdmin?: boolean; room?: string } | undefined;
    try {
      const token = (request.headers.authorization ?? '').replace(/^Bearer /, '');
      grants = (await verifier.verify(token)).video;
    } catch {
      return twirpError(response, 401, 'unauthenticated', 'invalid token');
    }
    const body = await readJson(request);
    calls.push(`${service}/${method}`);
    const json = (value: unknown) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(value));
    };

    if (service === 'RoomService' && method === 'ListParticipants') {
      const name = String(body.room);
      if (!grants?.roomAdmin || grants.room !== name) return twirpError(response, 403, 'permission_denied', 'roomAdmin required');
      const participants = [...(publishing.get(name) ?? [])].map((identity) => new ParticipantInfo({
        identity,
        state: ParticipantInfo_State.ACTIVE,
        tracks: [
          new TrackInfo({ sid: `TR_${identity}_audio`, type: TrackType.AUDIO }),
          new TrackInfo({ sid: `TR_${identity}_video`, type: TrackType.VIDEO }),
        ],
      }).toJson());
      return json({ participants });
    }

    if (service === 'RoomService' && method === 'RemoveParticipant') {
      const name = String(body.room);
      if (!grants?.roomAdmin || grants.room !== name) return twirpError(response, 403, 'permission_denied', 'roomAdmin required');
      const identity = String(body.identity);
      if (!publishing.get(name)?.delete(identity)) return twirpError(response, 404, 'not_found', 'participant not found');
      // A participant egress ends when its participant leaves: aborted if it never started recording.
      for (const info of egresses) {
        if (info.roomName !== name || identityOf(info) !== identity) continue;
        if (info.status === EgressStatus.EGRESS_STARTING) info.status = EgressStatus.EGRESS_ABORTED;
        if (info.status === EgressStatus.EGRESS_ACTIVE) complete(info);
      }
      return json({});
    }

    if (service === 'RoomService' && method === 'ListRooms') {
      if (!grants?.roomList) return twirpError(response, 403, 'permission_denied', 'roomList required');
      const names = (body.names as string[] | undefined) ?? [];
      const listed = [...rooms].filter((name) => names.length === 0 || names.includes(name));
      return json({ rooms: listed.map((name) => new Room({ name }).toJson()) });
    }

    if (service === 'RoomService') {
      if (!grants?.roomCreate) return twirpError(response, 403, 'permission_denied', 'roomCreate required');
      if (method === 'CreateRoom') {
        const name = String(body.name);
        rooms.add(name);
        return json(new Room({ name, sid: `RM_${rooms.size}`, emptyTimeout: Number(body.emptyTimeout ?? 300) }).toJson());
      }
      if (method === 'DeleteRoom') {
        const name = String(body.room);
        if (!rooms.delete(name)) return twirpError(response, 404, 'not_found', 'requested room does not exist');
        publishing.delete(name);
        // Closing a room ends its egress: aborted if it never started recording.
        for (const info of egresses) {
          if (info.roomName !== name) continue;
          if (info.status === EgressStatus.EGRESS_STARTING) info.status = EgressStatus.EGRESS_ABORTED;
          if (info.status === EgressStatus.EGRESS_ACTIVE) complete(info);
        }
        return json({});
      }
    }

    if (service === 'Egress') {
      if (!grants?.roomRecord) return twirpError(response, 403, 'permission_denied', 'roomRecord required');
      if (method === 'StartParticipantEgress') {
        const roomName = String(body.roomName);
        if (!rooms.has(roomName)) return twirpError(response, 404, 'not_found', 'requested room does not exist');
        // The request is echoed with its file path only; upload credentials are not returned.
        const filepath = (body.fileOutputs as { filepath?: string }[] | undefined)?.[0]?.filepath;
        const info = new EgressInfo({
          egressId: `EG_${egresses.length + 1}`,
          roomName,
          status: EgressStatus.EGRESS_STARTING,
          request: {
            case: 'participant',
            value: new ParticipantEgressRequest({
              roomName,
              identity: String(body.identity),
              fileOutputs: filepath ? [new EncodedFileOutput({ filepath })] : [],
            }),
          },
        });
        if (filepath) filepaths.set(info.egressId, filepath);
        egresses.push(info);
        activateWhenPublishing(info);
        return json(egressJson(info));
      }
      if (method === 'StopEgress') {
        const info = egresses.find((candidate) => candidate.egressId === body.egressId);
        if (!info) return twirpError(response, 404, 'not_found', 'egress does not exist');
        if (!NOT_FINAL.has(info.status)) {
          return twirpError(response, 412, 'failed_precondition',
            `egress with status ${EgressStatus[info.status]} cannot be stopped`);
        }
        // Stopping before recording starts aborts the egress; an active one ends, then completes.
        if (info.status === EgressStatus.EGRESS_STARTING) info.status = EgressStatus.EGRESS_ABORTED;
        if (info.status === EgressStatus.EGRESS_ACTIVE) {
          info.status = EgressStatus.EGRESS_ENDING;
          later(FINALIZE_DELAY_MS, () => complete(info));
        }
        return json(egressJson(info));
      }
      if (method === 'ListEgress') {
        const items = egresses.filter((info) =>
          (!body.roomName || info.roomName === body.roomName) &&
          (!body.egressId || info.egressId === body.egressId) &&
          (!body.active || NOT_FINAL.has(info.status)));
        return json({ items: items.map(egressJson) });
      }
    }

    return twirpError(response, 404, 'bad_route', `${service}/${method} is not modelled`);
  }

  const server = createServer((request, response) => {
    handle(request, response).catch(() => twirpError(response, 500, 'internal', 'fake server error'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    rooms,
    egresses,
    calls,
    join(room, identity) {
      if (!rooms.has(room)) throw new Error(`Room ${room} does not exist.`);
      const identities = publishing.get(room) ?? new Set<string>();
      identities.add(identity);
      publishing.set(room, identities);
      for (const info of egresses) {
        if (info.roomName === room && identityOf(info) === identity) activateWhenPublishing(info);
      }
    },
    leave(room, identity) {
      if (!publishing.get(room)?.delete(identity)) throw new Error(`${identity} is not in room ${room}.`);
      for (const info of egresses) {
        if (info.roomName !== room || identityOf(info) !== identity) continue;
        if (info.status === EgressStatus.EGRESS_STARTING) info.status = EgressStatus.EGRESS_ABORTED;
        if (info.status === EgressStatus.EGRESS_ACTIVE) {
          info.status = EgressStatus.EGRESS_ENDING;
          later(FINALIZE_DELAY_MS, () => complete(info));
        }
      }
    },
    present: (room) => [...(publishing.get(room) ?? [])],
    close: () => new Promise<void>((resolve, reject) => {
      for (const timer of timers) clearTimeout(timer);
      server.closeAllConnections();
      server.close((error) => (error ? reject(error) : resolve()));
    }),
  };
}
