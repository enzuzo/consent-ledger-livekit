# Consent Ledger integration

How this integration stores consent decisions in Enzuzo Consent Ledger, the transport rules, and Consent Ledger's limitations.

Consent Ledger stores consent records only. Audio and video go to a private storage bucket the application owner chooses, which LiveKit egress uploads to, and the application's own database keeps the current state ([storage.md](storage.md)). Consent Ledger request bodies are capped at 64 KiB.

## Endpoints used

```text
POST <baseUrl>/consent/v1/:ledgerId/state             no authentication (a public write endpoint by design)
GET  <baseUrl>/consent/v1/:ledgerId/state/:recordId   Authorization: Bearer <token with ledger:read>
```

Set `baseUrl` to the API base URL for your Consent Ledger. The integration was tested with `https://api.enzuzo.com`. The client keeps path prefixes, so a proxy at `https://gateway.example.com/ledger` receives writes at `https://gateway.example.com/ledger/consent/v1/<ledgerId>/state`. [Consent Ledger API documentation](https://help.enzuzo.com/en/collections/19807799-consent-ledger-api)

These are Consent Ledger API v1. The write body names its ledger in `ledgerId`, which must match the path. Consent Ledger answers an accepted write with HTTP 202 and a small resource whose `metadata.id` is the new record ID:

```json
{
  "apiVersion": "v1",
  "kind": "RecordConsentStateResponse",
  "metadata": {
    "ledgerId": "5ae66dc4-2a1a-4c84-b559-c7959100bb24",
    "recordedAt": "2026-10-20T17:22:05Z",
    "id": "0193a5b2-7c41-7d2e-9f10-3b8e2c4d5a6f"
  }
}
```

A read returns the stored record in two parts. `metadata` holds the `ledgerId`, the record's `id`, `recordedAt`, the submitted metadata (`user`, `session`, `settings`, and so on), and the `country` and `region` Consent Ledger adds; `spec` holds the submitted `surface`, `categories`, and `action`. A record written by this integration's mapping looks like this:

```json
{
  "apiVersion": "v1",
  "kind": "ConsentState",
  "metadata": {
    "ledgerId": "5ae66dc4-2a1a-4c84-b559-c7959100bb24",
    "id": "0193a5b2-7c41-7d2e-9f10-3b8e2c4d5a6f",
    "recordedAt": "2026-10-20T17:22:05Z",
    "user": "participant-7f3a",
    "session": "room-2c91",
    "settings": "notice-v3",
    "country": "CA",
    "region": "Ontario"
  },
  "spec": {
    "surface": {
      "kind": "meeting",
      "metadata": {
        "platform": "livekit",
        "custom": {
          "sdk": "consent-ledger-livekit",
          "submissionId": "6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f",
          "purposeId": "meeting-recording",
          "revision": 1,
          "choice": "accept"
        }
      }
    },
    "categories": ["analytics"],
    "action": "accept"
  }
}
```

HTTP 202 means the write is durably queued. The record may not be readable immediately, and the 202 is not a confirmed receipt. Consent Ledger issues time-ordered UUIDv7 record IDs, stores every UUID in lowercase, and stores `categories` without duplicates. Error responses are RFC 9457 `application/problem+json`; the integration uses only their status codes.

The client calls only these two paths. It never repeats a write and never falls back to another endpoint: a second attempt could store a second record.

## Adapter behaviour

`createLedgerConsentAdapter({ client, mapping })` turns each decision into a payload with the injected `mapping`, writes it once, and reads it back until the confirmation deadline (`confirmationTimeoutMs` of the consent client, 5 seconds by default).

### Before the write

The consent client makes a decision current, with a `pending` receipt and no record ID, before the adapter sends anything. A decline or withdrawal therefore blocks recording at once, and a `pending` receipt can exist for a write that has not been acknowledged yet, or that never reached Consent Ledger because the process stopped.

### Outcomes

| Outcome | Receipt status |
| --- | --- |
| The mapping throws, or the client refuses the payload before sending | `failed` |
| Write rejected before enqueueing (HTTP 400, 404, 411, 413, 415, 429) | `failed` |
| Write outcome uncertain (timeout, network failure, 5xx or another status, or a 202 whose acknowledgement is unreadable, not the v1 shape, or names another ledger) | `unknown` |
| Write not answered before the confirmation deadline | `unknown` |
| Accepted, and the record read back matches the payload | `confirmed` |
| Accepted, but not readable before the deadline, or a read fails | `pending` with `recordId` |
| Accepted, but the record read back under that ID does not match | `failed` |

A write that was attempted but not acknowledged is never reported as stored: only a 202 with a valid acknowledgement gives a record ID, and only a matching read-back gives `confirmed`. `unknown` and `failed` receipts are never sent again automatically; `reconcile()` reports them for an operator.

### Receipt matching

A receipt is `confirmed` only when the record read back matches the payload the mapping produced for this submission. `matchesPayload` in `src/ledger/consent-adapter.ts` compares exactly these fields:

| Field in the record read back | Compared with | How |
| --- | --- | --- |
| `metadata.ledgerId` | The payload's `ledgerId` | Equal, ignoring letter case |
| `spec.action` | The payload's `action` | Equal |
| `spec.categories` | The payload's `categories`, with duplicates removed (first occurrence kept) | Equal arrays, in order |
| `spec.surface` | The payload's `surface`: `kind`, and `metadata` with `platform` and `custom` (`sdk`, `submissionId`, `purposeId`, `revision`, `choice`) | Deeply equal |
| `metadata`, without `ledgerId`, `id`, `recordedAt`, `country`, and `region` | The payload's `metadata` (`user`, `session`, `settings`) | Deeply equal: no field missing and none added |

Deep equality ignores properties whose value is `undefined`, and compares arrays in order. Because the surface carries the submission ID, purpose, revision, and choice, and the metadata carries the participant and session, a record for another decision or another meeting never confirms this one. If Consent Ledger starts returning other metadata fields, confirmations fail (and so deny recording) until matching is updated.

### Read-back and 404

As soon as Consent Ledger accepts the write, the adapter hands the record ID to the consent client (`context.accepted`), which saves it with the pending decision, so a restart during read-back keeps it. Read-back after a write starts after 100 ms (`readBackIntervalMs`), and the delay doubles up to 1 second between attempts; a later refresh reads at once.

- **Temporary 404.** Consent Ledger writes asynchronously, so a read right after the write can answer 404 for a few seconds. The adapter treats 404 as "not readable yet" and retries with backoff until 100 ms before the confirmation deadline, then returns `pending` with the record ID.
- **Persistent 404.** A record that is still missing later, for example because the record ID is wrong, the record is not in this ledger, or Consent Ledger failed to process a queued write (it reports no such failure to the client), is never turned into `failed` by a 404. The receipt stays `pending`, and `consent.refreshConfirmation(scope)` and `reconcile()` read it again each time they run, without writing again. Investigate receipts that stay `pending`.
- **Other read failures.** A read that fails (401, 403, 429, another status, timeout, network failure) or returns something other than a v1 record for this ledger and record ends the read-back at once and leaves the receipt `pending`.

A later read of a record whose fields no longer match makes the receipt `failed`. A `confirmed` receipt is not read again. None of these outcomes causes a second write, and only `confirmed` permits recording. The mapping must be deterministic, because refresh compares the stored record with a fresh mapping: let pending receipts settle before deploying a mapping change.

## Mapping

`proposedLedgerMapping()` implements this table. Its one option, `surfaceKind`, changes the surface kind from `meeting` to another kind Consent Ledger accepts: `mobile`, `chat`, `voice`, or `device`. `web`, Consent Ledger's surface for website consent banners, is not allowed.

The field names and locations follow Consent Ledger API v1. Both `proposedLedgerMapping()` and `readReceiptFields()` use the definitions in `src/ledger/mapping.ts`. Applications that use `readReceiptFields()` can stay independent of where the fields are stored.

| Decision field | Consent Ledger record | Notes |
| --- | --- | --- |
| (every record) | `surface.kind: 'meeting'` | Consent Ledger rejects surface kinds it does not define. The client writes only the kinds in `LEDGER_SURFACE_KINDS`: `web`, `mobile`, `chat`, `voice`, `meeting`, and `device`. Consent Ledger also accepts `other`, which requires `metadata.platform`; the client does not write it. |
| (every record) | `surface.metadata.platform: 'livekit'` | The meeting platform, in Consent Ledger's own `platform` field. |
| (every record) | `surface.metadata.custom.sdk: 'consent-ledger-livekit'` | The integration that wrote the record. |
| `accept` | `action: 'accept'`, `categories: ['analytics']` | Consent Ledger has no recording category. The integration uses `analytics` to store an acceptance. |
| `decline`, `withdraw` | `action: 'decline'`, `categories: []` | Consent Ledger's documented way to change or withdraw consent is a new record for the same `metadata.user` with a different `categories` list; it has no separate withdrawal value. |
| `choice` (`accept`, `decline`, or `withdraw`) | `surface.metadata.custom.choice` | Keeps decline and withdraw distinct. |
| `purposeId` | `surface.metadata.custom.purposeId` | With the choice, makes each receipt understandable on its own. |
| `revision` | `surface.metadata.custom.revision` | Orders decisions inside the integration; Consent Ledger has no revision field. |
| submission ID | `surface.metadata.custom.submissionId` | Ties the record to the submission in your database. |
| `participantId` | `metadata.user` | Consent Ledger's opaque end-user identifier. Use an opaque ID, never a name or email address. |
| `sessionId` | `metadata.session` | The meeting. Use a unique ID per meeting, such as the LiveKit room name. |
| `noticeVersion` | `metadata.settings` | Consent Ledger defines this field as what the person was shown. |

The `analytics` category is a storage mapping only. It does not change what participants are asked: the application must still ask clearly whether they agree to be recorded. Permission never comes from a Consent Ledger category; it comes from the participant's current decision in your database, an `accept` with a confirmed receipt.

Consent Ledger keeps the fields it defines, and everything under `metadata.custom` and `surface.metadata.custom` as sent, and drops any other field before storing the record. In surface metadata it defines only `platform` for every surface kind (and browser fields for `web`), so this mapping puts its own fields in `surface.metadata.custom`. The client refuses any other surface field before sending, so a field is never dropped without notice.

## Sessions

The application defines the session; Consent Ledger does not decide where one meeting ends and another starts. Use a unique ID per meeting, such as the LiveKit room name. The integration keeps each meeting separate throughout: an acceptance in one session never permits recording in another, where the participant starts with no decision, and each decision in each session becomes its own record.

**Storing a session ID is not searching by it.** Each record carries its session, but Consent Ledger cannot look records up by meeting or by person: its only read is by record ID. The integration does not depend on any lookup.

So receipts are read by record ID:

- **During a meeting.** `getCurrentDecision({ sessionId, participantId, purposeId })` returns the current decision and its record ID, kept in the injected store. A newer decision replaces it.
- **When the meeting ends.** The session's current decisions are deleted (`endSession`, or the `room_finished` webhook).
- **Afterwards.** The SQLite consent store keeps a session-to-receipt index in `consent_receipts`: a reference from each submission to its record ID, including superseded decisions and meetings that have ended (`store.listReceipts({ sessionId })`). With the in-memory store, save `{ sessionId, participantId, purposeId, submissionId, recordId }` yourself, for example from a `subscribe()` listener when a receipt is confirmed.

A receipt reference is not the decision itself: read the record by its ID.

## Consent Ledger limitations

- **Lookup by person or meeting.** Records are read by record ID only.
- **Duplicate-request protection.** A repeated write creates a second record. `submissionId` identifies a submission and `revision` orders decisions, but storing them does not make Consent Ledger reject duplicates. The integration never repeats an uncertain write.
- **Deletion.** Records cannot be deleted through the API. Receipt references and recording jobs in your database, and recording files in your bucket, are yours to retain or delete ([storage.md](storage.md#retention-and-deletion)).
- **Participant location.** Consent Ledger's `country` and `region` come from the IP address that sent the request: for this integration's server-side writes that is your backend, not the participant. The integration never presents them as a participant's location and does not collect participant IP addresses. If your application needs a participant's location, it would have to collect and store that itself; Consent Ledger does not establish it.

## Transport limits

`createHttpLedgerClient` validates its settings at creation: an HTTPS base URL, optionally with a path prefix, and with no credentials, query, fragment, empty path segment, or path segment named `consent`; a ledger UUID; a read token without spaces or control characters; and a 1 to 60,000 ms timeout. Plain HTTP is accepted only for the loopback hosts `localhost`, `127.0.0.1`, and `[::1]`, on any port, for local development.

Outgoing objects reject unexpected fields instead of silently dropping them. Write payloads must be plain JSON: undefined values, non-finite numbers, functions, unsupported objects, cycles, and special properties are rejected before any request. A payload is limited to a depth of 64, 10,000 serialized values, and Consent Ledger's 65,536-byte UTF-8 request limit.

Read responses and write acknowledgements are limited to 131,072 bytes of actual streamed data, regardless of `Content-Length`. A read must be `apiVersion: "v1"`, `kind: "ConsentState"`, for the configured ledger and the requested record; anything else is `invalid-response`. A 202 must carry `kind: "RecordConsentStateResponse"` with a UUID `metadata.id` for the configured ledger; anything else leaves the write `unknown`. Reads accept category and action values Consent Ledger may add later, and any surface kind, so older records stay readable; writes still use the known sets, including the six surface kinds in `LEDGER_SURFACE_KINDS`. Surface metadata may hold only `platform`, a string, and `custom`, a JSON object; `metadata.custom` must be a JSON object too.

Both calls accept `{ signal }` to cancel early. A write cancelled before sending is `rejected`; once sent, it is `unknown`. Read failures throw `LedgerHttpError` with a `code`: `invalid-settings`, `invalid-request`, `timeout`, `aborted`, `network`, `unauthorized`, `forbidden`, `rate-limited`, `http-status`, `response-too-large`, or `invalid-response`. Error messages never include tokens or response bodies. Returned records are not redacted and should not be logged in full.
