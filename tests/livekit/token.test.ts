import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { TokenVerifier } from 'livekit-server-sdk';
import { createRoomToken } from '../../src/livekit/token.js';

test('signs a five-minute room token with only microphone and camera grants and preserves explicit values', async () => {
  const config = {
    apiKey: ' synthetic-api-key ',
    apiSecret: ' synthetic-secret-for-local-token-tests-only ',
    room: ' synthetic-room ',
  };
  const identity = ' synthetic-alice ';
  const before = Math.floor(Date.now() / 1_000);
  const token = await createRoomToken(config, identity);
  const after = Math.floor(Date.now() / 1_000);
  const claims = await new TokenVerifier(config.apiKey, config.apiSecret).verify(token);

  assert.equal(claims.iss, config.apiKey);
  assert.equal(claims.sub, identity);
  assert.ok(typeof claims.exp === 'number');
  assert.ok(claims.exp >= before + 300 && claims.exp <= after + 300);
  assert.deepEqual(claims.video, {
    roomJoin: true,
    room: config.room,
    canPublish: true,
    canSubscribe: true,
    canPublishData: false,
    canPublishSources: ['microphone', 'camera'],
    roomCreate: false,
    roomList: false,
    roomAdmin: false,
    roomRecord: false,
    ingressAdmin: false,
  });
  for (const field of ['sip', 'inference', 'observability', 'roomConfig', 'roomPreset']) {
    assert.equal(claims[field], undefined);
  }
});

test('rejects missing, blank, or incorrectly typed inputs without environment fallback or value disclosure', () => {
  // A fresh process receives synthetic environment values only. No real settings
  // are read, replaced, or restored, and LiveKit's SDK itself makes no network request.
  const moduleUrl = new URL('../../src/livekit/token.ts', import.meta.url).href;
  const script = [
    "import assert from 'node:assert/strict';",
    "import { AccessToken, TokenVerifier } from 'livekit-server-sdk';",
    'import { createRoomToken } from ' + JSON.stringify(moduleUrl) + ';',
    "const fallbackKey = 'synthetic-env-api-key';",
    "const fallbackSecret = 'synthetic-env-secret-for-token-tests-only';",
    // Establish that the installed LiveKit SDK would accept its environment fallback.
    "const fallbackToken = await new AccessToken(undefined, undefined, { identity: 'synthetic-fallback-check' }).toJwt();",
    'const fallbackClaims = await new TokenVerifier(fallbackKey, fallbackSecret).verify(fallbackToken);',
    'assert.equal(fallbackClaims.iss, fallbackKey);',
    "const config = { apiKey: 'synthetic-explicit-key', apiSecret: 'synthetic-explicit-secret-for-token-tests-only', room: 'synthetic-room' };",
    "const identity = 'synthetic-alice';",
    "const invalid = [undefined, null, '', String.fromCharCode(32, 9, 10), 42, false, {}, [], Symbol('synthetic')];",
    'const inputs = [];',
    'for (const value of invalid) {',
    '  inputs.push([value, identity], [config, value]);',
    "  for (const field of ['apiKey', 'apiSecret', 'room']) inputs.push([{ ...config, [field]: value }, identity]);",
    '}',
    "for (const field of ['apiKey', 'apiSecret', 'room']) {",
    '  const missing = { ...config };',
    '  delete missing[field];',
    '  inputs.push([missing, identity]);',
    '}',
    'for (const [candidate, candidateIdentity] of inputs) {',
    '  await assert.rejects(() => createRoomToken(candidate, candidateIdentity), (error) => {',
    '    assert.ok(error instanceof TypeError);',
    "    assert.equal(error.message, 'Room token input requires nonblank apiKey, apiSecret, room, and identity strings.');",
    '    return true;',
    '  });',
    '}',
  ].join('\n');
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], {
    cwd: new URL('../../', import.meta.url),
    env: {
      LIVEKIT_API_KEY: 'synthetic-env-api-key',
      LIVEKIT_API_SECRET: 'synthetic-env-secret-for-token-tests-only',
    },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr || child.stdout || 'Synthetic token input checks failed.');
});

test('adds an optional display name without changing the identity or grants, and rejects a blank or long one', async () => {
  const config = { apiKey: 'synthetic-api-key', apiSecret: 'synthetic-secret-for-local-token-tests-only', room: 'synthetic-room' };
  const verifier = new TokenVerifier(config.apiKey, config.apiSecret);
  const named = await verifier.verify(await createRoomToken(config, 'synthetic-alice', { name: 'Alice' }));
  assert.equal(named.sub, 'synthetic-alice');
  assert.equal(named.name, 'Alice');
  assert.deepEqual(named.video?.canPublishSources, ['microphone', 'camera']);
  const unnamed = await verifier.verify(await createRoomToken(config, 'synthetic-alice'));
  assert.equal(unnamed.name, undefined);
  for (const name of ['', '   ', 'x'.repeat(101), 42]) {
    await assert.rejects(() => createRoomToken(config, 'synthetic-alice', { name } as { name: string }), TypeError);
  }
});
