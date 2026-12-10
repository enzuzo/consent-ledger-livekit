// Consent Ledger LiveKit Meeting Application: how the page sends a choice and learns what became of it, even when the
// server's answer is lost. Shared so that tests can run it without a browser. Keep this file free
// of Node, database, integration, React, and DOM-only APIs; timers, AbortController, and promises are fine.

import {
  CHOICE_TEXT,
  REASON_TEXT,
  type ApiErrorBody,
  type Choice,
  type DecisionRequest,
  type DecisionResult,
  type MeetingSnapshot,
} from './contracts.js';

/** How long a call may take before its outcome counts as unknown. */
export const CALL_DEADLINE_MS = 10_000;
/** Saving a choice may wait behind the person's earlier one on the server, so it gets longer. */
export const DECISION_DEADLINE_MS = 15_000;
/** Pauses before each check on a choice whose outcome is unknown. After the last, the page stops and explains. */
export const REPLAY_DELAYS_MS: readonly number[] = [2_000, 4_000, 8_000];

/** The server answered with an error. Its message is written for people and safe to show. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * No answer arrived in full: the server could not be reached, or did not answer before the
 * deadline. Whatever the request asked for may or may not have happened.
 */
export class UnreachableError extends Error {
  /** The deadline passed, so the request may still have reached the server. */
  readonly timedOut: boolean;

  constructor(timedOut = false) {
    super(timedOut ? 'The server did not answer in time.' : 'The server could not be reached.');
    this.timedOut = timedOut;
  }
}

/** The error for an HTTP error status, from the JSON body if there was one. */
export function errorFrom(status: number, body: unknown): Error {
  const error = (body as Partial<ApiErrorBody> | undefined)?.error;
  // The development proxy answers for a stopped backend without an error of ours.
  if (!error && status >= 502 && status <= 504) return new UnreachableError();
  return new ApiError(status, error?.code ?? 'http-error', error?.message ?? `The request failed (HTTP ${status}).`);
}

/**
 * Runs `task` with a signal that aborts at the deadline or when `signal` does. The call settles by
 * then even if the task ignores its signal: at the deadline it rejects with a timed-out
 * UnreachableError, because the request may still have reached the server.
 */
export function withDeadline<T>(ms: number, signal: AbortSignal | undefined, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const controller = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => stop(new UnreachableError(true)), ms);
    const onAbort = () => stop(signal?.reason);
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const stop = (reason: unknown) => {
      finish();
      reject(reason);
      // Nothing the task returns is used now, so its own work, such as a fetch, stops too.
      controller.abort(reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    task(controller.signal).then((value) => {
      finish();
      resolve(value);
    }, (error: unknown) => {
      finish();
      reject(error);
    });
  });
}

// Only the server can say that a request saved nothing: with `not-saved`, or by refusing it (4xx).
function refused(error: unknown): error is ApiError {
  return error instanceof ApiError && (error.status < 500 || error.code === 'not-saved');
}

/**
 * Whether a failed decision request may still have been saved: there was no answer, it came too
 * late, or the server failed (5xx other than `not-saved`). Such a request is asked about again
 * with the same request ID, never sent again as a new one.
 */
export function outcomeUnknown(error: unknown): boolean {
  return !refused(error);
}

/** A choice this page has sent and not yet settled. No other choice can be sent meanwhile. */
export type PendingDecision = {
  request: DecisionRequest;
  /** Sending while the first call is outstanding; checking once its outcome is unknown. */
  phase: 'sending' | 'checking';
};

/** What became of a request, as far as this page knows. */
export type DecisionOutcome =
  | { kind: 'saved'; request: DecisionRequest; revision: number }
  | { kind: 'not-saved'; request: DecisionRequest; reason: string | null }
  // The server holds the revision the request would have taken, or a newer one.
  | { kind: 'superseded'; request: DecisionRequest; current: { choice: Choice; revision: number } }
  // The server refused the request; its message says why.
  | { kind: 'refused'; request: DecisionRequest; error: ApiError }
  // The page stopped asking without learning the outcome.
  | { kind: 'unknown'; request: DecisionRequest };

export type DecisionFlowState = { pending: PendingDecision | null; outcome: DecisionOutcome | null };
export type DecisionMessage = { kind: 'info' | 'warning' | 'error'; text: string };

/**
 * What a status read says about a request whose answer has not arrived. Its own history entry
 * decides once it is final. Otherwise a saved revision at or past the one the request would have
 * taken (expectedRevision + 1) settles it too: the server refuses it as stale if it arrives late,
 * so it can no longer change anything. Undefined while it still might.
 */
export function reconcileDecision(request: DecisionRequest, snapshot: MeetingSnapshot): DecisionOutcome | undefined {
  const entry = snapshot.history.find((item) => item.requestId === request.requestId);
  if (entry?.outcome === 'saved') return { kind: 'saved', request, revision: entry.revision };
  if (entry?.outcome === 'not-saved') return { kind: 'not-saved', request, reason: entry.reason };
  const current = snapshot.participants.find((person) => person.participantId === snapshot.viewer.participantId)?.decision;
  if (current && current.revision > request.expectedRevision) {
    return { kind: 'superseded', request, current: { choice: current.choice, revision: current.revision } };
  }
  return undefined;
}

/** What the page says while a request is not settled. */
export function pendingText(pending: PendingDecision): string {
  const choice = CHOICE_TEXT[pending.request.choice];
  return pending.phase === 'sending' ? `Sending ${choice} to the server...` : `Checking whether ${choice} was saved...`;
}

/** What the page says about a settled request. */
export function outcomeMessage(outcome: DecisionOutcome): DecisionMessage {
  const choice = CHOICE_TEXT[outcome.request.choice];
  switch (outcome.kind) {
    case 'saved':
      return { kind: 'info', text: `${choice} is saved on the server. Consent Ledger confirmation is shown under Status.` };
    case 'not-saved': {
      const reason = outcome.reason ? REASON_TEXT[outcome.reason] : undefined;
      return { kind: 'error', text: `${choice} was not saved.${reason ? ` ${reason}` : ''} Check your saved choice, then choose again if needed.` };
    }
    case 'superseded':
      return outcome.current.choice === outcome.request.choice
        ? { kind: 'info', text: `${choice} is your saved choice on the server. Consent Ledger confirmation is shown under Status.` }
        : {
          kind: 'warning',
          text: `${CHOICE_TEXT[outcome.current.choice]} is now your saved choice, so this ${choice} request can no longer change it. Choose again if needed.`,
        };
    case 'refused':
      return { kind: 'error', text: outcome.error.message };
    case 'unknown':
      return {
        kind: 'warning',
        text: `It is not known yet whether ${choice} was saved. The Status panel shows your saved choice; check it before choosing again.`,
      };
  }
}

export type DecisionFlowOptions = {
  /** Sends one attempt. It must settle, as api.decide does by its deadline, and stop when `signal` aborts. */
  send(request: DecisionRequest, signal: AbortSignal): Promise<DecisionResult>;
  onChange?(state: DecisionFlowState): void;
};

export type DecisionFlow = {
  readonly state: DecisionFlowState;
  /** Sends a new choice; false, sending nothing, while another one is not settled. */
  submit(request: DecisionRequest): boolean;
  /** Settles the request with a status read the page accepted, if the read shows what became of it. */
  reconcile(snapshot: MeetingSnapshot): void;
  /** Abandons the request in progress, as when the page closes: the page is idle at once, and nothing arrives for it later. */
  stop(): void;
};

// A request in progress, and the controller that ends its call and its replays.
type Active = { request: DecisionRequest; controller: AbortController };

// Resolves true after `ms`, or false as soon as `signal` aborts.
function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Sends one choice at a time and finds out what became of it. A request keeps its request ID for
 * its whole life: while its outcome is unknown, the page asks again with the same body (the server
 * returns the first result instead of saving twice), after each of REPLAY_DELAYS_MS, and then
 * stops. Nothing is ever sent again under a new request ID. A status read that settles the request
 * ends its call and its replays at once, so a lost answer never keeps the page busy.
 */
export function createDecisionFlow(options: DecisionFlowOptions): DecisionFlow {
  let state: DecisionFlowState = { pending: null, outcome: null };
  let active: Active | undefined;
  // The last request, if the page stopped asking without learning its outcome.
  let unknown: DecisionRequest | undefined;

  function update(next: DecisionFlowState): void {
    state = next;
    options.onChange?.(next);
  }

  // The first settlement wins. Whatever arrives for the request afterwards is ignored.
  function settle(entry: Active, outcome: DecisionOutcome): void {
    if (active !== entry) return;
    entry.controller.abort();
    active = undefined;
    unknown = outcome.kind === 'unknown' ? entry.request : undefined;
    update({ pending: null, outcome });
  }

  async function run(entry: Active): Promise<void> {
    const { request, controller: { signal } } = entry;
    for (let attempt = 0; ; attempt += 1) {
      const answer = await options.send(request, signal).then((result) => ({ result }), (error: unknown) => ({ error }));
      // Settled meanwhile, by a status read or by stop(): a late answer changes nothing.
      if (signal.aborted) return;
      if ('result' in answer) return settle(entry, { kind: 'saved', request, revision: answer.result.revision });
      if (refused(answer.error)) return settle(entry, { kind: 'refused', request, error: answer.error });
      if (attempt === REPLAY_DELAYS_MS.length) return settle(entry, { kind: 'unknown', request });
      if (state.pending?.phase === 'sending') update({ pending: { request, phase: 'checking' }, outcome: null });
      if (!(await pause(REPLAY_DELAYS_MS[attempt], signal))) return;
    }
  }

  return {
    get state() {
      return state;
    },

    submit(request) {
      if (active) return false;
      const entry: Active = { request, controller: new AbortController() };
      active = entry;
      unknown = undefined;
      update({ pending: { request, phase: 'sending' }, outcome: null });
      void run(entry);
      return true;
    },

    reconcile(snapshot) {
      if (active) {
        const outcome = reconcileDecision(active.request, snapshot);
        if (outcome) settle(active, outcome);
      } else if (unknown) {
        const outcome = reconcileDecision(unknown, snapshot);
        if (outcome) {
          unknown = undefined;
          update({ pending: null, outcome });
        }
      }
    },

    stop() {
      active?.controller.abort();
      active = undefined;
      unknown = undefined;
      if (state.pending || state.outcome) update({ pending: null, outcome: null });
    },
  };
}
