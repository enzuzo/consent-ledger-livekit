import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { MEETING_STATUS_TEXT, type Choice, type MeetingSnapshot, type MeetingSummary } from '../../shared/contracts';
import { createDecisionFlow, outcomeMessage, type DecisionFlowState } from '../../shared/decision-flow';
import { ApiError, api, problemText, usePolling } from '../api';
import { ConsentPanel } from './ConsentPanel';
import { HistoryPanel } from './HistoryPanel';
import { LiveStage } from './LiveStage';
import { RecordingBanner } from './RecordingBanner';
import { StatusPanel } from './StatusPanel';
import { TopBar } from './TopBar';
import { Icon, MEETING_TONE, Pill, TabPanel, Tabs } from './ui';

type Props = {
  viewer: { displayName: string; role: 'participant' };
  meeting: MeetingSummary;
  earlier: MeetingSummary[];
  /** Banners shown full width under the navbar. */
  notices?: ReactNode;
  /** Local test mode, with simulated services and a placeholder notice. */
  localTest?: boolean;
  onSignOut(): void;
  /** The server no longer recognizes this browser's session. */
  onSignedOut(): void;
};

export function MeetingView({ viewer, meeting, earlier, notices, localTest, onSignOut, onSignedOut }: Props) {
  // Which tab is on screen: UI state only.
  const [tab, setTab] = useState<'meeting' | 'record'>('meeting');
  // UI state for the download offered once the meeting has ended.
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  async function downloadRecord() {
    setDownloading(true);
    setDownloadError(null);
    try {
      await api.downloadReport(meeting.sessionId);
    } catch (failure) {
      setDownloadError(problemText(failure));
    } finally {
      setDownloading(false);
    }
  }
  // The newest revision this page has shown or saved. A slower, older response (such as an
  // acceptance's status read finishing after a withdrawal) must not replace it on screen.
  const newest = useRef(0);
  const accept = useCallback((next: MeetingSnapshot) => {
    const revision = next.participants[0]?.decision?.revision ?? 0;
    if (next.meeting.sessionId !== meeting.sessionId || revision < newest.current) return false;
    newest.current = revision;
    return true;
  }, [meeting.sessionId]);
  const poll = usePolling(meeting.sessionId, () => api.snapshot(meeting.sessionId), 3_000, accept);
  const [decision, setDecision] = useState<DecisionFlowState>({ pending: null, outcome: null });
  // One choice at a time. It keeps its request ID until the server's answer, or a status read,
  // shows what became of it.
  const [flow] = useState(() => createDecisionFlow({
    send: (request, signal) => api.decide(meeting.sessionId, request, signal),
    onChange(state) {
      // A saved answer is newer than any status read that started before it.
      if (state.outcome?.kind === 'saved') newest.current = Math.max(newest.current, state.outcome.revision);
      setDecision(state);
      // Read the saved state at once when a request settles or its outcome becomes unknown.
      if (state.pending?.phase !== 'sending') poll.refresh();
    },
  }));

  useEffect(() => {
    if (poll.error instanceof ApiError && poll.error.status === 401) onSignedOut();
  }, [poll.error, onSignedOut]);

  const snapshot = poll.data;
  const self = snapshot?.participants[0];

  // Each status read the page accepts may settle the request, even when its own answer is lost.
  useEffect(() => {
    if (snapshot) flow.reconcile(snapshot);
  }, [flow, snapshot]);
  useEffect(() => () => flow.stop(), [flow]);

  function choose(choice: Choice) {
    if (!self || decision.pending) return;
    // The revision this page showed: if the server has a newer one, nothing is saved. Each click
    // gets a new request ID; only the flow's own checks send one again.
    flow.submit({ choice, expectedRevision: self.decision?.revision ?? 0, requestId: crypto.randomUUID() });
  }

  const shown = snapshot?.meeting ?? meeting;
  const ended = shown.status === 'closed';
  // A choice has been saved (Accept, Decline, or Withdraw). Layout only: see the tabs below.
  const chosen = Boolean(self?.decision);
  const consentCard = snapshot && self ? (
    <ConsentPanel
      notice={snapshot.notice}
      placeholder={localTest}
      open={snapshot.meeting.status === 'open'}
      current={self.decision?.choice ?? null}
      pending={decision.pending}
      message={decision.outcome ? outcomeMessage(decision.outcome) : null}
      onChoose={choose}
      // Beside the call it summarizes the status; on the record tab the Status card does that.
      summary={chosen ? undefined : self}
    />
  ) : null;
  const loading = !snapshot || !self
    ? <p className="card pad" role="status">{poll.error ? problemText(poll.error) : 'Loading the meeting...'}</p>
    : null;

  return (
    <div className="shell">
      <TopBar
        viewer={viewer}
        connection={{ error: poll.error, updatedAt: poll.updatedAt }}
        onSignOut={onSignOut}
      />
      {notices}
      {snapshot && <RecordingBanner meeting={snapshot.meeting} self={self} />}
      <main className="page">
        <div className="title-row">
          <h1>{shown.label}</h1>
          <Pill tone={MEETING_TONE[shown.status]}>{MEETING_STATUS_TEXT[shown.status]}</Pill>
        </div>
        <Tabs<'meeting' | 'record'>
          label="Meeting sections"
          idPrefix="participant"
          tabs={[{ id: 'meeting', label: 'Meeting' }, { id: 'record', label: 'Consent record' }]}
          current={tab}
          onChange={setTab}
        />
        {/* Both tabs stay mounted, so switching never leaves the live call. */}
        <TabPanel idPrefix="participant" id="meeting" current={tab} className={chosen ? 'meeting-grid stage-only' : 'meeting-grid'}>
          {ended ? (
            // Once the meeting has ended there is no call left, so the stage gives way to a short
            // summary and the same download the Consent record tab offers (Export JSON).
            <section className="card ended-card" aria-labelledby="ended-heading">
              <span className="empty-icon"><Icon name="check" size={18} /></span>
              <h2 id="ended-heading">This meeting has ended</h2>
              <p className="muted">Your choices are saved. You can download a copy of your consent record.</p>
              <button type="button" className="primary" disabled={downloading} onClick={() => void downloadRecord()}>
                <Icon name="download" />
                {downloading ? 'Preparing...' : 'Download consent record (JSON)'}
              </button>
              {downloadError && <p className="error" role="alert">{downloadError}</p>}
            </section>
          ) : (
            <section className={`stage${snapshot?.meeting.mediaEnabled ? ' live' : ''}`} aria-labelledby="stage-heading">
              <h2 id="stage-heading" className="visually-hidden">Meeting</h2>
              {snapshot?.meeting.mediaEnabled ? (
                <LiveStage sessionId={meeting.sessionId} open={snapshot.meeting.status === 'open'} />
              ) : (
                <div className="stage-empty">
                  <p className="stage-title">Live audio and video are not enabled on this server.</p>
                  <p>No camera or microphone is used here. This page collects your recording choice and shows what happens to it.</p>
                </div>
              )}
            </section>
          )}
          {/* Until the first choice is saved, the choice card sits beside the call. After that the
              call gets the full width, and the card moves to the Consent record tab. */}
          {loading ?? (!chosen && consentCard)}
        </TabPanel>
        <TabPanel idPrefix="participant" id="record" current={tab} className={chosen ? 'record-grid with-choices' : 'record-grid'}>
          {loading ?? (snapshot && self && (
            <>
              {chosen && consentCard}
              <StatusPanel
                self={self}
                noticeVersion={snapshot.notice.version}
                pending={decision.pending}
                updatedAt={poll.updatedAt}
                stale={poll.error !== undefined}
              />
              <HistoryPanel sessionId={meeting.sessionId} entries={snapshot.history} earlier={earlier} />
            </>
          ))}
        </TabPanel>
      </main>
    </div>
  );
}
