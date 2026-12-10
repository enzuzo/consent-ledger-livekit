import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import {
  EgressInfo,
  EgressStatus,
  EncodedFileOutput,
  ParticipantEgressRequest,
  type EncodedOutputs,
} from 'livekit-server-sdk';
import {
  createConsentClient,
  createHttpLedgerClient,
  createLedgerConsentAdapter,
  createMemoryConsentStore,
  proposedLedgerMapping,
} from '../../src/index.js';
import { createRecordingController, type ParticipantEgressClient } from '../../src/livekit/index.js';
import { startFakeLedgerServer } from '../support/fake-ledger-server.js';

// End to end through the real Consent Ledger HTTP client, adapter, consent client, and recording controller:
// recording never starts while Consent Ledger cannot be reached or a receipt is not confirmed, and the
// decision is written once, never again.

const ledgerId = '11111111-1111-4111-8111-111111111111';
const readToken = 'synthetic-read-token';
const room = 'synthetic-room';
const blocked = { permitted: false, blocked: [{ participantId: 'alice', reason: 'unconfirmed' }] };

// Stands in for LiveKit egress and records every start request.
function fakeEgress() {
  const started: string[] = [];
  const egresses: EgressInfo[] = [];
  const client: ParticipantEgressClient = {
    async startParticipantEgress(roomName, identity, output) {
      started.push(identity);
      const info = new EgressInfo({
        egressId: `egress-${egresses.length + 1}`,
        roomName,
        status: EgressStatus.EGRESS_STARTING,
        request: {
          case: 'participant',
          value: new ParticipantEgressRequest({ roomName, identity, fileOutputs: output.file ? [output.file] : [] }),
        },
      });
      egresses.push(info);
      return info;
    },
    async stopEgress(egressId) {
      const info = egresses.find((candidate) => candidate.egressId === egressId)!;
      info.status = EgressStatus.EGRESS_ENDING;
      return info;
    },
    async listEgress(filter) {
      return egresses.filter((info) => info.roomName === filter?.roomName &&
        (!filter.active || info.status < EgressStatus.EGRESS_COMPLETE));
    },
  };
  return { client, started };
}

function output({ room: roomName, participantId }: { room: string; participantId: string }): EncodedOutputs {
  return { file: new EncodedFileOutput({ filepath: `recordings/${roomName}/${participantId}.mp4` }) };
}

// A local port with nothing listening on it, so connections are refused.
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

// One participant accepts; the recording controller (starting on consent changes) is then asked again directly.
async function acceptAndSync(baseUrl: string, transport: typeof fetch = fetch) {
  let posts = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    if (init?.method === 'POST') posts += 1;
    return transport(input, init);
  };
  const store = createMemoryConsentStore();
  const consent = createConsentClient({
    store,
    confirmationTimeoutMs: 400,
    ledger: createLedgerConsentAdapter({
      client: createHttpLedgerClient({ baseUrl, ledgerId, readToken, timeoutMs: 1_000, fetchImpl }),
      mapping: proposedLedgerMapping(),
      readBackIntervalMs: 5,
    }),
  });
  const egress = fakeEgress();
  const recording = createRecordingController({ consent, egress: egress.client, purposeId: 'recording', output, decisions: store });
  const submitted = await consent.submitDecision({
    sessionId: room, participantId: 'alice', purposeId: 'recording', noticeVersion: 'notice-1', revision: 1, choice: 'accept',
  });
  await delay(50);
  const sync = await recording.syncParticipant({ room, participantId: 'alice' });
  const permission = await consent.checkPermission({ sessionId: room, purposeId: 'recording', participantIds: ['alice'] });
  return { receipt: submitted.confirmation.status, sync, permission, started: egress.started, posts: () => posts };
}

test('recording never starts while Consent Ledger cannot be reached, and the write is not repeated', async () => {
  const result = await acceptAndSync(`http://127.0.0.1:${await closedPort()}`);
  assert.equal(result.receipt, 'unknown');
  assert.deepEqual(result.permission, blocked);
  assert.equal(result.sync.permitted, false);
  assert.equal(result.sync.action, 'unchanged');
  assert.deepEqual(result.started, [], 'no egress was requested');
  assert.equal(result.posts(), 1, 'one write attempt, never retried');
});

test('recording never starts when receipt confirmation fails or does not finish; it starts once a receipt is confirmed', async () => {
  const server = await startFakeLedgerServer({ ledgerId, readToken, ingestionDelayMs: 5 });
  try {
    const cases: [string, typeof fetch, 'confirmed' | 'failed' | 'pending' | 'unknown'][] = [
      ['the write is refused (HTTP 400)', async (input, init) =>
        (init?.method === 'POST' ? new Response(null, { status: 400 }) : fetch(input, init)), 'failed'],
      ['the write gets a server error (HTTP 503)', async (input, init) =>
        (init?.method === 'POST' ? new Response(null, { status: 503 }) : fetch(input, init)), 'unknown'],
      ['the stored record differs from the decision', async (input, init) => {
        const response = await fetch(input, init);
        if (init?.method === 'POST' || response.status !== 200) return response;
        const record = await response.json() as { metadata: Record<string, unknown> };
        record.metadata.session = 'another-meeting';
        return Response.json(record);
      }, 'failed'],
      ['the record never becomes readable', async (input, init) =>
        (init?.method === 'POST' ? fetch(input, init) : new Response(null, { status: 404 })), 'pending'],
      ['reads fail after the write was accepted (HTTP 500)', async (input, init) =>
        (init?.method === 'POST' ? fetch(input, init) : new Response(null, { status: 500 })), 'pending'],
    ];
    for (const [label, transport, receipt] of cases) {
      const result = await acceptAndSync(server.baseUrl, transport);
      assert.equal(result.receipt, receipt, label);
      assert.deepEqual(result.permission, blocked, label);
      assert.deepEqual(result.started, [], `${label}: no egress was requested`);
      assert.equal(result.posts(), 1, `${label}: one write, never repeated`);
    }

    // Control: the same path with a receipt Consent Ledger confirms starts exactly one recording.
    const confirmed = await acceptAndSync(server.baseUrl);
    assert.equal(confirmed.receipt, 'confirmed');
    assert.deepEqual(confirmed.permission, { permitted: true });
    assert.deepEqual(confirmed.started, ['alice']);
    assert.equal(confirmed.posts(), 1);
  } finally {
    await server.close();
  }
});
