import type { MeetingSnapshot, ParticipantStatus } from '../../shared/contracts';
import { DismissibleBanner, Icon } from './ui';

type Props = {
  meeting: MeetingSnapshot['meeting'];
  /** The signed-in participant, once the status has loaded. */
  self: ParticipantStatus | undefined;
};

/** Tells a participant, at all times, whether they are being recorded and why. */
export function RecordingBanner({ meeting, self }: Props) {
  if (!meeting.recordingEnabled) {
    // The one state that never changes during a meeting and means no recording at all, so the
    // participant may close it. Every state about being (or possibly being) recorded stays.
    return (
      <DismissibleBanner icon="info">
        This server does not record. Your choice is still saved and sent to Consent Ledger as a consent receipt.
      </DismissibleBanner>
    );
  }
  const state = self?.recording.state;
  if (state === 'active') {
    return (
      <p className="banner danger" role="status">
        <span className="live-dot" aria-hidden="true" />
        <span>You are being recorded now. Choose Withdraw at any time to stop.</span>
      </p>
    );
  }
  if (state === 'starting') {
    return (
      <p className="banner danger" role="status">
        <span className="live-dot" aria-hidden="true" />
        <span>Your recording is starting.</span>
      </p>
    );
  }
  if (state === 'stopping') {
    return (
      <p className="banner" role="status">
        <Icon name="info" />
        <span>Your recording is stopping. LiveKit is finishing the file.</span>
      </p>
    );
  }
  if (state === 'unknown') {
    return (
      <p className="banner warning" role="status">
        <Icon name="warning" />
        <span>The server cannot tell whether you are being recorded right now. It keeps checking.</span>
      </p>
    );
  }
  if (meeting.recordingOn && meeting.status === 'open') {
    return (
      <p className="banner">
        <Icon name="info" />
        <span>
          The host has turned recording on. You are recorded only while your acceptance is saved and confirmed by Consent Ledger, and you
          are in the call with your camera or microphone on.
        </span>
      </p>
    );
  }
  return (
    <p className="banner">
      <Icon name="info" />
      <span>Recording is off. If the host turns it on, you are recorded only with your confirmed acceptance.</span>
    </p>
  );
}
