import type { ConsentChoice, ConsentDecision } from '../consent/model.js';
import {
  LEDGER_SURFACE_KINDS,
  type LedgerCategory,
  type LedgerRecord,
  type LedgerSurfaceKind,
  type LedgerWritePayload,
} from './http.js';

// Where each consent decision field goes in a Consent Ledger record, in one place.
//
// The locations follow the Consent Ledger API v1 contract (docs/ledger.md, "Mapping"):
// it keeps the fields it defines (`metadata.user`, `metadata.session`, `metadata.settings`, and
// `surface.metadata.platform`) and everything in `custom`, and strips any other field.
// proposedLedgerMapping() writes the fields and readReceiptFields() reads them back, so the two
// must change together. A new top-level `metadata` field must also be added to the client's write
// schema in ./http.ts, which refuses fields Consent Ledger does not define. The adapter compares a
// stored record with a fresh mapping, so receipts still pending when the mapping changes no longer
// match it; let pending receipts settle before deploying a change.

/** Identifies records written by this integration, in `surface.metadata.custom.sdk`. */
export const INTEGRATION_ID = 'consent-ledger-livekit';

// The meeting platform, in Consent Ledger's `surface.metadata.platform` field.
const PLATFORM = 'livekit';

// Surface kinds this mapping can use. `web` is Consent Ledger's surface for website consent banners.
const MAPPING_SURFACE_KINDS: readonly string[] = LEDGER_SURFACE_KINDS.filter((kind) => kind !== 'web');

// The category stored for an accepted recording decision. Consent Ledger has no
// recording category; the category never decides recording permission.
const ACCEPT_CATEGORIES: readonly LedgerCategory[] = ['analytics'];
const CHOICES: readonly ConsentChoice[] = ['accept', 'decline', 'withdraw'];

export type LedgerMappingInput = {
  ledgerId: string;
  submissionId: string;
  decision: Readonly<ConsentDecision>;
};

/**
 * Turns a decision into a Consent Ledger write payload. It must be deterministic:
 * read-back and refresh compare the stored record with a fresh mapping.
 */
export type LedgerConsentMapping = (input: LedgerMappingInput) => LedgerWritePayload;

export type ProposedLedgerMappingOptions = {
  /** The surface kind for these records: `meeting` by default. `web` is not allowed. */
  surfaceKind?: Exclude<LedgerSurfaceKind, 'web'>;
};

/**
 * The mapping in docs/ledger.md. Records use Consent Ledger's `meeting` surface kind, with the
 * platform in `surface.metadata.platform`. The participant, the session, and the notice version go
 * in `metadata.user`, `metadata.session`, and `metadata.settings`. Acceptances use the
 * analytics category; declines and withdrawals post a new record for the same
 * `metadata.user` with empty categories, Consent Ledger's documented way to change or withdraw
 * consent. Consent Ledger has no separate withdrawal value, so this integration's name, the
 * submission, the purpose, the revision, and the original choice go in `surface.metadata.custom`,
 * which Consent Ledger keeps as sent: each receipt can be understood on its own, receipts are
 * compared per session, and the category never decides permission.
 */
export function proposedLedgerMapping(options: ProposedLedgerMappingOptions = {}): LedgerConsentMapping {
  const kind = options?.surfaceKind ?? 'meeting';
  if (!MAPPING_SURFACE_KINDS.includes(kind)) {
    throw new TypeError('Proposed Ledger mapping requires a surfaceKind Consent Ledger accepts, other than web: mobile, chat, voice, meeting, or device.');
  }

  return ({ ledgerId, submissionId, decision }) => ({
    ledgerId,
    surface: {
      kind,
      metadata: {
        platform: PLATFORM,
        custom: {
          sdk: INTEGRATION_ID,
          submissionId,
          purposeId: decision.purposeId,
          revision: decision.revision,
          choice: decision.choice,
        },
      },
    },
    categories: decision.choice === 'accept' ? [...ACCEPT_CATEGORIES] : [],
    action: decision.choice === 'accept' ? 'accept' : 'decline',
    metadata: {
      user: decision.participantId,
      session: decision.sessionId,
      settings: decision.noticeVersion,
    },
  });
}

/** The decision a receipt describes, read from a record written by proposedLedgerMapping(). */
export type ReceiptFields = {
  /** The integration that wrote the record (`surface.metadata.custom.sdk`). */
  integrationId: string;
  submissionId: string;
  /** The meeting (`metadata.session`). */
  sessionId: string;
  /** The participant (`metadata.user`). */
  participantId: string;
  purposeId: string;
  /** The original choice, which keeps a withdrawal distinct from a decline. */
  choice: ConsentChoice;
  revision: number;
  /** The notice the participant was shown (`metadata.settings`). */
  noticeVersion: string;
};

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Reads the decision fields from a receipt, so applications never depend on where the
 * mapping stores them. Returns undefined when any field is missing or malformed, for example
 * for a record another application wrote. This describes the record only: recording
 * permission comes from the application's current decision, never from a receipt.
 */
export function readReceiptFields(record: LedgerRecord): ReceiptFields | undefined {
  const custom = record?.spec?.surface?.metadata?.custom;
  const metadata = record?.metadata;
  if (!custom || typeof custom !== 'object' || Array.isArray(custom) || !metadata || typeof metadata !== 'object') {
    return undefined;
  }
  const { sdk, submissionId, purposeId, revision, choice } = custom as Record<string, unknown>;
  const { user, session, settings } = metadata as Record<string, unknown>;
  if (!text(sdk) || !text(submissionId) || !text(session) || !text(purposeId) || !text(user) || !text(settings)) {
    return undefined;
  }
  if (!Number.isSafeInteger(revision) || (revision as number) < 1) return undefined;
  if (!CHOICES.includes(choice as ConsentChoice)) return undefined;
  return {
    integrationId: sdk,
    submissionId,
    sessionId: session,
    participantId: user,
    purposeId,
    choice: choice as ConsentChoice,
    revision: revision as number,
    noticeVersion: settings,
  };
}
