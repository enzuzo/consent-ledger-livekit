# Changelog

## 1.0.0

First public release of the Consent Ledger LiveKit reference integration: per-participant recording consent for LiveKit meetings, with every decision recorded in Enzuzo Consent Ledger.

- **Consent** (`consent-ledger-livekit`): accept, decline, and withdraw per participant, meeting, and purpose; permission checks that block recording unless an acceptance is confirmed; the Enzuzo Consent Ledger API v1 client, with one write per decision and receipts confirmed by reading the record back.
- **Recording** (`consent-ledger-livekit/livekit`): join tokens and a recording controller that starts LiveKit participant egress only after a confirmed acceptance, requests a stop as soon as a participant declines or withdraws, follows LiveKit's webhooks, and recovers after a restart with `reconcile()`.
- **Storage** (`consent-ledger-livekit/drizzle`): persistent SQLite stores for current decisions, receipt references, and recording jobs, with migrations.
- **Meeting app** (`demo/`): a complete browser app built on the integration, which runs locally with simulated services or with your own Consent Ledger, LiveKit project, and bucket.
- A test suite that runs without any account.
- A local package can be built with `npm pack` (`consent-ledger-livekit-1.0.0.tgz`); it is not published to npm. Requires Node.js 22.14 or newer.

Known limitations are listed in the [README](README.md#7-known-limitations).
