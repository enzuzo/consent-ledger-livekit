// Consent Ledger LiveKit Meeting Application: the API's shapes, request checks, and status wording, shared
// by the browser and the backend. Keep this file free of Node, database, integration, and browser APIs.

export const APPLICATION = 'Consent Ledger LiveKit Meeting Application';

/**
 * Local test mode has no recording notice. It shows this placeholder instead, which is not a legal
 * notice. Real-service operation always shows the operator's own notice file.
 */
export const LOCAL_TEST_NOTICE = {
  version: 'local-test-placeholder',
  text: "[Local test mode] No recording notice is configured. In real use, your organization's approved recording notice is shown here.",
} as const;
/** Carries the session's CSRF token on every state-changing request. */
export const CSRF_HEADER = 'x-consent-ledger-csrf';
export const REPORT_SCHEMA_VERSION = 1;

export type Role = 'host' | 'participant';
export type Choice = 'accept' | 'decline' | 'withdraw';
export type MeetingStatus = 'open' | 'closing' | 'closed' | 'needs-attention';
/** A Consent Ledger receipt as this application reports it. Pending without a record ID after the write ended is unknown. */
export type ConfirmationState = 'pending' | 'confirmed' | 'failed' | 'unknown';
/**
 * Why recording is not permitted. 'withdrawal-not-saved' is this application's hold: a newer
 * decline or withdrawal reached the server but is not saved, so the earlier choice no longer counts.
 */
export type BlockedBecause =
  | 'missing' | 'declined' | 'withdrawn' | 'unconfirmed' | 'unavailable' | 'meeting-ended' | 'withdrawal-not-saved';
export type RecordingState =
  | 'disabled' | 'not-started' | 'starting' | 'active' | 'stopping' | 'finished' | 'failed' | 'unknown';
/** What became of one decision request in this application. */
export type RequestOutcome = 'saving' | 'saved' | 'not-saved' | 'unknown';

export type MeetingSummary = {
  sessionId: string;
  label: string;
  status: MeetingStatus;
  createdAt: string;
  closedAt: string | null;
};

export type Me = (
  | { signedIn: false }
  | {
    signedIn: true;
    role: Role;
    displayName: string;
    /** Participants only: the identity the server uses for their decisions. */
    participantId: string | null;
    csrfToken: string;
    /** Whether this server offers live audio and video through LiveKit. */
    mediaEnabled: boolean;
    recordingEnabled: boolean;
    /** Newest first. A participant sees only meetings they were invited to. */
    meetings: MeetingSummary[];
  }
) & { localTest?: true };

export type ParticipantStatus = {
  participantId: string;
  displayName: string;
  decision: { choice: Choice; revision: number; submissionId: string; savedAt: string | null } | null;
  confirmation: { state: ConfirmationState; recordId: string | null } | null;
  permission: { allowed: boolean; because: BlockedBecause | null };
  recording: { state: RecordingState };
};

export type HistoryEntry = {
  requestId: string;
  participantId: string;
  purposeId: string;
  noticeVersion: string;
  /** The revision the request was saved as, or would have been. */
  revision: number;
  choice: Choice;
  outcome: RequestOutcome;
  reason: string | null;
  /** When this application's server received the request. */
  receivedAt: string;
  /** When the integration saved the decision, if it did. */
  savedAt: string | null;
  submissionId: string | null;
  ledgerRecordId: string | null;
  confirmation: ConfirmationState | 'not-sent';
};

export type MeetingSnapshot = {
  meeting: MeetingSummary & {
    purposeId: string;
    /** Live audio and video are offered for this meeting while it is open. */
    mediaEnabled: boolean;
    /** The server can record this meeting. */
    recordingEnabled: boolean;
    /** The host has turned recording on. Each participant is still recorded only with permission. */
    recordingOn: boolean;
  };
  notice: { version: string; text: string };
  viewer: { role: Role; participantId: string | null };
  /** Only the viewer for a participant; everyone invited for the host. */
  participants: ParticipantStatus[];
  /** Oldest first. */
  history: HistoryEntry[];
  generatedAt: string;
};

export type AccessRequest = {
  code: string;
  /** Only for a guest invitation, whose holder chooses the name others see. Ignored otherwise. */
  displayName?: string;
};
export type CreateMeetingRequest = { label?: string };

/** A guest link's state, as the host sees it. */
export type GuestStatus = 'waiting' | 'joined' | 'left' | 'revoked' | 'expired';
/** A new guest link. The code is shown only this once: the server stores only its hash. */
export type GuestInvitation = {
  participantId: string;
  /** The page address with the code after #, so the code never reaches a server or a log. */
  link: string;
  code: string;
  expiresAt: string;
  /** A meeting is open, so the guest joins it as soon as they sign in. */
  joinsOpenMeeting: boolean;
};
export type GuestInfo = {
  participantId: string;
  /** The name the guest chose, once they signed in. */
  displayName: string | null;
  status: GuestStatus;
  createdAt: string;
  expiresAt: string;
};
/** Current guest links (waiting or joined) first, then those that ended within the last day; newest first within each. */
export type GuestList = { guests: GuestInfo[]; limit: number };
export type RevokeGuestRequest = { participantId: string };
export type RevokeGuestResult = { message: string };
export type DecisionRequest = {
  choice: Choice;
  /** The revision the page showed, 0 before any decision. A stale value saves nothing. */
  expectedRevision: number;
  /** A new UUID for each click, sent again only to retry that same click. */
  requestId: string;
};
export type DecisionResult = {
  requestId: string;
  outcome: 'saved';
  choice: Choice;
  revision: number;
  submissionId: string;
};
export type EndMeetingResult = { status: MeetingStatus; message: string };
/** How the page joins the meeting's LiveKit room. The token lasts five minutes for new joins. */
export type MediaAccess = { serverUrl: string; token: string; identity: string };
export type RecordingRequest = { on: boolean };
export type RecordingResult = { recordingOn: boolean; message: string };
/** One recording as the recording controller saved it, for the host. */
export type RecordingFile = {
  participantId: string;
  displayName: string;
  state: RecordingState;
  /** The object key in the bucket, once known. */
  file: string | null;
  /** A link that opens the file for a few minutes, once LiveKit reported it complete and viewing is on. */
  link: string | null;
};
export type RecordingList = {
  /** The server has a key that can read the bucket. */
  viewable: boolean;
  /** How long each link works. */
  linkSeconds: number;
  /** Oldest first. */
  recordings: RecordingFile[];
};
export type ApiErrorBody = { error: { code: string; message: string } };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LABEL = /^[\p{L}\p{N}][\p{L}\p{N} .,:()'#_-]{0,59}$/u;

/** How many people can hold a current participant invitation at once, and the most one meeting can hold. */
export const MAX_PARTICIPANTS = 50;
/** An opaque participant ID: never a name or email address, because it is copied to Consent Ledger, the database, and logs. */
export const PARTICIPANT_ID = /^[a-z0-9][a-z0-9_-]{2,40}$/;
/**
 * A display name: 1 to 40 characters, starting with a letter or digit, then letters with their
 * accents and other combining marks (as Hindi, Thai, and many other names need), digits, spaces,
 * . ' _ -, and the joiners some scripts such as Persian use.
 */
export const DISPLAY_NAME = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .'_‌‍-]{0,39}$/u;
// No name needs more than three marks on one letter; more stack into unreadable text.
const MARK_RUN = /\p{M}{4,}/u;
export const NAME_RULE_TEXT = "Use a name of 1 to 40 letters, digits, spaces, or . ' _ -, starting with a letter or digit.";

/**
 * The name as stored: in composed form (an accent typed as a separate mark counts once), with
 * typographic apostrophes, as phones type them, as ', trimmed, and with each run of whitespace as
 * one space. Undefined if it breaks the rule.
 */
export function cleanDisplayName(value: string): string | undefined {
  const name = value.normalize('NFC').replace(/[‘’ʼ]/g, "'").trim().replace(/\s+/g, ' ');
  return DISPLAY_NAME.test(name) && !MARK_RUN.test(name) ? name : undefined;
}

/** A guest link: this application's page with the invitation code after `#guest=`. */
export function guestLink(origin: string, code: string): string {
  return `${origin}/#guest=${code}`;
}

/** The invitation code in a page address's fragment, when the address is a guest link. */
export function guestCodeFrom(hash: string): string | undefined {
  return /^#guest=([0-9A-Za-z-]{1,80})$/.exec(hash)?.[1];
}

// A JSON object with no keys other than `keys`.
function fields(value: unknown, keys: string[]): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const object = value as Record<string, unknown>;
  return Object.keys(object).every((key) => keys.includes(key)) ? object : undefined;
}

/** The code, and the name exactly as typed: the server checks it with cleanDisplayName(). */
export function parseAccessRequest(value: unknown): AccessRequest | undefined {
  const body = fields(value, ['code', 'displayName']);
  if (typeof body?.code !== 'string' || body.code.length === 0 || body.code.length > 80) return undefined;
  if (body.displayName === undefined) return { code: body.code };
  return typeof body.displayName === 'string' && body.displayName.length <= 200
    ? { code: body.code, displayName: body.displayName }
    : undefined;
}

/** Creating a guest link takes no settings. */
export function parseCreateGuestRequest(value: unknown): Record<string, never> | undefined {
  return fields(value, []) ? {} : undefined;
}

export function parseRevokeGuestRequest(value: unknown): RevokeGuestRequest | undefined {
  const body = fields(value, ['participantId']);
  return typeof body?.participantId === 'string' && PARTICIPANT_ID.test(body.participantId)
    ? { participantId: body.participantId }
    : undefined;
}

export function parseCreateMeetingRequest(value: unknown): CreateMeetingRequest | undefined {
  const body = fields(value, ['label']);
  if (!body) return undefined;
  if (body.label === undefined) return {};
  if (typeof body.label !== 'string') return undefined;
  const label = body.label.trim().replace(/\s+/g, ' ');
  if (label.length === 0) return {};
  return LABEL.test(label) ? { label } : undefined;
}

export function parseDecisionRequest(value: unknown): DecisionRequest | undefined {
  const body = fields(value, ['choice', 'expectedRevision', 'requestId']);
  if (!body) return undefined;
  const { choice, expectedRevision, requestId } = body;
  if (choice !== 'accept' && choice !== 'decline' && choice !== 'withdraw') return undefined;
  if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) return undefined;
  if (typeof requestId !== 'string' || !UUID.test(requestId)) return undefined;
  return { choice, expectedRevision, requestId };
}

export function parseRecordingRequest(value: unknown): RecordingRequest | undefined {
  const body = fields(value, ['on']);
  return typeof body?.on === 'boolean' ? { on: body.on } : undefined;
}

/** The choices that change the current one. Withdrawing needs an acceptance to withdraw. */
export function availableChoices(current: Choice | null): Choice[] {
  if (current === 'accept') return ['withdraw'];
  if (current === 'decline' || current === 'withdraw') return ['accept'];
  return ['accept', 'decline'];
}

export const CHOICE_TEXT: Record<Choice, string> = { accept: 'Accept', decline: 'Decline', withdraw: 'Withdraw' };

export const CONFIRMATION_TEXT: Record<ConfirmationState | 'not-sent', string> = {
  pending: 'Pending',
  confirmed: 'Confirmed',
  failed: 'Failed',
  unknown: 'Unknown',
  'not-sent': 'Not sent',
};

export const CONFIRMATION_DETAIL: Record<ConfirmationState, string> = {
  pending: 'Consent Ledger has not confirmed the receipt yet. The server reads it again; it never sends the choice twice.',
  confirmed: 'The integration read the receipt back from Consent Ledger and it matches this choice.',
  failed: 'Consent Ledger rejected the write, or stored something different. The choice still applies here; an operator should follow up.',
  unknown: 'It is not known whether Consent Ledger stored the receipt. The choice still applies here and is never sent again; an operator should follow up.',
};

export const BLOCKED_TEXT: Record<BlockedBecause, string> = {
  missing: 'No choice has been saved yet.',
  declined: 'Recording was declined.',
  withdrawn: 'Permission was withdrawn.',
  unconfirmed: 'The acceptance is saved, but Consent Ledger has not confirmed its receipt, so recording stays blocked.',
  unavailable: 'The saved choice could not be read, so recording stays blocked.',
  'meeting-ended': 'The meeting is ending or has ended.',
  'withdrawal-not-saved': 'A newer decline or withdrawal reached the server but is not saved, so recording stays blocked '
    + 'until a choice is saved again.',
};

export const GUEST_STATUS_TEXT: Record<GuestStatus, string> = {
  waiting: 'Not joined yet',
  joined: 'Joined',
  left: 'Session ended',
  revoked: 'Revoked',
  expired: 'Expired',
};

export const RECORDING_TEXT: Record<RecordingState, string> = {
  disabled: 'Off on this server',
  'not-started': 'Not started',
  starting: 'Starting',
  active: 'Active',
  stopping: 'Stopping',
  finished: 'Finished',
  failed: 'Failed',
  unknown: 'Unknown',
};

export const MEETING_STATUS_TEXT: Record<MeetingStatus, string> = {
  open: 'Open',
  closing: 'Ending',
  closed: 'Ended',
  'needs-attention': 'Needs attention',
};

export const OUTCOME_TEXT: Record<RequestOutcome, string> = {
  saving: 'Saving',
  saved: 'Saved',
  'not-saved': 'Not saved',
  unknown: 'Outcome unknown',
};

export const REASON_TEXT: Record<string, string> = {
  stale: 'A newer choice was saved first.',
  'storage-error': 'A database error interrupted the save.',
  interrupted: 'The server stopped before the save finished.',
};
