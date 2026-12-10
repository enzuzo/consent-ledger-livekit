import type { ReactNode } from 'react';
import { Icon } from './ui';

/**
 * A faded outline of the participant's meeting page: title, tabs, the call area, and the notice
 * card. `children` sits inside the call area. The shapes are hidden from screen readers.
 */
export function MeetingSkeleton({ children, className }: { children?: ReactNode; className?: string }) {
  return (
    <div className={className ? `meeting-skeleton ${className}` : 'meeting-skeleton'}>
      <div className="sk-title-row" aria-hidden="true">
        <span className="skeleton sk-title" />
        <span className="skeleton sk-pill" />
      </div>
      <div className="sk-tabs" aria-hidden="true">
        <span className="skeleton sk-tab" />
        <span className="skeleton sk-tab wide" />
      </div>
      <div className="meeting-grid">
        <div className="sk-stage">{children}</div>
        <div className="card pad sk-card" aria-hidden="true">
          <span className="skeleton sk-line" />
          <span className="skeleton sk-line short" />
          <span className="sk-notice" />
          <span className="skeleton sk-button" />
          <span className="skeleton sk-button" />
        </div>
      </div>
    </div>
  );
}

/**
 * A participant who has signed in before any meeting started: the outline shows what will appear
 * here, with the message where the call will be.
 */
export function WaitingView() {
  return (
    <main className="page waiting-page">
      <MeetingSkeleton>
        <div className="empty-state" role="status">
          <span className="empty-icon"><Icon name="clock" size={18} /></span>
          <h1>No meeting has started for you yet</h1>
          <p>When the host starts a meeting, it opens here. This page checks every few seconds.</p>
        </div>
      </MeetingSkeleton>
    </main>
  );
}
