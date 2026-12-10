import { useEffect, useState } from 'react';
import { GUEST_STATUS_TEXT, type GuestInfo, type GuestInvitation, type GuestList, type GuestStatus } from '../../shared/contracts';
import { ApiError, UnreachableError, api, problemText, type Poll } from '../api';
import { EmptyPreview, GUEST_TONE, Icon, InfoTip, Message, Pill, dateTimeOf } from './ui';

type Props = {
  /** The guest list, polled by the host page so the New meeting dialog can show it too. */
  poll: Poll<GuestList>;
  /** A meeting is open, so a guest who signs in joins it at once. */
  meetingOpen: boolean;
  /** The server no longer recognizes this browser's session. */
  onSignedOut(): void;
};

// Revoked and expired links have nothing left to revoke.
const REVOCABLE: GuestStatus[] = ['waiting', 'joined', 'left'];

// Links that no longer work, listed last.
const DEAD: GuestStatus[] = ['revoked', 'expired'];

const fieldId = (participantId: string) => `guest-link-${participantId}`;

/** One row of the table: a guest from the server, a link created on this page, or both. */
type Row = { participantId: string; guest?: GuestInfo; invitation?: GuestInvitation };

/** The host's guest links: creating one per person, watching who joined, and revoking them. */
export function GuestsPanel({ poll, meetingOpen, onSignedOut }: Props) {
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  // The server keeps only a hash of each code, so a new link can be shown only here, now. The
  // links stay in this component's state, newest first, until the page is reloaded, so creating
  // another one never hides a link that was not copied yet.
  const [created, setCreated] = useState<GuestInvitation[]>([]);
  const [copyNote, setCopyNote] = useState<{ participantId: string; text: string } | null>(null);
  // UI only: which hidden link is showing its "Lost it?" hint, cleared after a few seconds.
  const [lostHint, setLostHint] = useState<string | null>(null);

  useEffect(() => {
    if (!lostHint) return;
    const timer = window.setTimeout(() => setLostHint(null), 4_000);
    return () => window.clearTimeout(timer);
  }, [lostHint]);
  const newest = created[0]?.participantId;

  useEffect(() => {
    if (poll.error instanceof ApiError && poll.error.status === 401) onSignedOut();
  }, [poll.error, onSignedOut]);

  // Focus moves to the newest link, which selects it, so the host can copy it at once.
  useEffect(() => {
    if (newest) document.getElementById(fieldId(newest))?.focus();
  }, [newest]);

  async function act(name: string, task: () => Promise<string | undefined>, unanswered?: string) {
    setBusy(name);
    setMessage(null);
    try {
      const done = await task();
      if (done) setMessage({ kind: 'info', text: done });
    } catch (error) {
      setMessage({ kind: 'error', text: error instanceof UnreachableError && unanswered ? unanswered : problemText(error) });
    } finally {
      setBusy(null);
      poll.refresh();
    }
  }

  function create() {
    void act('create', async () => {
      const invitation = await api.createGuest();
      setCopyNote(null);
      setCreated((links) => [invitation, ...links]);
      return undefined;
    }, 'The server did not answer, so a link may have been created that this page cannot show. If a new guest who has '
      + 'not joined appears below, revoke it, then create another link.');
  }

  function revoke(guest: GuestInfo) {
    if (!window.confirm('Revoke this guest? Their link stops working, they are signed out, and they leave the call within a '
      + 'few seconds.')) return;
    void act(`revoke:${guest.participantId}`, async () => {
      const result = await api.revokeGuest(guest.participantId);
      // A link that no longer works is not offered for copying.
      setCreated((links) => links.filter((link) => link.participantId !== guest.participantId));
      return result.message;
    });
  }

  async function copy(link: GuestInvitation) {
    try {
      await navigator.clipboard.writeText(link.link);
      setCopyNote({ participantId: link.participantId, text: 'Copied.' });
    } catch {
      // No clipboard here (as on a page served over plain HTTP), or the browser refused.
      const field = document.getElementById(fieldId(link.participantId)) as HTMLInputElement | null;
      field?.focus();
      field?.select();
      setCopyNote({ participantId: link.participantId, text: 'Select the link and copy it.' });
    }
  }

  const guests = poll.data?.guests;
  // Links created on this page come first, newest first, matched to the server's rows by participant ID.
  const createdIds = new Set(created.map((link) => link.participantId));
  const rows: Row[] = [
    ...created.map((invitation) => ({
      participantId: invitation.participantId,
      invitation,
      guest: guests?.find((guest) => guest.participantId === invitation.participantId),
    })),
    ...(guests ?? [])
      .filter((guest) => !createdIds.has(guest.participantId))
      .map((guest) => ({ participantId: guest.participantId, guest }))
      // Display order only: links that no longer work sink to the bottom; the rest keep the
      // server's order (newest first).
      .sort((a, b) => Number(DEAD.includes(a.guest.status)) - Number(DEAD.includes(b.guest.status))),
  ];

  const createButton = (
    <button type="button" className="primary" disabled={busy !== null} onClick={create}>
      <Icon name="plus" />
      {busy === 'create' ? 'Creating...' : 'Create guest link'}
    </button>
  );

  return (
    <section className="stack" aria-labelledby="guests-heading">
      <div className="page-header">
        <div>
          <h1 id="guests-heading">Guests</h1>
          <p className="lead">Each link is for one person and works once, for 24 hours.</p>
        </div>
        {rows.length > 0 && <div className="actions">{createButton}</div>}
      </div>
      {message && <Message kind={message.kind} text={message.text} onDismiss={() => setMessage(null)} />}
      {guests === undefined && (
        <p className="card pad" role="status">{poll.error ? problemText(poll.error) : 'Loading guest links...'}</p>
      )}
      {guests !== undefined && rows.length === 0 && (
        <EmptyPreview columns={['Guest', 'Link', 'Status', 'Link expires']} pillColumn={2}>
          <h2>No guests yet</h2>
          <p className="muted">Create a link for each person you want to invite.</p>
          {createButton}
        </EmptyPreview>
      )}

      {rows.length > 0 && (
        <div className="card table-card">
          <div className="table-wrap">
            <table className="guests">
              <caption className="visually-hidden">Guest links</caption>
              <thead>
                <tr>
                  <th scope="col">Guest</th>
                  <th scope="col">
                    <span className="th-tip">
                      Invitation code
                      <InfoTip about="About invitation codes" text="Shown only once, right after you create it." />
                    </span>
                  </th>
                  <th scope="col">Status</th>
                  <th scope="col">Link expires</th>
                  <th scope="col"><span className="visually-hidden">Action</span></th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ participantId, guest, invitation }) => {
                  const status: GuestStatus = guest?.status ?? 'waiting';
                  // A new link is offered for copying until it is used, revoked, or expired.
                  const fresh = invitation !== undefined && status === 'waiting';
                  const note = copyNote?.participantId === participantId ? copyNote.text : null;
                  const copied = note === 'Copied.';
                  const target: GuestInfo = guest ?? {
                    participantId,
                    displayName: null,
                    status,
                    createdAt: '',
                    expiresAt: invitation?.expiresAt ?? '',
                  };
                  return (
                    <tr key={participantId} className={fresh ? 'new-row' : undefined}>
                      <th scope="row" id={`guest-row-${participantId}`}>
                        <span className="inline">
                          {guest?.displayName ?? <span className={fresh ? undefined : 'muted'}>{fresh ? 'New guest' : 'No name yet'}</span>}
                        </span>
                        <span className="detail mono">{participantId}</span>
                      </th>
                      <td className="link-cell">
                        {fresh && invitation ? (
                          <>
                            <div className="copy-row">
                              <label htmlFor={fieldId(participantId)} className="visually-hidden">Guest link for {participantId}</label>
                              <input
                                id={fieldId(participantId)}
                                className="mono"
                                value={invitation.link}
                                readOnly
                                onFocus={(event) => event.currentTarget.select()}
                                aria-describedby={`${fieldId(participantId)}-help`}
                              />
                              <button type="button" className="primary small copy-button" onClick={() => void copy(invitation)}>
                                <Icon name={copied ? 'check' : 'copy'} size={14} />
                                {copied ? 'Copied' : 'Copy link'}
                              </button>
                            </div>
                            <p id={`${fieldId(participantId)}-help`} className="hint">
                              Copy it now. It can't be shown again after you reload this page. Send it privately to one person.
                            </p>
                            {/* Copied shows on the button; screen readers hear it here. Only the fallback needs a visible line. */}
                            <span className="visually-hidden" role="status">{copied ? note : ''}</span>
                            {note && !copied && <p className="info copy-note" role="status">{note}</p>}
                          </>
                        ) : status === 'waiting' ? (
                          // The same box a new link sits in, drawn locked: the link exists but can't be shown
                          // again. Clicking it says what to do instead, for a few seconds.
                          <button
                            type="button"
                            className={lostHint === participantId ? 'link-masked hidden-link showing' : 'link-masked hidden-link'}
                            onClick={() => setLostHint(participantId)}
                          >
                            <Icon name="lock" size={14} />
                            {lostHint === participantId ? (
                              <span className="mask-hint" role="status">Lost it? Revoke and create a new one.</span>
                            ) : (
                              <>
                                <MaskBars />
                                <span className="mask-label">Hidden</span>
                              </>
                            )}
                          </button>
                        ) : status === 'joined' || status === 'left' ? (
                          <div className="link-masked used">
                            <Icon name="check" size={14} />
                            <MaskBars />
                            <span className="mask-label">Used</span>
                          </div>
                        ) : (
                          <div className="link-masked dead">
                            <Icon name="ban" size={14} />
                            <MaskBars />
                            <span className="mask-label">No longer works</span>
                          </div>
                        )}
                      </td>
                      <td><Pill tone={GUEST_TONE[status]}>{GUEST_STATUS_TEXT[status]}</Pill></td>
                      <td className="nowrap">{dateTimeOf(guest?.expiresAt ?? invitation?.expiresAt)}</td>
                      <td className="cell-action">
                        {REVOCABLE.includes(status) && (
                          <button
                            type="button"
                            className="secondary small"
                            disabled={busy !== null}
                            aria-describedby={`guest-row-${participantId}`}
                            onClick={() => revoke(target)}
                          >
                            {busy === `revoke:${participantId}` ? 'Revoking...' : 'Revoke'}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}

/** The skeleton bars standing in for a link that is not shown. */
function MaskBars() {
  return (
    <>
      <span className="skeleton mask-bar" aria-hidden="true" />
      <span className="skeleton mask-bar short" aria-hidden="true" />
    </>
  );
}
