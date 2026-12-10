import { useState } from 'react';
import {
  CHOICE_TEXT,
  CONFIRMATION_TEXT,
  OUTCOME_TEXT,
  REASON_TEXT,
  type HistoryEntry,
  type MeetingSummary,
} from '../../shared/contracts';
import { api, problemText, timeOf } from '../api';
import { CHOICE_TONE, Icon, Pill } from './ui';

type Props = {
  sessionId: string;
  entries: HistoryEntry[];
  /** The viewer's other meetings, whose reports can also be downloaded. */
  earlier: MeetingSummary[];
};

export function HistoryPanel({ sessionId, entries, earlier }: Props) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function download(id: string) {
    setBusy(id);
    setError(null);
    try {
      await api.downloadReport(id);
    } catch (failure) {
      setError(problemText(failure));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="card table-card history-card" aria-labelledby="history-heading">
      <div className="card-header spread">
        <h2 id="history-heading">Your consent history</h2>
        <button type="button" className="secondary small" disabled={busy !== null} onClick={() => void download(sessionId)}>
          <Icon name="download" size={14} />
          {busy === sessionId ? 'Preparing...' : 'Export JSON'}
        </button>
      </div>
      {entries.length === 0 ? <p className="card-body muted">No choices yet in this meeting.</p> : (
        <div className="table-wrap">
          <table>
            <caption className="visually-hidden">Your choices in this meeting, newest first</caption>
            <thead>
              <tr>
                <th scope="col">Choice</th>
                <th scope="col">Revision</th>
                <th scope="col">Outcome</th>
                <th scope="col">Received</th>
                <th scope="col">Saved</th>
                <th scope="col">Consent Ledger</th>
                <th scope="col">Consent Ledger record ID</th>
              </tr>
            </thead>
            <tbody>
              {[...entries].reverse().map((entry) => (
                <tr key={entry.requestId}>
                  <th scope="row"><Pill tone={CHOICE_TONE[entry.choice]}>{CHOICE_TEXT[entry.choice]}</Pill></th>
                  <td>{entry.revision}</td>
                  <td>
                    {OUTCOME_TEXT[entry.outcome]}
                    {entry.reason && REASON_TEXT[entry.reason] && <span className="detail">{REASON_TEXT[entry.reason]}</span>}
                  </td>
                  <td className="nowrap">{timeOf(entry.receivedAt)}</td>
                  <td className="nowrap">{entry.savedAt ? timeOf(entry.savedAt) : <span className="muted">Not saved</span>}</td>
                  <td>{CONFIRMATION_TEXT[entry.confirmation]}</td>
                  <td className="mono">{entry.ledgerRecordId ?? <span className="muted">None</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {(earlier.length > 0 || error) && (
        <div className="card-footer history-footer">
          {earlier.length > 0 && (
            <div className="earlier">
              <h3>Earlier meetings</h3>
              <ul className="plain">
                {earlier.map((meeting) => (
                  <li key={meeting.sessionId}>
                    <span>{meeting.label}</span>
                    <button type="button" className="link" disabled={busy !== null} onClick={() => void download(meeting.sessionId)}>
                      {busy === meeting.sessionId ? 'Preparing...' : 'Export JSON'}
                      <span className="visually-hidden"> for {meeting.label}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {error && <p className="error" role="alert">{error}</p>}
        </div>
      )}
    </section>
  );
}
