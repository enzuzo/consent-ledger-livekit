import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { Choice, GuestStatus, MeetingStatus, RecordingState } from '../../shared/contracts';

// Small presentational pieces shared by the screens: pills, icons, tabs, and date formatting.

export type Tone = 'neutral' | 'success' | 'danger' | 'warning' | 'info' | 'dark';

/** A rounded status label. Colored tones get a leading dot. */
export function Pill({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  const dot = tone === 'success' || tone === 'danger' || tone === 'warning';
  return (
    <span className={`pill pill-${tone}`}>
      {dot && <span className="dot" aria-hidden="true" />}
      {children}
    </span>
  );
}

export const MEETING_TONE: Record<MeetingStatus, Tone> = {
  open: 'success',
  closing: 'warning',
  closed: 'neutral',
  'needs-attention': 'warning',
};

export const CHOICE_TONE: Record<Choice, Tone> = { accept: 'success', decline: 'danger', withdraw: 'neutral' };

export const GUEST_TONE: Record<GuestStatus, Tone> = {
  waiting: 'neutral',
  joined: 'success',
  left: 'neutral',
  revoked: 'danger',
  expired: 'neutral',
};

export const RECORDING_TONE: Record<RecordingState, Tone> = {
  disabled: 'neutral',
  'not-started': 'neutral',
  starting: 'warning',
  active: 'success',
  stopping: 'warning',
  finished: 'neutral',
  failed: 'danger',
  unknown: 'warning',
};

/** A date and time such as "Nov 24, 10:29 AM", for lists where the day matters. */
export function dateTimeOf(value: string | null | undefined): string {
  if (!value) return 'Not yet';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? 'unknown'
    : date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** The first letter of a name, for an avatar. */
export function Avatar({ name }: { name: string }) {
  return <span className="avatar" aria-hidden="true">{name.trim().charAt(0).toUpperCase() || '?'}</span>;
}

const ICONS = {
  'arrow-left': <><path d="m12 19-7-7 7-7" /><path d="M19 12H5" /></>,
  'arrow-right': <><path d="M5 12h14" /><path d="m12 5 7 7-7 7" /></>,
  'chevron-right': <path d="m9 18 6-6-6-6" />,
  plus: <><path d="M5 12h14" /><path d="M12 5v14" /></>,
  copy: <><rect x="8" y="8" width="14" height="14" rx="2" /><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" /></>,
  lock: <><rect x="3" y="11" width="18" height="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" /></>,
  check: <path d="M20 6 9 17l-5-5" />,
  download: <><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m7 10 5 5 5-5" /><path d="M12 15V3" /></>,
  record: <><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="3" /></>,
  stop: <rect x="6" y="6" width="12" height="12" rx="1.5" />,
  refresh: (
    <>
      <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" /><path d="M21 3v5h-5" />
      <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" /><path d="M8 16H3v5" />
    </>
  ),
  external: <><path d="M15 3h6v6" /><path d="M10 14 21 3" /><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /></>,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 16v-4" /><path d="M12 8h.01" /></>,
  warning: <><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" /><path d="M12 9v4" /><path d="M12 17h.01" /></>,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  x: <><path d="M18 6 6 18" /><path d="m6 6 12 12" /></>,
  link: <><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" /><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" /></>,
  rotate: <><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" /><path d="M21 3v5h-5" /></>,
  moon: <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />,
  sun: (
    <>
      <circle cx="12" cy="12" r="4" /><path d="M12 2v2" /><path d="M12 20v2" /><path d="m4.93 4.93 1.41 1.41" />
      <path d="m17.66 17.66 1.41 1.41" /><path d="M2 12h2" /><path d="M20 12h2" /><path d="m6.34 17.66-1.41 1.41" />
      <path d="m19.07 4.93-1.41 1.41" />
    </>
  ),
  ban: <><circle cx="12" cy="12" r="9" /><path d="m5.7 5.7 12.6 12.6" /></>,
} as const;

export type IconName = keyof typeof ICONS;

/** A decorative line icon. It is hidden from screen readers: the text beside it says the same. */
export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {ICONS[name]}
    </svg>
  );
}

type TabsProps<T extends string> = {
  /** Names the group of tabs for screen readers. */
  label: string;
  /** Prefix for the tab and panel element IDs, unique on the page. */
  idPrefix: string;
  tabs: { id: T; label: string }[];
  current: T;
  onChange(id: T): void;
};

/** A row of tabs. Left and Right arrow keys move between them, as screen reader users expect. */
export function Tabs<T extends string>({ label, idPrefix, tabs, current, onChange }: TabsProps<T>) {
  const buttons = useRef<Partial<Record<string, HTMLButtonElement | null>>>({});

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = tabs[(index + step + tabs.length) % tabs.length];
    onChange(next.id);
    buttons.current[next.id]?.focus();
  }

  return (
    <div className="tabs" role="tablist" aria-label={label}>
      {tabs.map((tab, index) => (
        <button
          key={tab.id}
          ref={(element) => { buttons.current[tab.id] = element; }}
          type="button"
          role="tab"
          id={`${idPrefix}-tab-${tab.id}`}
          aria-selected={tab.id === current}
          aria-controls={`${idPrefix}-panel-${tab.id}`}
          tabIndex={tab.id === current ? 0 : -1}
          onClick={() => onChange(tab.id)}
          onKeyDown={(event) => onKeyDown(event, index)}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}

type TabPanelProps = {
  idPrefix: string;
  id: string;
  current: string;
  className?: string;
  children: ReactNode;
};

/**
 * The content of one tab. Hidden panels stay mounted, so a live call, a running poll, or a
 * guest link that was just created is not lost by switching tabs.
 */
export function TabPanel({ idPrefix, id, current, className, children }: TabPanelProps) {
  return (
    <div
      role="tabpanel"
      id={`${idPrefix}-panel-${id}`}
      aria-labelledby={`${idPrefix}-tab-${id}`}
      hidden={id !== current}
      className={className}
    >
      {children}
    </div>
  );
}

type DismissibleBannerProps = {
  /** 'warning' for amber; left out for the neutral grey banner. */
  tone?: 'warning';
  icon: IconName;
  role?: 'status';
  children: ReactNode;
};

/**
 * A full-width notice the viewer can close. Closing it is UI only: it comes back when the page
 * reloads. Not for anything a person must always see, such as whether they are being recorded.
 */
export function DismissibleBanner({ tone, icon, role, children }: DismissibleBannerProps) {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  return (
    <div className={tone ? `banner ${tone}` : 'banner'}>
      <Icon name={icon} />
      <p className="banner-text" role={role}>{children}</p>
      <button type="button" className="icon-button banner-close" aria-label="Dismiss this notice" onClick={() => setDismissed(true)}>
        <Icon name="x" size={14} />
      </button>
    </div>
  );
}

type EmptyPreviewProps = {
  /** Column headings of the table this stands in for. */
  columns: string[];
  /** Which column holds a status pill, drawn as a short rounded shape. */
  pillColumn?: number;
  /** The message and action shown on top. */
  children: ReactNode;
};

/** A faded outline of a table with nothing in it yet, with a message and action on top. */
export function EmptyPreview({ columns, pillColumn, children }: EmptyPreviewProps) {
  return (
    <div className="card table-card empty-preview">
      <div className={`skeleton-table cols-${columns.length}`} aria-hidden="true">
        <div className="skeleton-head">
          {columns.map((column) => <span key={column}>{column}</span>)}
        </div>
        {[0, 1, 2, 3].map((row) => (
          <div className="skeleton-row" key={row}>
            {columns.map((column, index) => (
              <span
                key={column}
                className={`skeleton skeleton-cell${index === 0 ? ' wide' : ''}${index === pillColumn ? ' pill' : ''}`}
              />
            ))}
          </div>
        ))}
      </div>
      <div className="empty-overlay">{children}</div>
    </div>
  );
}

type MessageProps = {
  kind: 'info' | 'error';
  text: string;
  /** Hides the message. It only clears what is on screen. */
  onDismiss(): void;
};

/** The result of an action (info or error), with a close button. */
export function Message({ kind, text, onDismiss }: MessageProps) {
  return (
    <div className={`${kind} message`}>
      <p role={kind === 'error' ? 'alert' : 'status'}>{text}</p>
      <button type="button" className="icon-button message-close" aria-label="Dismiss this message" onClick={onDismiss}>
        <Icon name="x" size={14} />
      </button>
    </div>
  );
}

type InfoTipProps = {
  /** The tooltip text, shown on hover or keyboard focus. */
  text: string;
  /** What the tip is about, for screen readers ("About invitation codes"). */
  about: string;
  /** Opens below the icon instead of to its right, for columns near the right edge. */
  below?: boolean;
  /** The icon to show; an info icon unless given. */
  icon?: IconName;
};

/** A small info icon with a tooltip, for column headings. */
export function InfoTip({ text, about, below, icon = 'info' }: InfoTipProps) {
  return (
    <span className={below ? 'tooltip-wrap tip-below' : 'tooltip-wrap'} data-tip={text}>
      <button type="button" className="tip-button" aria-label={`${about}: ${text}`}>
        <Icon name={icon} size={13} />
      </button>
    </span>
  );
}

// Light or dark display. A display preference only: it is kept in this browser's local storage
// and never sent to the server. Until the viewer picks one, the page follows the system setting.
type Theme = 'light' | 'dark';
const THEME_KEY = 'consent-ledger-demo-theme';

function storedTheme(): Theme | null {
  try {
    const value = window.localStorage.getItem(THEME_KEY);
    return value === 'light' || value === 'dark' ? value : null;
  } catch {
    return null;
  }
}

function systemTheme(): Theme {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

// Apply a saved choice as soon as this module loads, before the first paint.
const savedTheme = storedTheme();
if (savedTheme) document.documentElement.dataset.theme = savedTheme;

/** Switches between light and dark display. */
export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(() => storedTheme() ?? systemTheme());
  const next: Theme = theme === 'dark' ? 'light' : 'dark';

  function toggle() {
    setTheme(next);
    document.documentElement.dataset.theme = next;
    try {
      window.localStorage.setItem(THEME_KEY, next);
    } catch {
      // Storage is blocked here; the choice lasts until the page reloads.
    }
  }

  return (
    <button
      type="button"
      className="secondary small theme-toggle"
      aria-label={`Switch to ${next} mode`}
      title={`Switch to ${next} mode`}
      onClick={toggle}
    >
      <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={15} />
    </button>
  );
}
