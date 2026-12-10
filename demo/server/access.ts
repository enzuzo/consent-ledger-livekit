import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  MAX_PARTICIPANTS,
  NAME_RULE_TEXT,
  PARTICIPANT_ID,
  cleanDisplayName,
  type GuestInfo,
  type GuestStatus,
  type Role,
} from '../shared/contracts.js';
import { DemoStorageError, NOW, nowPlus, type DemoClient } from './schema.js';

// Restricted invitation access: an operator issues invitation codes, the host creates single-use guest
// links, and a browser exchanges a code for a server-side session. This keeps invited staff apart;
// it is not a login system and does not prove anyone's identity.

export type Viewer =
  | { role: 'host'; displayName: string; participantId: null; csrfToken: string }
  | { role: 'participant'; displayName: string; participantId: string; csrfToken: string };

export type RosterEntry = { participantId: string; displayName: string };

/** A guest invitation takes no display name: its holder types one when signing in. */
export type InvitationInput = { role: Role; displayName?: string; participantId?: string; hours?: number; guest?: boolean };
export type CreatedInvitation = {
  code: string;
  role: Role;
  participantId: string | null;
  displayName: string;
  guest: boolean;
  expiresAt: string;
};
export type InvitationInfo = {
  role: Role;
  participantId: string | null;
  /** For a guest who has not signed in yet, the placeholder: they have not chosen a name. */
  displayName: string;
  guest: boolean;
  createdAt: string;
  expiresAt: string;
  redeemed: boolean;
  revoked: boolean;
};

export type DemoAccess = ReturnType<typeof createAccess>;

/**
 * The LiveKit identity for a viewer. A participant joins as their consent participantId, which is
 * what the recording controller records by. A host gets an identity no participant ID can take
 * (participant IDs never contain a colon), stable for their browser session, and is never recorded.
 */
export function mediaIdentity(viewer: Viewer): string {
  return viewer.role === 'participant' ? viewer.participantId : hostIdentity(viewer.csrfToken);
}

function hostIdentity(csrfToken: string): string {
  return `host:${createHash('sha256').update(csrfToken).digest('hex').slice(0, 16)}`;
}

// Crockford base32: no I, L, O, or U, so codes survive being read aloud or retyped.
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 32;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const SESSION_HOURS = 12;
// A guest invitation's display name until its holder signs in with their own. It is never shown as
// a name: guests who have not signed in are left out of rosters, and the guest list shows no name.
const GUEST_PLACEHOLDER = 'Guest';
const GUEST_STATUSES = new Set<GuestStatus>(['waiting', 'joined', 'left', 'revoked', 'expired']);

// 160 random bits, shown as eight groups of four characters.
function newCode(): string {
  let value = 0;
  let bits = 0;
  let code = '';
  for (const byte of randomBytes(20)) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      code += CROCKFORD[(value >> bits) & 31];
    }
    value &= (1 << bits) - 1;
  }
  return code.match(/.{4}/g)!.join('-');
}

/** The code as stored: uppercase, without separators, with look-alike letters read as digits. */
export function normalizeCode(input: string): string | undefined {
  const code = input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return code.length === CODE_LENGTH && [...code].every((character) => CROCKFORD.includes(character)) ? code : undefined;
}

const digest = (purpose: string, value: string) => createHash('sha256').update(`${purpose}\0${value}`).digest('hex');

export function sameSecret(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new DemoStorageError();
  return value;
}

export function createAccess(client: DemoClient, scope: { customerId: string; ledgerId: string }) {
  const own = 'customer_id = $1 AND ledger_id = $2';
  const params = (...values: unknown[]) => [scope.customerId, scope.ledgerId, ...values];
  // Someone holds a valid session made from invitation `i`: not signed out, not expired.
  const guestInSession = `EXISTS (SELECT 1 FROM meeting_demo_access a
    WHERE a.invitation_id = i.invitation_id AND a.customer_id = i.customer_id AND a.ledger_id = i.ledger_id
      AND a.revoked_at IS NULL AND a.expires_at > ${NOW})`;
  // Appends a person to a meeting's roster (a JSON array) unless they are on it, while it has room.
  const addToRoster = (participantId: string, displayName: string) => `roster = json_insert(roster, '$[#]',
      json_object('participantId', ${participantId}, 'displayName', ${displayName}))`;
  const notOnRoster = (participantId: string, maximum: string) => `NOT EXISTS (SELECT 1 FROM json_each(meeting_demo_meetings.roster)
      WHERE json_extract(json_each.value, '$.participantId') = ${participantId})
    AND json_array_length(meeting_demo_meetings.roster) < ${maximum}`;

  return {
    /** Creates an invitation and returns its code. Only a hash is stored, so the code is shown once. */
    async createInvitation(input: InvitationInput): Promise<CreatedInvitation> {
      const { role } = input;
      if (role !== 'host' && role !== 'participant') throw new TypeError('The role must be host or participant.');
      const guest = input.guest === true;
      if (guest && role !== 'participant') throw new TypeError('Only participant invitations can be guest invitations.');
      if (guest && input.displayName !== undefined) throw new TypeError('A guest chooses their own name when signing in.');
      const displayName = guest ? GUEST_PLACEHOLDER : cleanDisplayName(input.displayName ?? '');
      if (displayName === undefined) throw new TypeError(NAME_RULE_TEXT);
      let participantId: string | null = null;
      if (role === 'participant') {
        // Opaque by default: participant IDs are copied to Consent Ledger, the database, and logs.
        participantId = input.participantId ?? `p-${randomBytes(6).toString('hex')}`;
        if (!PARTICIPANT_ID.test(participantId)) {
          throw new TypeError('Use a participant ID of 3 to 41 lowercase letters, digits, - or _, not a name or email.');
        }
      } else if (input.participantId !== undefined) {
        throw new TypeError('Host invitations have no participant ID.');
      }
      const hours = input.hours ?? 24;
      if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new TypeError('An invitation lasts 1 to 168 hours.');
      const code = newCode();
      const rows = await client.query(`INSERT INTO meeting_demo_invitations
          (customer_id, ledger_id, invitation_id, code_sha256, role, participant_id, display_name, guest, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${nowPlus("'+' || $9 || ' hours'")})
        RETURNING expires_at`,
      params(randomUUID(), digest('invitation', normalizeCode(code)!), role, participantId, displayName, guest, hours));
      return { code, role, participantId, displayName, guest, expiresAt: text(rows[0]?.expires_at) };
    },

    /**
     * Exchanges a valid, unused code for a new session token. The code is then used up. A guest
     * invitation also needs the name its holder typed: without one the answer is 'name-required'
     * and the code still works. A guest who signs in while a meeting is open joins it at once.
     * For any other invitation the name is ignored.
     */
    async redeem(input: string, displayName?: string): Promise<{ token: string; expiresAt: Date } | 'name-required' | undefined> {
      const code = normalizeCode(input);
      if (!code) return undefined;
      const name = displayName === undefined ? undefined : cleanDisplayName(displayName);
      if (displayName !== undefined && name === undefined) throw new TypeError(NAME_RULE_TEXT);
      const codeHash = digest('invitation', code);
      if (name === undefined) {
        const rows = await client.query(`SELECT 1 FROM meeting_demo_invitations
          WHERE ${own} AND code_sha256 = $3 AND guest = 1 AND redeemed_at IS NULL AND revoked_at IS NULL
            AND expires_at > ${NOW}`, params(codeHash));
        if (rows.length === 1) return 'name-required';
      }
      const token = randomBytes(32).toString('base64url');
      const csrfToken = randomBytes(32).toString('base64url');
      // One transaction, so the code is used up only if its session is created, and a guest is
      // added to the open meeting together with it. Application transactions run one at a time, so guests
      // who sign in at the same moment all join. A guest invitation is never used up without a name.
      const expiresAt = await client.transaction(async (tx) => {
        const [invitation] = await tx.query(`UPDATE meeting_demo_invitations
          SET redeemed_at = ${NOW}, display_name = CASE WHEN guest = 1 THEN $4 ELSE display_name END
          WHERE ${own} AND code_sha256 = $3 AND redeemed_at IS NULL AND revoked_at IS NULL
            AND expires_at > ${NOW} AND (guest = 0 OR $4 IS NOT NULL)
          RETURNING invitation_id, expires_at, guest, participant_id, display_name`, params(codeHash, name ?? null));
        if (!invitation) return undefined;
        const [session] = await tx.query(`INSERT INTO meeting_demo_access
            (token_sha256, customer_id, ledger_id, invitation_id, csrf_token, expires_at)
          VALUES ($3, $1, $2, $4, $5, min($6, ${nowPlus("'+' || $7 || ' hours'")}))
          RETURNING expires_at`,
        params(digest('session', token), invitation.invitation_id, csrfToken, invitation.expires_at, SESSION_HOURS));
        if (invitation.guest === 1) {
          await tx.query(`UPDATE meeting_demo_meetings SET ${addToRoster('$3', '$4')}
            WHERE ${own} AND status = 'open' AND ${notOnRoster('$3', '$5')}`,
          params(invitation.participant_id, invitation.display_name, MAX_PARTICIPANTS));
        }
        return text(session?.expires_at);
      });
      return expiresAt === undefined ? undefined : { token, expiresAt: new Date(expiresAt) };
    },

    /** The viewer for a session token, while both the session and its invitation are valid. */
    async viewerFor(token: string): Promise<Viewer | undefined> {
      if (!TOKEN.test(token)) return undefined;
      const rows = await client.query(`SELECT a.csrf_token, i.role, i.participant_id, i.display_name
        FROM meeting_demo_access a
        JOIN meeting_demo_invitations i ON i.invitation_id = a.invitation_id
          AND i.customer_id = a.customer_id AND i.ledger_id = a.ledger_id
        WHERE a.customer_id = $1 AND a.ledger_id = $2 AND a.token_sha256 = $3
          AND a.revoked_at IS NULL AND a.expires_at > ${NOW} AND i.revoked_at IS NULL`,
      params(digest('session', token)));
      const row = rows[0];
      if (!row) return undefined;
      const csrfToken = text(row.csrf_token);
      const displayName = text(row.display_name);
      if (row.role === 'host') return { role: 'host', displayName, participantId: null, csrfToken };
      if (row.role === 'participant') return { role: 'participant', displayName, participantId: text(row.participant_id), csrfToken };
      throw new DemoStorageError();
    },

    /**
     * The LiveKit identities of everyone who holds a valid browser session now: not signed out,
     * not expired, and from an invitation that was not revoked. Only they may stay in a call.
     */
    async mediaIdentities(): Promise<Set<string>> {
      const rows = await client.query(`SELECT i.role, i.participant_id, a.csrf_token
        FROM meeting_demo_access a
        JOIN meeting_demo_invitations i ON i.invitation_id = a.invitation_id
          AND i.customer_id = a.customer_id AND i.ledger_id = a.ledger_id
        WHERE a.customer_id = $1 AND a.ledger_id = $2
          AND a.revoked_at IS NULL AND a.expires_at > ${NOW} AND i.revoked_at IS NULL`, params());
      return new Set(rows.map((row) => row.role === 'participant' ? text(row.participant_id) : hostIdentity(text(row.csrf_token))));
    },

    /** Whether the participant holds a valid browser session now, and so can reach Withdraw. */
    async hasSession(participantId: string): Promise<boolean> {
      const rows = await client.query(`SELECT 1 FROM meeting_demo_access a
        JOIN meeting_demo_invitations i ON i.invitation_id = a.invitation_id
          AND i.customer_id = a.customer_id AND i.ledger_id = a.ledger_id
        WHERE a.customer_id = $1 AND a.ledger_id = $2 AND i.role = 'participant' AND i.participant_id = $3
          AND a.revoked_at IS NULL AND a.expires_at > ${NOW} AND i.revoked_at IS NULL
        LIMIT 1`, params(participantId));
      return rows.length === 1;
    },

    async signOut(token: string): Promise<void> {
      if (!TOKEN.test(token)) return;
      await client.query(`UPDATE meeting_demo_access SET revoked_at = ${NOW}
        WHERE ${own} AND token_sha256 = $3 AND revoked_at IS NULL`, params(digest('session', token)));
    },

    /** Revokes invitations, which also ends every session created from them. */
    async revoke(target: { participantId: string } | { all: true }): Promise<number> {
      const participantId = 'participantId' in target ? target.participantId : null;
      const rows = await client.query(`UPDATE meeting_demo_invitations SET revoked_at = ${NOW}
        WHERE ${own} AND revoked_at IS NULL AND ($3 IS NULL OR participant_id = $3) RETURNING 1`,
      params(participantId));
      return rows.length;
    },

    /**
     * Revokes a guest's invitation, which also ends their session. Only guest invitations: the
     * host's page never revokes one the operator issued.
     */
    async revokeGuest(participantId: string): Promise<'revoked' | 'already' | 'not-found'> {
      return client.transaction(async (tx) => {
        const revoked = await tx.query(`UPDATE meeting_demo_invitations SET revoked_at = ${NOW}
          WHERE ${own} AND guest = 1 AND participant_id = $3 AND revoked_at IS NULL
          RETURNING 1`, params(participantId));
        if (revoked.length > 0) return 'revoked';
        const known = await tx.query(`SELECT 1 FROM meeting_demo_invitations
          WHERE ${own} AND guest = 1 AND participant_id = $3 LIMIT 1`, params(participantId));
        return known.length > 0 ? 'already' : 'not-found';
      });
    },

    async list(): Promise<InvitationInfo[]> {
      const rows = await client.query(`SELECT role, participant_id, display_name, guest, created_at, expires_at,
          redeemed_at IS NOT NULL AS redeemed, revoked_at IS NOT NULL AS revoked
        FROM meeting_demo_invitations WHERE ${own} ORDER BY created_at`, params());
      return rows.map((row) => ({
        role: row.role === 'host' ? 'host' : 'participant',
        participantId: row.participant_id === null ? null : text(row.participant_id),
        displayName: text(row.display_name),
        guest: row.guest === 1,
        createdAt: text(row.created_at),
        expiresAt: text(row.expires_at),
        redeemed: row.redeemed === 1,
        revoked: row.revoked === 1,
      }));
    },

    /**
     * This scope's guest links: the current ones (waiting or joined) first, then those that ended
     * within the last day, newest first within each. Current links always fit within the limit, so
     * a guest who is still signed in can always be revoked from the host page. A guest has joined
     * while a session made from their link is valid, and left once none is.
     */
    async guests(): Promise<GuestInfo[]> {
      const rows = await client.query(`SELECT i.participant_id, i.display_name, i.redeemed_at IS NOT NULL AS redeemed,
          i.created_at, i.expires_at,
          CASE WHEN i.revoked_at IS NOT NULL THEN 'revoked'
            WHEN i.expires_at <= ${NOW} THEN 'expired'
            WHEN i.redeemed_at IS NULL THEN 'waiting'
            WHEN ${guestInSession} THEN 'joined'
            ELSE 'left' END AS status
        FROM meeting_demo_invitations i
        WHERE i.customer_id = $1 AND i.ledger_id = $2 AND i.guest = 1 AND i.expires_at > ${nowPlus("'-1 day'")}
        ORDER BY (i.revoked_at IS NULL AND i.expires_at > ${NOW} AND (i.redeemed_at IS NULL OR ${guestInSession})) DESC,
          i.created_at DESC, i.invitation_id
        LIMIT 100`, params());
      return rows.map((row) => {
        const status = row.status as GuestStatus;
        if (!GUEST_STATUSES.has(status)) throw new DemoStorageError();
        return {
          participantId: text(row.participant_id),
          // Until they sign in, the row holds only the placeholder.
          displayName: row.redeemed === 1 ? text(row.display_name) : null,
          status,
          createdAt: text(row.created_at),
          expiresAt: text(row.expires_at),
        };
      });
    },

    /**
     * How many people hold a current participant invitation, counting guests who have not signed
     * in yet, and how many of those guests there are. Guest links are limited by these. A guest
     * whose session ended does not count: their code is used up, so they can never come back.
     */
    async invited(): Promise<{ participants: number; waitingGuests: number }> {
      const rows = await client.query(`SELECT count(DISTINCT i.participant_id) AS participants,
          count(DISTINCT CASE WHEN i.guest = 1 AND i.redeemed_at IS NULL THEN i.participant_id END) AS waiting
        FROM meeting_demo_invitations i
        WHERE i.customer_id = $1 AND i.ledger_id = $2 AND i.role = 'participant' AND i.revoked_at IS NULL
          AND i.expires_at > ${NOW} AND (i.guest = 0 OR i.redeemed_at IS NULL OR ${guestInSession})`, params());
      const participants = Number(rows[0]?.participants);
      const waitingGuests = Number(rows[0]?.waiting);
      if (!Number.isSafeInteger(participants) || !Number.isSafeInteger(waitingGuests)) throw new DemoStorageError();
      return { participants, waitingGuests };
    },

    /**
     * Everyone holding a current participant invitation, by their latest display name. A guest is
     * included while they are signed in with their own name: before that they have no name, and
     * once their session ends their used code can never sign them in again.
     */
    async roster(): Promise<RosterEntry[]> {
      const rows = await client.query(`SELECT participant_id, display_name FROM (
          SELECT i.participant_id, i.display_name,
            row_number() OVER (PARTITION BY i.participant_id ORDER BY i.created_at DESC) AS latest
          FROM meeting_demo_invitations i
          WHERE i.customer_id = $1 AND i.ledger_id = $2 AND i.role = 'participant' AND i.revoked_at IS NULL
            AND i.expires_at > ${NOW} AND (i.guest = 0 OR (i.redeemed_at IS NOT NULL AND ${guestInSession})))
        WHERE latest = 1 ORDER BY participant_id`, params());
      return rows.map((row) => ({ participantId: text(row.participant_id), displayName: text(row.display_name) }));
    },

    /**
     * Adds a signed-in guest to the open meeting when they are missing from it. A guest who signs
     * in at the moment the host opens a meeting can miss both the roster it opens with and the join
     * at sign-in; their page asks for its meetings every few seconds, and this repairs it then.
     */
    async joinOpenMeeting(participantId: string): Promise<boolean> {
      const rows = await client.query(`UPDATE meeting_demo_meetings SET ${addToRoster('g.participant_id', 'g.display_name')}
        FROM (SELECT i.participant_id, i.display_name FROM meeting_demo_invitations i
          WHERE i.customer_id = $1 AND i.ledger_id = $2 AND i.role = 'participant' AND i.guest = 1 AND i.participant_id = $3
            AND i.redeemed_at IS NOT NULL AND i.revoked_at IS NULL AND i.expires_at > ${NOW} AND ${guestInSession}
          ORDER BY i.created_at DESC LIMIT 1) AS g
        WHERE meeting_demo_meetings.customer_id = $1 AND meeting_demo_meetings.ledger_id = $2
          AND meeting_demo_meetings.status = 'open' AND ${notOnRoster('g.participant_id', '$4')}
        RETURNING 1`, params(participantId, MAX_PARTICIPANTS));
      return rows.length > 0;
    },
  };
}

export function cookieName(secure: boolean): string {
  // The __Host- prefix makes browsers refuse the cookie unless it is Secure, host-only, and Path=/.
  return secure ? '__Host-consent-ledger-demo' : 'consent-ledger-demo';
}

export function sessionCookie(secure: boolean, token: string, expiresAt: Date): string {
  const maxAge = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1_000));
  return `${cookieName(secure)}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

export function clearedCookie(secure: boolean): string {
  return `${cookieName(secure)}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return undefined;
}

/** Fixed-window counters per key, kept in memory: a simple limit, not abuse protection at scale. */
export function createRateLimiter(limit: number, windowMs: number, maxKeys = 10_000) {
  const windows = new Map<string, { count: number; resetAt: number }>();
  return {
    allow(key: string, now = Date.now()): boolean {
      let entry = windows.get(key);
      if (!entry || entry.resetAt <= now) {
        if (windows.size >= maxKeys) {
          for (const [stale, value] of windows) if (value.resetAt <= now) windows.delete(stale);
          if (windows.size >= maxKeys) return false;
        }
        entry = { count: 0, resetAt: now + windowMs };
        windows.set(key, entry);
      }
      entry.count += 1;
      return entry.count <= limit;
    },
  };
}
