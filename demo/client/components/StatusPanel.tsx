import {
  BLOCKED_TEXT,
  CHOICE_TEXT,
  CONFIRMATION_DETAIL,
  CONFIRMATION_TEXT,
  RECORDING_TEXT,
  type ParticipantStatus,
} from '../../shared/contracts';
import { pendingText, type PendingDecision } from '../../shared/decision-flow';
import { timeOf } from '../api';

type Props = {
  self: ParticipantStatus;
  noticeVersion: string;
  /** The choice this page has sent and not yet settled. */
  pending: PendingDecision | null;
  updatedAt?: Date;
  /** Set while the latest status read failed: the values below are then the last ones known. */
  stale: boolean;
};

export function StatusPanel({ self, noticeVersion, pending, updatedAt, stale }: Props) {
  const { decision, confirmation, permission, recording } = self;
  return (
    <section className="card pad status-card" aria-labelledby="status-heading">
      <h2 id="status-heading">Status</h2>
      {stale && (
        <p className="warning" role="alert">
          The server cannot be reached. These values are from {timeOf(updatedAt)} and may have changed since.
        </p>
      )}
      <dl className="rows">
        <div>
          <dt>Decision</dt>
          <dd>
            {decision ? CHOICE_TEXT[decision.choice] : 'Not answered'}
            {pending && <span className="detail">{pendingText(pending)}</span>}
          </dd>
        </div>
        <div>
          <dt>Consent Ledger confirmation</dt>
          <dd>
            {confirmation ? CONFIRMATION_TEXT[confirmation.state] : 'Not sent'}
            {confirmation && <span className="detail">{CONFIRMATION_DETAIL[confirmation.state]}</span>}
          </dd>
        </div>
        <div>
          <dt>Recording permission</dt>
          <dd>
            {permission.allowed ? 'Allowed' : 'Blocked'}
            <span className="detail">
              {permission.allowed
                ? 'Your acceptance is saved and Consent Ledger confirmed its receipt.'
                : BLOCKED_TEXT[permission.because ?? 'unavailable']}
            </span>
          </dd>
        </div>
        <div>
          <dt>Actual recording</dt>
          <dd>
            {RECORDING_TEXT[recording.state]}
            <span className="detail">
              {recording.state === 'disabled'
                ? 'This server does not record. Nothing is recorded, whatever you choose.'
                : 'This is what the server last saw; it is never shown as stopped without a final report.'}
            </span>
          </dd>
        </div>
      </dl>
      <dl className="rows facts-rows">
        <div><dt>Notice version</dt><dd>{noticeVersion}</dd></div>
        <div><dt>Decision revision</dt><dd>{decision?.revision ?? 'None'}</dd></div>
        <div><dt>Consent Ledger record ID</dt><dd className="mono">{confirmation?.recordId ?? 'Not available'}</dd></div>
        <div><dt>Saved by the server</dt><dd>{decision ? timeOf(decision.savedAt) : 'Not yet'}</dd></div>
        <div><dt>Last status update</dt><dd>{timeOf(updatedAt)}</dd></div>
      </dl>
    </section>
  );
}
