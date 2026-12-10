import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CSRF_HEADER,
  type DecisionRequest,
  type DecisionResult,
  type EndMeetingResult,
  type GuestInvitation,
  type GuestList,
  type MediaAccess,
  type Me,
  type MeetingSnapshot,
  type MeetingSummary,
  type RecordingList,
  type RecordingResult,
  type RevokeGuestResult,
} from '../shared/contracts';
import {
  ApiError,
  CALL_DEADLINE_MS,
  DECISION_DEADLINE_MS,
  UnreachableError,
  errorFrom,
  withDeadline,
} from '../shared/decision-flow';

// The page's components import these from here.
export { ApiError, UnreachableError };

// Ending a meeting first waits up to 15 seconds on the server for choices still being saved.
const END_MEETING_DEADLINE_MS = 30_000;
// Redeeming a code uses it up, and the session arrives only with that answer, so sign-in waits as
// long as the server itself does (30 seconds) instead of giving up on a slow but working server.
const SIGN_IN_DEADLINE_MS = 35_000;

// Kept in memory only, never in browser storage. The session itself is an HttpOnly cookie.
let csrfToken = '';

export function setCsrfToken(token: string): void {
  csrfToken = token;
}

async function failure(response: Response): Promise<Error> {
  return errorFrom(response.status, await response.json().catch(() => undefined));
}

/**
 * One call to the backend. It always settles by its deadline: with no answer by then, or none at
 * all, it rejects with UnreachableError, because what it asked for may still have happened.
 */
async function call<T>(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  options: { signal?: AbortSignal; deadlineMs?: number } = {},
): Promise<T> {
  return withDeadline(options.deadlineMs ?? CALL_DEADLINE_MS, options.signal, async (signal) => {
    let response: Response;
    try {
      response = await fetch(path, method === 'GET'
        ? { method, credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' }, signal }
        : {
          method,
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json', [CSRF_HEADER]: csrfToken },
          body: JSON.stringify(body ?? {}),
          signal,
        });
    } catch {
      throw new UnreachableError();
    }
    if (!response.ok) throw await failure(response);
    try {
      return (await response.json()) as T;
    } catch {
      // The answer was cut off, so what the request did is unknown.
      throw new UnreachableError();
    }
  });
}

const meetingPath = (sessionId: string) => `/api/demo/sessions/${encodeURIComponent(sessionId)}`;

export const api = {
  me: () => call<Me>('GET', '/api/demo/me'),
  /** `displayName` is for a guest invitation, whose holder chooses the name others see. */
  signIn: (code: string, displayName?: string) => call<{ signedIn: true }>(
    'POST',
    '/api/demo/access',
    displayName === undefined ? { code } : { code, displayName },
    { deadlineMs: SIGN_IN_DEADLINE_MS },
  ),
  signOut: () => call<{ signedIn: false }>('POST', '/api/demo/logout'),
  createMeeting: (label?: string) => call<MeetingSummary>('POST', '/api/demo/sessions', label ? { label } : {}),
  snapshot: (sessionId: string) => call<MeetingSnapshot>('GET', meetingPath(sessionId)),
  /** `signal` abandons the call, as when a status read has already shown what became of the request. */
  decide: (sessionId: string, request: DecisionRequest, signal?: AbortSignal) =>
    call<DecisionResult>('POST', `${meetingPath(sessionId)}/decisions`, request, { signal, deadlineMs: DECISION_DEADLINE_MS }),
  endMeeting: (sessionId: string) =>
    call<EndMeetingResult>('POST', `${meetingPath(sessionId)}/end`, undefined, { deadlineMs: END_MEETING_DEADLINE_MS }),
  /** Host only: the meeting's recordings, with short-lived links to finished files. */
  recordings: (sessionId: string) => call<RecordingList>('GET', `${meetingPath(sessionId)}/recordings`),
  /** A short-lived token to join the meeting's live room. Kept in memory only. */
  mediaAccess: (sessionId: string) => call<MediaAccess>('POST', `${meetingPath(sessionId)}/media`),
  /** Turning recording off waits for LiveKit to confirm each stop. */
  setRecording: (sessionId: string, on: boolean) =>
    call<RecordingResult>('POST', `${meetingPath(sessionId)}/recording`, { on }, { deadlineMs: END_MEETING_DEADLINE_MS }),
  /** Host only: guest links, newest first. */
  guests: () => call<GuestList>('GET', '/api/demo/guests'),
  /** Host only: a new single-use guest link. Its code is in this answer only, never again. */
  createGuest: () => call<GuestInvitation>('POST', '/api/demo/guests', {}),
  /** Host only: the guest's link stops working and they are signed out. */
  revokeGuest: (participantId: string) =>
    call<RevokeGuestResult>('POST', '/api/demo/guests/revoke', { participantId }),

  /** Downloads the report the server builds from its stored records. */
  async downloadReport(sessionId: string): Promise<void> {
    const { filename, file } = await withDeadline(CALL_DEADLINE_MS, undefined, async (signal) => {
      let response: Response;
      try {
        response = await fetch(`${meetingPath(sessionId)}/report`, { credentials: 'same-origin', cache: 'no-store', signal });
      } catch {
        throw new UnreachableError();
      }
      if (!response.ok) throw await failure(response);
      const disposition = response.headers.get('Content-Disposition') ?? '';
      return {
        filename: /filename="(consent-ledger-livekit-report-[0-9a-f-]{36}\.json)"/.exec(disposition)?.[1] ?? 'consent-ledger-livekit-report.json',
        file: await response.blob(),
      };
    });
    const url = URL.createObjectURL(file);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  },
};

export type Poll<T> = {
  /** The last state the server reported; it is kept while the server cannot be reached. */
  data: T | undefined;
  /** The latest failure, cleared by the next success. */
  error: Error | undefined;
  /** When the server last answered. */
  updatedAt: Date | undefined;
  refresh(): void;
};

/**
 * Reads `load` every `intervalMs` while the page is visible, and less often after failures. A
 * response that arrives after a newer one is dropped, and `accept` may refuse an older state.
 * Status reads only read what the server saved; they never start or send anything. The next read
 * is scheduled when one ends, so `load` must settle: every call above does by its deadline.
 */
export function usePolling<T>(key: string | null, load: () => Promise<T>, intervalMs: number, accept?: (next: T) => boolean): Poll<T> {
  const [state, setState] = useState<{ key: string | null; data?: T; error?: Error; updatedAt?: Date }>({ key });
  const loadRef = useRef(load);
  const acceptRef = useRef(accept);
  const trigger = useRef<() => void>(() => {});
  loadRef.current = load;
  acceptRef.current = accept;

  useEffect(() => {
    if (key === null) return undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let started = 0;
    let applied = 0;
    let failures = 0;
    setState({ key });

    const schedule = () => {
      clearTimeout(timer);
      if (!stopped && !document.hidden) timer = setTimeout(run, Math.min(intervalMs * 2 ** failures, 30_000));
    };
    async function run(): Promise<void> {
      clearTimeout(timer);
      const mine = ++started;
      try {
        const next = await loadRef.current();
        if (stopped || mine < applied) return;
        applied = mine;
        failures = 0;
        const fresh = acceptRef.current ? acceptRef.current(next) : true;
        setState((previous) => ({ key, data: fresh ? next : previous.data, updatedAt: new Date() }));
      } catch (error) {
        if (stopped || mine < applied) return;
        failures += 1;
        setState((previous) => ({ ...previous, error: error instanceof Error ? error : new Error('The request failed.') }));
      } finally {
        if (mine === started) schedule();
      }
    }
    const onVisibility = () => {
      if (document.hidden) clearTimeout(timer);
      else void run();
    };
    trigger.current = () => { void run(); };
    document.addEventListener('visibilitychange', onVisibility);
    void run();
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      trigger.current = () => {};
    };
  }, [key, intervalMs]);

  const refresh = useCallback(() => trigger.current(), []);
  const current = state.key === key ? state : { key };
  return { data: current.data, error: current.error, updatedAt: current.updatedAt, refresh };
}

export function timeOf(value: Date | string | null | undefined): string {
  if (!value) return 'not yet';
  const date = typeof value === 'string' ? new Date(value) : value;
  return Number.isNaN(date.getTime()) ? 'unknown' : date.toLocaleTimeString();
}

/** The server's code for a failed call, such as 'name-required', when it answered with one. */
export function errorCode(error: unknown): string | undefined {
  return error instanceof ApiError ? error.code : undefined;
}

/** A message for a failed action. The server's own messages are written for people. */
export function problemText(error: unknown): string {
  if (error instanceof UnreachableError) {
    return `${error.timedOut ? 'The server did not answer in time.' : 'The server could not be reached.'} Nothing is known about the outcome yet; the status updates when the connection returns.`;
  }
  if (error instanceof ApiError) return error.message;
  return 'Something went wrong. Reload the page to see the saved state.';
}
