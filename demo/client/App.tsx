import { useCallback, useEffect, useRef, useState } from 'react';
import { APPLICATION } from '../shared/contracts';
import { api, problemText, setCsrfToken, usePolling } from './api';
import { AccessForm } from './components/AccessForm';
import { HostPanel } from './components/HostPanel';
import { MeetingView } from './components/MeetingView';
import { TopBar } from './components/TopBar';
import { WaitingView } from './components/WaitingView';
import { DismissibleBanner } from './components/ui';

type Props = {
  /** The invitation code from the guest link this page was opened with, if any. */
  guestCode?: string;
};

export function App({ guestCode: openedWith }: Props) {
  const me = usePolling('me', api.me, 5_000);
  const signedIn = me.data?.signedIn ? me.data : undefined;
  const refresh = me.refresh;
  // The guest link's code, in memory only, until it is used or set aside.
  const [guestCode, setGuestCode] = useState(openedWith);
  // The page was opened with a guest link while this browser was already signed in.
  const [linkSetAside, setLinkSetAside] = useState(false);
  const answered = useRef(false);

  useEffect(() => {
    setCsrfToken(signedIn?.csrfToken ?? '');
  }, [signedIn?.csrfToken]);

  useEffect(() => {
    if (!me.data) return;
    const first = !answered.current;
    answered.current = true;
    if (!me.data.signedIn) {
      setLinkSetAside(false);
    } else if (guestCode !== undefined) {
      // A signed-in browser is never signed out for a link, so the link is set aside. That is news
      // only when the browser was signed in as the page opened, not when the link just signed it in.
      setGuestCode(undefined);
      if (first) setLinkSetAside(true);
    }
  }, [me.data, guestCode]);

  const signOut = useCallback(() => {
    void api.signOut().catch(() => undefined).finally(refresh);
  }, [refresh]);

  const localTest = me.data?.localTest ? (
    <DismissibleBanner tone="warning" icon="warning" role="status">
      Local testing: Consent Ledger receipts are simulated, and the recording notice is a placeholder. All data resets when this server stops. Nothing is recorded{me.data.signedIn && me.data.mediaEnabled ? ', but live audio and video are real' : ''}.
    </DismissibleBanner>
  ) : null;

  const linkNotice = linkSetAside && signedIn ? (
    <div className="banner guest-notice">
      <p role="status">
        You opened a guest link, but this browser is already signed in as {signedIn.displayName}. To join as a guest, open
        the link again in a different browser or browser profile, or sign out first and then open the link again.
      </p>
      <button type="button" className="link" onClick={() => setLinkSetAside(false)}>Dismiss</button>
    </div>
  ) : null;

  if (!me.data) {
    return (
      <div className="shell">
        <TopBar
          status={me.error
            ? { text: `${problemText(me.error)} This page keeps trying.`, tone: 'warning' }
            : { text: 'Connecting to the server...', tone: 'pending' }}
        />
        <main className="page">
          <h1 className="visually-hidden">{APPLICATION}</h1>
        </main>
      </div>
    );
  }
  if (!signedIn) {
    return (
      <>
        <TopBar signedOut />
        {localTest}
        <AccessForm guestCode={guestCode} onForgetGuestCode={() => setGuestCode(undefined)} onSignedIn={refresh} />
      </>
    );
  }

  if (signedIn.role === 'host') {
    return (
      <HostPanel
        viewer={{ displayName: signedIn.displayName, role: 'host' }}
        meetings={signedIn.meetings}
        recordingEnabled={signedIn.recordingEnabled}
        localTest={me.data.localTest === true}
        connection={{ error: me.error, updatedAt: me.updatedAt }}
        notices={<>{localTest}{linkNotice}</>}
        onSignOut={signOut}
        onSignedOut={refresh}
        onChanged={refresh}
      />
    );
  }

  const viewer = { displayName: signedIn.displayName, role: 'participant' as const };
  // The newest meeting that is still running; otherwise the newest one.
  const meeting = signedIn.meetings.find((item) => item.status !== 'closed') ?? signedIn.meetings[0];
  if (!meeting) {
    return (
      <>
        <TopBar viewer={viewer} connection={{ error: me.error, updatedAt: me.updatedAt }} onSignOut={signOut} />
        {localTest}
        {linkNotice}
        <WaitingView />
      </>
    );
  }
  return (
    <MeetingView
      key={meeting.sessionId}
      viewer={viewer}
      meeting={meeting}
      earlier={signedIn.meetings.filter((item) => item.sessionId !== meeting.sessionId)}
      notices={<>{localTest}{linkNotice}</>}
      localTest={me.data.localTest === true}
      onSignOut={signOut}
      onSignedOut={refresh}
    />
  );
}
