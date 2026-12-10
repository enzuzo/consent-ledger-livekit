import type { ReactNode } from 'react';
import type { Role } from '../../shared/contracts';
import { ApiError, UnreachableError, timeOf } from '../api';
import { Avatar, Icon, ThemeToggle } from './ui';

export type ConnectionStatus = { text: string; tone: 'ok' | 'pending' | 'warning' };

type Props = {
  /** Who is signed in. Left out while that is not known yet, which shows grey placeholders. */
  viewer?: { displayName: string; role: Role };
  /** How the page's check-ins with the server are going. */
  connection?: { error?: Error; updatedAt?: Date };
  /** A status to show as it is, for pages that have no check-in of their own yet. */
  status?: ConnectionStatus;
  /** Shown only when given, that is, only when signed in. */
  onSignOut?(): void;
  /** Signed out: the wordmark and the LiveKit tag only. */
  signedOut?: boolean;
  /** A second row under the bar, such as the host's tabs. */
  children?: ReactNode;
};

export function connectionText({ error, updatedAt }: NonNullable<Props['connection']>): ConnectionStatus {
  if (error instanceof UnreachableError || (error instanceof ApiError && error.status >= 500)) {
    return {
      text: `Server unreachable. Last update ${timeOf(updatedAt)}; what this page shows may be out of date.`,
      tone: 'warning',
    };
  }
  if (!updatedAt) return { text: 'Connecting to the server...', tone: 'pending' };
  return { text: `Server connected. Updated ${timeOf(updatedAt)}.`, tone: 'ok' };
}

function StatusMark({ tone }: { tone: ConnectionStatus['tone'] }) {
  if (tone === 'warning') return <Icon name="warning" size={14} />;
  if (tone === 'pending') return <span className="spinner" aria-hidden="true" />;
  return <span className="connection-dot" aria-hidden="true" />;
}

export function TopBar({ viewer, connection, status: given, onSignOut, signedOut, children }: Props) {
  const status = given ?? (connection ? connectionText(connection) : undefined);
  return (
    <header className="topbar">
      <div className="topbar-row">
        <div className="topbar-left">
          <span className="wordmark">Consent Ledger</span>
          {signedOut ? (
            <span className="tag">LiveKit</span>
          ) : (
            <>
              <span className="slash" aria-hidden="true">/</span>
              {viewer ? (
                <span className="who who-pill">
                  <Avatar name={viewer.displayName} />
                  <span className="who-name">{viewer.displayName}</span>
                  <span className="who-role">{viewer.role === 'host' ? 'Host' : 'Participant'}</span>
                </span>
              ) : (
                <span className="who" aria-hidden="true">
                  <span className="skeleton skeleton-avatar" />
                  <span className="skeleton skeleton-name" />
                  <span className="skeleton skeleton-pill" />
                </span>
              )}
            </>
          )}
        </div>
        <div className="topbar-right">
          {status && (
            <p className={`connection tone-${status.tone}`} role="status">
              <StatusMark tone={status.tone} />
              <span>{status.text}</span>
            </p>
          )}
          <ThemeToggle />
          {onSignOut && <button type="button" className="secondary small" onClick={onSignOut}>Sign out</button>}
        </div>
      </div>
      {children && <div className="topbar-row topbar-tabs">{children}</div>}
    </header>
  );
}
