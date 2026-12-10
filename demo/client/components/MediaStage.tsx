import { useEffect, useState } from 'react';
import {
  ControlBar,
  GridLayout,
  LiveKitRoom,
  ParticipantTile,
  RoomAudioRenderer,
  useTracks,
} from '@livekit/components-react';
import { DisconnectReason, Track } from 'livekit-client';
import '@livekit/components-styles';
import type { MediaAccess } from '../../shared/contracts';
import { api, problemText } from '../api';

type Props = {
  sessionId: string;
  /** The meeting is open. When it ends, the page leaves the room. */
  open: boolean;
};

/**
 * Live audio and video through LiveKit. Joining is a deliberate click, and the camera and
 * microphone stay off until the person turns them on. The page never records anything itself:
 * recording happens on LiveKit's servers, only when the backend starts it.
 */
export default function MediaStage({ sessionId, open }: Props) {
  const [access, setAccess] = useState<MediaAccess | null>(null);
  const [joining, setJoining] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!open) setAccess(null);
  }, [open]);

  async function join() {
    setJoining(true);
    setMessage(null);
    try {
      setAccess(await api.mediaAccess(sessionId));
    } catch (error) {
      setMessage(problemText(error));
    } finally {
      setJoining(false);
    }
  }

  if (!access) {
    return (
      <div className="stage-empty">
        <p className="stage-title">Live audio and video</p>
        {open ? (
          <>
            <p>Join to see and hear the others. Your camera and microphone stay off until you turn them on.</p>
            <button type="button" className="primary" onClick={() => void join()} disabled={joining}>
              {joining ? 'Joining...' : 'Join audio and video'}
            </button>
          </>
        ) : (
          <p>This meeting has ended.</p>
        )}
        {message && <p className="stage-message" role="alert">{message}</p>}
      </div>
    );
  }

  return (
    <LiveKitRoom
      serverUrl={access.serverUrl}
      token={access.token}
      connect
      audio={false}
      video={false}
      data-lk-theme="default"
      className="media-room"
      onDisconnected={(reason) => {
        setAccess(null);
        if (reason !== DisconnectReason.CLIENT_INITIATED) {
          setMessage(reason === DisconnectReason.ROOM_DELETED
            ? 'The meeting ended, so the call closed.'
            : 'You were disconnected from the call. Join again to continue.');
        }
      }}
      onError={() => {
        setAccess(null);
        setMessage('Live audio and video could not connect. Check your network and join again.');
      }}
      onMediaDeviceFailure={() => {
        setMessage('The browser could not use your camera or microphone. Allow access in the address bar, or check that no other app is using it.');
      }}
    >
      <Tiles />
      <RoomAudioRenderer />
      <ControlBar controls={{ microphone: true, camera: true, screenShare: false, chat: false, leave: true }} />
      {message && <p className="stage-message" role="alert">{message}</p>}
    </LiveKitRoom>
  );
}

function Tiles() {
  // Everyone in the room gets a tile, with a placeholder while their camera is off.
  const tracks = useTracks([{ source: Track.Source.Camera, withPlaceholder: true }], { onlySubscribed: false });
  return (
    <GridLayout tracks={tracks} className="media-grid">
      <ParticipantTile />
    </GridLayout>
  );
}
