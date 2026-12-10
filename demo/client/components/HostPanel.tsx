import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  BLOCKED_TEXT,
  CHOICE_TEXT,
  CONFIRMATION_TEXT,
  MEETING_STATUS_TEXT,
  RECORDING_TEXT,
  type MeetingSummary,
} from '../../shared/contracts';
import { ApiError, api, problemText, timeOf, usePolling } from '../api';
import { GuestsPanel } from './GuestsPanel';
import { LiveStage } from './LiveStage';
import { RecordingsPanel } from './RecordingsPanel';
import { TopBar } from './TopBar';
import { Avatar, CHOICE_TONE, DismissibleBanner, EmptyPreview, Icon, InfoTip, Message, MEETING_TONE, Pill, TabPanel, Tabs, dateTimeOf } from './ui';

type Props = {
  viewer: { displayName: string; role: 'host' };
  meetings: MeetingSummary[];
  recordingEnabled: boolean;
  localTest?: boolean;
  /** How the page's own check-ins with the server are going, shown while no meeting is selected. */
  connection: { error?: Error; updatedAt?: Date };
  /** Banners shown full width under the navbar. */
  notices?: ReactNode;
  onSignOut(): void;
  onSignedOut(): void;
  /** Reloads the meeting list after a change. */
  onChanged(): void;
};

type HostTab = 'meetings' | 'guests';
type DetailTab = 'overview' | 'participants' | 'recordings';

export function HostPanel({ viewer, meetings, recordingEnabled, localTest, connection, notices, onSignOut, onSignedOut, onChanged }: Props) {
  const active = meetings.find((meeting) => meeting.status !== 'closed');
  const [selected, setSelected] = useState<string | null>(null);
  const sessionId = (selected && meetings.some((meeting) => meeting.sessionId === selected) ? selected : null)
    ?? active?.sessionId ?? meetings[0]?.sessionId ?? null;
  const poll = usePolling(sessionId, () => api.snapshot(sessionId!), 3_000);
  // The guest list, every 5 seconds as before; it lives here so the Guests tab and the New meeting
  // dialog share one poll.
  const guestPoll = usePolling('guests', api.guests, 5_000);
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  // What is on screen: UI state only. Every view stays mounted, so the live call and polls carry on.
  const [tab, setTab] = useState<HostTab>('meetings');
  const [view, setView] = useState<'list' | 'detail'>('list');
  const [detailTab, setDetailTab] = useState<DetailTab>('overview');
  const [creating, setCreating] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (poll.error instanceof ApiError && poll.error.status === 401) onSignedOut();
  }, [poll.error, onSignedOut]);

  // The New meeting dialog is a native modal: it traps focus, closes on Escape, and returns focus.
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (creating && !element.open) element.showModal();
    if (!creating && element.open) element.close();
  }, [creating]);

  async function act(name: string, task: () => Promise<string | undefined>) {
    setBusy(name);
    setMessage(null);
    try {
      const done = await task();
      if (done) setMessage({ kind: 'info', text: done });
    } catch (error) {
      setMessage({ kind: 'error', text: problemText(error) });
    } finally {
      setBusy(null);
      poll.refresh();
      onChanged();
    }
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void act('create', async () => {
      const created = await api.createMeeting(label.trim() || undefined);
      setLabel('');
      setSelected(created.sessionId);
      setCreating(false);
      setView('detail');
      setDetailTab('overview');
      return `${created.label} is open. Invited participants see it within a few seconds.`;
    });
  }

  function toggleRecording(id: string, on: boolean) {
    if (on && !window.confirm('Turn recording on? Each participant is recorded only while their acceptance is confirmed '
      + 'and they are in the call. Participants see that recording is on.')) return;
    void act('recording', async () => (await api.setRecording(id, on)).message);
  }

  function end(id: string) {
    if (!window.confirm('End this meeting? Participants can no longer change their choices in it.')) return;
    void act('end', async () => (await api.endMeeting(id)).message);
  }

  function openMeeting(id: string) {
    setSelected(id);
    setView('detail');
    setDetailTab('overview');
  }

  function goToGuests() {
    setTab('guests');
    // Keyboard and screen reader users land on the Guests tab they were taken to.
    document.getElementById('host-tab-guests')?.focus();
  }

  function changeTab(next: HostTab) {
    // Choosing Meetings again from a meeting's page goes back to the list.
    if (next === 'meetings' && tab === 'meetings') setView('list');
    setTab(next);
  }

  const snapshot = poll.data?.meeting.sessionId === sessionId ? poll.data : undefined;
  // A meeting just created is not in the list until the next check-in, so until then the page
  // would fall back to an older meeting. The meeting view waits for it instead (display only).
  const awaitingSelected = selected !== null && !meetings.some((meeting) => meeting.sessionId === selected);
  const messageLine = message && !creating
    ? <Message kind={message.kind} text={message.text} onDismiss={() => setMessage(null)} />
    : null;
  const hasStage = snapshot?.meeting.mediaEnabled === true && snapshot.meeting.status === 'open';
  const showRecordings = snapshot?.meeting.recordingEnabled === true;
  // For the New meeting dialog: signed-in guests are added when it starts; unused links join later.
  const guestList = guestPoll.data?.guests;
  const signedInGuests = guestList?.filter((guest) => guest.status === 'joined') ?? [];
  const unusedLinks = guestList?.filter((guest) => guest.status === 'waiting').length ?? 0;
  // Recordings exists only where the server records; fall back to Overview otherwise.
  const shownDetailTab: DetailTab = detailTab === 'recordings' && !showRecordings ? 'overview' : detailTab;

  return (
    <div className="shell">
      <TopBar
        viewer={viewer}
        // With no meeting there is no meeting poll, so the page's own check-in shows the connection.
        connection={sessionId ? { error: poll.error, updatedAt: poll.updatedAt } : connection}
        onSignOut={onSignOut}
      >
        <Tabs
          label="Host sections"
          idPrefix="host"
          tabs={[{ id: 'meetings', label: 'Meetings' }, { id: 'guests', label: 'Guests' }]}
          current={tab}
          onChange={changeTab}
        />
      </TopBar>
      {notices}
      {!recordingEnabled && (
        <DismissibleBanner icon="info">
            {localTest
              ? 'Local testing never records. Its Consent Ledger is simulated and its data is discarded when the server stops, so a '
                + 'recording would have no real consent record behind it. To test recording and storage, run the server with your '
                + 'own services (see demo/README.md).'
              : 'This server does not record. Choices are still saved and sent to Consent Ledger. To record, the operator sets '
                + 'CONSENT_LEDGER_DEMO_MEDIA_ENABLED=true and CONSENT_LEDGER_DEMO_RECORDING_ENABLED=true with the recording storage '
                + 'settings, and restarts the server.'}
        </DismissibleBanner>
      )}
      <main className="page">
        <TabPanel idPrefix="host" id="meetings" current={tab} className="stack">
          <div className="stack" hidden={view !== 'list'}>
            <div className="page-header">
              <div>
                <h1 id="meetings-heading">Meetings</h1>
              </div>
              {meetings.length > 0 && (
                <div className="actions">
                  {active && (
                    <p className="hint" id="new-meeting-hint">End {active.label} before starting another.</p>
                  )}
                  <button
                    type="button"
                    className="primary"
                    disabled={active !== undefined || busy !== null}
                    aria-describedby={active ? 'new-meeting-hint' : undefined}
                    onClick={() => setCreating(true)}
                  >
                    <Icon name="plus" />
                    New meeting
                  </button>
                </div>
              )}
            </div>
            {view === 'list' && messageLine}
            {meetings.length === 0 ? (
              <EmptyPreview columns={['Name', 'Status', 'Created', 'Ended']} pillColumn={1}>
                <h2>No meeting history</h2>
                <p className="muted">Start your first meeting, then send guest links from the Guests tab.</p>
                <button type="button" className="primary" disabled={busy !== null} onClick={() => setCreating(true)}>
                  <Icon name="plus" />
                  New meeting
                </button>
              </EmptyPreview>
            ) : (
              <div className="card table-card">
                <div className="table-wrap">
                  <table className="row-links">
                    <caption className="visually-hidden">Meetings, newest first</caption>
                    <thead>
                      <tr>
                        <th scope="col">Name</th>
                        <th scope="col">Status</th>
                        <th scope="col">Created</th>
                        <th scope="col">Ended</th>
                        <th scope="col"><span className="visually-hidden">Open</span></th>
                      </tr>
                    </thead>
                    <tbody>
                      {meetings.map((meeting) => (
                        // The whole row opens the meeting; the name stays the real button for keyboards.
                        <tr key={meeting.sessionId} onClick={() => openMeeting(meeting.sessionId)}>
                          <th scope="row">
                            <button
                              type="button"
                              className="row-link"
                              aria-current={meeting.sessionId === sessionId}
                              onClick={() => openMeeting(meeting.sessionId)}
                            >
                              {meeting.label}
                            </button>
                          </th>
                          <td><Pill tone={MEETING_TONE[meeting.status]}>{MEETING_STATUS_TEXT[meeting.status]}</Pill></td>
                          <td>{dateTimeOf(meeting.createdAt)}</td>
                          <td className={meeting.closedAt ? undefined : 'muted'}>{dateTimeOf(meeting.closedAt)}</td>
                          <td className="chevron"><Icon name="chevron-right" /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>

          <div className="stack" hidden={view !== 'detail'}>
            {(awaitingSelected || (!snapshot && sessionId)) && (
              <p className="card pad" role="status">{poll.error ? problemText(poll.error) : 'Loading the meeting...'}</p>
            )}
            {snapshot && !awaitingSelected && (
              <>
                {/* While a meeting runs it is the page; once it has ended, offer the way back to the list. */}
                {snapshot.meeting.status === 'closed' && (
                  <button type="button" className="back-link" onClick={() => setView('list')}>
                    <Icon name="arrow-left" />
                    Meetings
                  </button>
                )}
                <div className="page-header">
                  <div>
                    <div className="title-row">
                      <h1 id="meeting-heading">{snapshot.meeting.label}</h1>
                      <Pill tone={MEETING_TONE[snapshot.meeting.status]}>{MEETING_STATUS_TEXT[snapshot.meeting.status]}</Pill>
                    </div>
                    <p className="subtle">Created {dateTimeOf(snapshot.meeting.createdAt)}</p>
                  </div>
                  <div className="actions">
                    {/* A shortcut to the Guests tab, where links are created; guests join an open meeting at once. */}
                    {snapshot.meeting.status === 'open' && (
                      <button type="button" className="primary" onClick={goToGuests}>
                        <Icon name="plus" />
                        Invite a guest
                      </button>
                    )}
                    {snapshot.meeting.recordingEnabled && snapshot.meeting.status === 'open' && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy !== null}
                        onClick={() => toggleRecording(snapshot.meeting.sessionId, !snapshot.meeting.recordingOn)}
                      >
                        <Icon name={snapshot.meeting.recordingOn ? 'stop' : 'record'} />
                        {busy === 'recording' ? 'Updating...' : snapshot.meeting.recordingOn ? 'Stop recording' : 'Start recording'}
                      </button>
                    )}
                    {snapshot.meeting.status !== 'closed' && (
                      <button type="button" className="danger" disabled={busy !== null} onClick={() => end(snapshot.meeting.sessionId)}>
                        <Icon name="stop" />
                        {busy === 'end' ? 'Ending...' : snapshot.meeting.status === 'open' ? 'End meeting' : 'Finish ending the meeting'}
                      </button>
                    )}
                    {/* Once a meeting has ended, its report is the main thing left to do, so Export moves up here. */}
                    {snapshot.meeting.status === 'closed' && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy !== null}
                        onClick={() => void act('export', async () => { await api.downloadReport(snapshot.meeting.sessionId); return undefined; })}
                      >
                        <Icon name="download" />
                        {busy === 'export' ? 'Preparing...' : 'Export report (JSON)'}
                      </button>
                    )}
                  </div>
                </div>
                {view === 'detail' && messageLine}
                <Tabs<DetailTab>
                  label="Meeting sections"
                  idPrefix="meeting"
                  tabs={[
                    { id: 'overview', label: 'Overview' },
                    { id: 'participants', label: `Participants (${snapshot.participants.length})` },
                    ...(showRecordings ? [{ id: 'recordings' as const, label: 'Recordings' }] : []),
                  ]}
                  current={shownDetailTab}
                  onChange={setDetailTab}
                />
                {/* The call comes first and takes the full width; Details is a strip under it. */}
                <TabPanel idPrefix="meeting" id="overview" current={shownDetailTab} className="stack">
                  <div className="overview">
                    {hasStage && (
                      <section className="stage live" aria-label="Live call">
                        <LiveStage key={snapshot.meeting.sessionId} sessionId={snapshot.meeting.sessionId} open={snapshot.meeting.status === 'open'} />
                      </section>
                    )}
                    <section className="card pad details" aria-labelledby="details-heading">
                      <h2 id="details-heading">Details</h2>
                      <dl className="facts">
                        <div><dt>Created</dt><dd>{timeOf(snapshot.meeting.createdAt)}</dd></div>
                        <div><dt>Ended</dt><dd>{snapshot.meeting.closedAt ? timeOf(snapshot.meeting.closedAt) : 'Not yet'}</dd></div>
                        <div><dt>Notice version</dt><dd>{snapshot.notice.version}{localTest ? ' (local test placeholder, not a recording notice)' : ''}</dd></div>
                        <div>
                          <dt>Recording</dt>
                          <dd>{!snapshot.meeting.recordingEnabled ? RECORDING_TEXT.disabled : snapshot.meeting.recordingOn ? 'On' : 'Off'}</dd>
                        </div>
                      </dl>
                      {/* The session ID and the report built from it share one line, the export on the right edge. */}
                      <div className="session-row">
                        <dl className="facts">
                          <div><dt>Session ID</dt><dd className="mono">{snapshot.meeting.sessionId}</dd></div>
                        </dl>
                        {snapshot.meeting.status !== 'closed' && (
                          <button
                            type="button"
                            className="secondary small"
                            disabled={busy !== null}
                            onClick={() => void act('export', async () => { await api.downloadReport(snapshot.meeting.sessionId); return undefined; })}
                          >
                            <Icon name="download" size={14} />
                            {busy === 'export' ? 'Preparing...' : 'Export report (JSON)'}
                          </button>
                        )}
                      </div>
                    </section>
                  </div>
                </TabPanel>
                <TabPanel idPrefix="meeting" id="participants" current={shownDetailTab} className="stack">
                  <section className="card table-card" aria-labelledby="participants-heading">
                    <h2 id="participants-heading" className="visually-hidden">Participants</h2>
                    {snapshot.participants.length === 0 ? (
                      <p className="card-body muted">
                        {snapshot.meeting.status === 'open'
                          ? 'No one has joined yet. Create a guest link and send it to someone.'
                          : 'No one joined this meeting.'}
                      </p>
                    ) : (
                      <div className="table-wrap">
                        <table>
                          <caption className="visually-hidden">Participants</caption>
                          <thead>
                            <tr>
                              <th scope="col">Participant</th>
                              <th scope="col">Decision</th>
                              <th scope="col">Consent Ledger confirmation</th>
                              <th scope="col">
                                <span className="th-tip">
                                  Recording permission
                                  <InfoTip
                                    below
                                    about="About decisions"
                                    text="Participants choose Accept, Decline, or Withdraw on their own meeting page. This host view shows their saved choices."
                                  />
                                </span>
                              </th>
                              <th scope="col">Actual recording</th>
                            </tr>
                          </thead>
                          <tbody>
                            {snapshot.participants.map((person) => (
                              <tr key={person.participantId}>
                                <th scope="row">{person.displayName}<span className="detail mono">{person.participantId}</span></th>
                                <td>
                                  {person.decision ? (
                                    <span className="inline">
                                      <Pill tone={CHOICE_TONE[person.decision.choice]}>{CHOICE_TEXT[person.decision.choice]}</Pill>
                                      {/* Each saved choice is a revision; from the second one on, they changed their mind. */}
                                      {person.decision.revision > 1 && (
                                        <InfoTip
                                          icon="rotate"
                                          about={`${person.displayName}'s choice`}
                                          text={person.decision.revision === 2 ? 'Changed once' : `Changed ${person.decision.revision - 1} times`}
                                        />
                                      )}
                                    </span>
                                  ) : <span className="muted">Not answered</span>}
                                </td>
                                <td>
                                  {person.confirmation ? (
                                    <span className="inline">
                                      {person.confirmation.state === 'confirmed' && <span className="ok-mark"><Icon name="check" size={14} /></span>}
                                      {CONFIRMATION_TEXT[person.confirmation.state]}
                                    </span>
                                  ) : <span className="muted">Not sent</span>}
                                  {person.confirmation?.recordId && <span className="detail mono">{person.confirmation.recordId}</span>}
                                </td>
                                <td>
                                  {person.permission.allowed ? <span className="ok-text">Allowed</span> : <span className="strong">Blocked</span>}
                                  {!person.permission.allowed && <span className="detail">{BLOCKED_TEXT[person.permission.because ?? 'unavailable']}</span>}
                                </td>
                                <td>{RECORDING_TEXT[person.recording.state]}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </section>
                </TabPanel>
                {snapshot.meeting.recordingEnabled && (
                  <TabPanel idPrefix="meeting" id="recordings" current={shownDetailTab}>
                    <RecordingsPanel key={snapshot.meeting.sessionId} sessionId={snapshot.meeting.sessionId} />
                  </TabPanel>
                )}
              </>
            )}
          </div>
        </TabPanel>

        <TabPanel idPrefix="host" id="guests" current={tab} className="stack">
          <GuestsPanel poll={guestPoll} meetingOpen={active?.status === 'open'} onSignedOut={onSignedOut} />
          {localTest && (
            <p className="hint with-info">
              <Icon name="info" size={14} />
              Tabs in the same browser profile share a sign-in.
            </p>
          )}
        </TabPanel>
      </main>

      <dialog ref={dialog} className="modal" aria-labelledby="create-heading" onClose={() => setCreating(false)}>
        <form onSubmit={create}>
          <div className="modal-header">
            <h2 id="create-heading">New meeting</h2>
            <button type="button" className="icon-button" aria-label="Close" onClick={() => setCreating(false)}>
              <Icon name="x" />
            </button>
          </div>
          <div className="modal-body">
            <div className="field">
              <label htmlFor="label">Meeting name (optional)</label>
              <input
                id="label"
                value={label}
                maxLength={60}
                placeholder="e.g. Design review"
                onChange={(event) => setLabel(event.target.value)}
              />
            </div>
            {/* Who to expect, from the guest list the Guests tab already polls: guests signed in now
                are added when it starts, unused links join when they are opened. */}
            <section className="expected" aria-labelledby="expected-heading">
              <h3 id="expected-heading">Who will be in this meeting</h3>
              {guestList === undefined ? (
                <p className="hint" role="status">Loading guests...</p>
              ) : (
                <ul className="expected-list">
                  {signedInGuests.map((guest) => (
                    <li key={guest.participantId}>
                      <Avatar name={guest.displayName ?? '?'} />
                      <span className="expected-name">{guest.displayName}</span>
                      <Pill tone="success">At start</Pill>
                    </li>
                  ))}
                  {unusedLinks > 0 && (
                    <li>
                      <span className="avatar ghost" aria-hidden="true"><Icon name="link" size={12} /></span>
                      <span className="expected-name">{unusedLinks === 1 ? '1 unused guest link' : `${unusedLinks} unused guest links`}</span>
                      <Pill>When opened</Pill>
                    </li>
                  )}
                  {signedInGuests.length === 0 && unusedLinks === 0 && (
                    <li>
                      <span className="avatar ghost" aria-hidden="true"><Icon name="link" size={12} /></span>
                      <span className="expected-name muted">No guests yet. Create links on the Guests tab.</span>
                    </li>
                  )}
                  <li className="expected-note">
                    <Icon name="info" size={14} />
                    <span>Terminal invitees join too. They aren't listed here.</span>
                  </li>
                </ul>
              )}
            </section>
            {creating && message && (
              <p className={message.kind} role={message.kind === 'error' ? 'alert' : 'status'}>{message.text}</p>
            )}
          </div>
          <div className="modal-footer">
            <button type="button" className="secondary" onClick={() => setCreating(false)}>Cancel</button>
            <button type="submit" className="primary" disabled={busy !== null || active !== undefined}>
              {busy === 'create' ? 'Creating...' : 'Create meeting'}
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}
