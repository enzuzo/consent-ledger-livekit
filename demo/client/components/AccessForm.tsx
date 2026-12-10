import { useEffect, useRef, useState, type FormEvent } from 'react';
import { APPLICATION, NAME_RULE_TEXT, cleanDisplayName } from '../../shared/contracts';
import { UnreachableError, api, errorCode, problemText } from '../api';
import { Icon } from './ui';
import { MeetingSkeleton } from './WaitingView';

type Props = {
  /** The code from the guest link this page was opened with. It stays in memory and is never shown. */
  guestCode?: string;
  /**
   * Sets the guest link aside for good. No longer called: the form now keeps the link's code in
   * memory while a code is typed, so the person can go back to joining as a guest.
   */
  onForgetGuestCode(): void;
  onSignedIn(): void;
};

export function AccessForm({ guestCode, onSignedIn }: Props) {
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  // The typed code is a guest invitation, which its holder uses together with a name.
  const [nameRequired, setNameRequired] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const codeField = useRef<HTMLInputElement>(null);
  // Set just before the form changes shape, so focus moves to the new field instead of being lost.
  const moveFocus = useRef(false);
  // The person chose to type a code instead of using their guest link. The link's code stays in
  // memory (never in the address bar or storage) so they can go back; it is cleared on sign-in.
  const [typingCode, setTypingCode] = useState(false);
  const fromLink = guestCode !== undefined && !typingCode;
  const asGuest = fromLink || nameRequired;

  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    (asGuest ? nameField : codeField).current?.focus();
  }, [asGuest]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // The server's own rule, so a name it would refuse is caught before anything is sent.
    const displayName = asGuest ? cleanDisplayName(name) : undefined;
    if (asGuest && displayName === undefined) {
      setMessage({ kind: 'error', text: NAME_RULE_TEXT });
      nameField.current?.focus();
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      // Sent in the request body, never in the address bar.
      await api.signIn(fromLink ? guestCode : code, displayName);
      setCode('');
      setName('');
      onSignedIn();
    } catch (failure) {
      const reason = errorCode(failure);
      if (reason === 'name-required' && !asGuest) {
        // A guest invitation: nothing was used up, and the server waits for the holder's name.
        moveFocus.current = true;
        setNameRequired(true);
        setMessage({ kind: 'info', text: 'This invitation lets you choose your name. Type it to join.' });
      } else if (reason === 'invalid-code' && fromLink) {
        setMessage({
          kind: 'error',
          text: 'This guest link is not valid. It may have been used already, revoked, or expired. Ask your host for a new link.',
        });
      } else {
        if (reason === 'invalid-name') nameField.current?.focus();
        // A code works once: without an answer it may already be used, and its session lost with the answer.
        const what = fromLink ? 'link' : 'code';
        setMessage({
          kind: 'error',
          text: failure instanceof UnreachableError
            ? `The server did not answer, so your ${what} may already have been used. ${asGuest ? 'Try' : 'Enter'} it once more; `
              + `if it is refused, ask the organizer for a new ${what}.`
            : problemText(failure),
        });
      }
    } finally {
      setBusy(false);
    }
  }

  function switchToCode() {
    moveFocus.current = true;
    setName('');
    setMessage(null);
    // A guest link is set aside (kept for Back); a typed code stays in its field to be corrected.
    if (fromLink) setTypingCode(true);
    else setNameRequired(false);
  }

  function backToGuestLink() {
    moveFocus.current = true;
    setCode('');
    setMessage(null);
    setNameRequired(false);
    setTypingCode(false);
  }

  return (
    <div className="access-scene">
      {/* A faded outline of the meeting page behind the form, showing what comes after signing in. */}
      <div className="access-backdrop" aria-hidden="true">
        <MeetingSkeleton className="page" />
      </div>
      <main className="access">
        <h1 className="visually-hidden">{APPLICATION}</h1>
        <form onSubmit={submit} className="card access-card" aria-labelledby="access-heading">
          <h2 id="access-heading">{asGuest ? 'Join as a guest' : 'Sign in'}</h2>
          {asGuest ? (
            <div className="field">
              <label htmlFor="displayName">Your name</label>
              <input
                id="displayName"
                name="displayName"
                ref={nameField}
                placeholder="e.g. Maria"
                value={name}
                onChange={(event) => setName(event.target.value)}
                autoComplete="nickname"
                maxLength={60}
                required
                aria-describedby="name-help"
              />
              <p id="name-help" className="hint balanced">
                A private meeting that asks for recording consent through Enzuzo Consent Ledger. Invite only; it doesn't verify identity.
              </p>
            </div>
          ) : (
            <div className="field">
              <label htmlFor="code">Invitation code</label>
              <input
                id="code"
                name="code"
                ref={codeField}
                className="mono"
                placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                maxLength={80}
                required
                aria-describedby="code-help"
              />
              <p id="code-help" className="hint balanced">
                A private meeting that asks for recording consent through Enzuzo Consent Ledger. Invite only; it doesn't verify identity.
              </p>
            </div>
          )}
          <button type="submit" className="primary" disabled={busy || (asGuest ? name : code).trim() === ''}>
            {asGuest ? (busy ? 'Joining...' : 'Join') : busy ? 'Checking...' : 'Continue'}
          </button>
          {message && <p className={message.kind} role={message.kind === 'error' ? 'alert' : 'status'}>{message.text}</p>}
          {asGuest && (
            <button type="button" className="link" onClick={switchToCode} disabled={busy}>
              {fromLink ? 'I have an invitation code instead' : 'Use a different code'}
            </button>
          )}
          {typingCode && (
            <button type="button" className="link with-icon back-to-guest" onClick={backToGuestLink} disabled={busy}>
              <Icon name="arrow-left" size={14} />
              Back to join as a guest
            </button>
          )}
        </form>
      </main>
    </div>
  );
}
