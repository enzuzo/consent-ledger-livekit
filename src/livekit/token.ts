import { AccessToken, TrackSource } from 'livekit-server-sdk';

export type RoomTokenConfig = {
  apiKey: string;
  apiSecret: string;
  room: string;
};

function isNonblankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export type RoomTokenOptions = {
  /** The name other participants see. It is not an identity: keep recording decisions on `identity`. */
  name?: string;
};

/**
 * The caller must authenticate the participant and authorize access to this room.
 * Use the consent participantId as identity and the consent sessionId as room.
 */
export async function createRoomToken(
  config: RoomTokenConfig,
  identity: string,
  options: RoomTokenOptions = {},
): Promise<string> {
  if (typeof config !== 'object' || config === null || Array.isArray(config) ||
      !isNonblankString(config.apiKey) || !isNonblankString(config.apiSecret) ||
      !isNonblankString(config.room) || !isNonblankString(identity)) {
    throw new TypeError(
      'Room token input requires nonblank apiKey, apiSecret, room, and identity strings.',
    );
  }
  const name = options?.name;
  if (name !== undefined && (!isNonblankString(name) || name.length > 100)) {
    throw new TypeError('Room token name must be a nonblank string of at most 100 characters.');
  }

  const token = new AccessToken(config.apiKey, config.apiSecret, {
    identity,
    ...(name === undefined ? {} : { name }),
    ttl: '5m',
  });

  token.addGrant({
    roomJoin: true,
    room: config.room,
    canPublish: true,
    canSubscribe: true,
    canPublishData: false,
    canPublishSources: [
      TrackSource.MICROPHONE,
      TrackSource.CAMERA,
    ],
    roomCreate: false,
    roomList: false,
    roomAdmin: false,
    roomRecord: false,
    ingressAdmin: false,
  });

  return token.toJwt();
}