import {
  CHOICE_TEXT,
  CONFIRMATION_TEXT,
  RECORDING_TEXT,
  availableChoices,
  type Choice,
  type ParticipantStatus,
} from '../../shared/contracts';
import type { DecisionMessage, PendingDecision } from '../../shared/decision-flow';
import { CHOICE_TONE, Icon, Pill } from './ui';

const BUTTON_TEXT: Record<Choice, string> = {
  accept: 'Accept recording',
  decline: 'Decline recording',
  withdraw: 'Withdraw permission',
};

type Props = {
  notice: { version: string; text: string };
  /** Local test mode: the notice is a placeholder, not a recording notice, and is labeled as one. */
  placeholder?: boolean;
  /** Whether the meeting still accepts choices. */
  open: boolean;
  current: Choice | null;
  /** The choice this page has sent and not yet settled. */
  pending: PendingDecision | null;
  message: DecisionMessage | null;
  onChoose(choice: Choice): void;
  /** The participant's current status, summarized under the choices. */
  summary?: Pick<ParticipantStatus, 'confirmation' | 'permission' | 'recording'>;
};

export function ConsentPanel({ notice, placeholder, open, current, pending, message, onChoose, summary }: Props) {
  return (
    <section className="card pad consent" aria-labelledby="consent-heading">
      <div>
        <h2 id="consent-heading">Recording notice</h2>
        <p className="hint notice-version">
          Notice version {notice.version}
          {placeholder && <> <span className="tag">Local test placeholder</span></>}
        </p>
        {placeholder && (
          <p className="hint">Simulated services: this text stands in for a recording notice during local testing. It is not a recording notice.</p>
        )}
      </div>
      <div className="notice" role="region" aria-label="Notice text" tabIndex={0}>{notice.text}</div>
      {/* The saved choice, the buttons, and any message, kept together as one group. */}
      <div className="consent-actions">
        {/* Shown once there is a choice to show; before that the buttons say it all. */}
        {current && (
          <div className="saved-state">
            <p className="saved-label">Your saved choice</p>
            <Pill tone={CHOICE_TONE[current]}>{CHOICE_TEXT[current]}</Pill>
          </div>
        )}
        {open ? (
          <div className="choices">
            {availableChoices(current).map((choice) => (
              <button
                key={choice}
                type="button"
                className={choice === 'accept' ? 'primary' : 'secondary'}
                // Disabled only until this page's own request is settled, by its answer or by a status
                // read, never while Consent Ledger confirms one.
                disabled={pending !== null}
                aria-busy={pending?.request.choice === choice}
                onClick={() => onChoose(choice)}
              >
                {pending?.request.choice === choice ? (pending.phase === 'sending' ? 'Sending...' : 'Checking...') : BUTTON_TEXT[choice]}
              </button>
            ))}
          </div>
        ) : (
          <p className="muted">This meeting has ended, so your choice can no longer change.</p>
        )}
        {/* A saved choice already shows in "Your saved choice", so its confirmation is for screen readers
            only. Warnings and errors (not saved, not known yet, a newer choice won) stay on screen. */}
        {message && (
          <p
            className={message.kind === 'info' ? 'visually-hidden' : message.kind}
            role={message.kind === 'info' ? 'status' : 'alert'}
          >
            {message.text}
          </p>
        )}
      </div>
      {summary && (
        <div className="summary">
          <dl>
            <div>
              <dt>Consent Ledger confirmation</dt>
              <dd>
                {summary.confirmation?.state === 'confirmed' && <span className="ok-mark"><Icon name="check" size={14} /></span>}
                {summary.confirmation ? CONFIRMATION_TEXT[summary.confirmation.state] : 'Not sent'}
              </dd>
            </div>
            <div>
              <dt>Recording permission</dt>
              <dd>
                {summary.permission.allowed && <span className="ok-mark"><Icon name="check" size={14} /></span>}
                {summary.permission.allowed ? 'Allowed' : 'Blocked'}
              </dd>
            </div>
            <div>
              <dt>Actual recording</dt>
              <dd>{RECORDING_TEXT[summary.recording.state]}</dd>
            </div>
          </dl>
        </div>
      )}
    </section>
  );
}
