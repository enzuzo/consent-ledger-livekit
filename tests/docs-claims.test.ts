import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';

// Release wording and technical claims in the public documentation, and documented commands and
// functions checked against the package scripts and the entry points' real exports.

const root = new URL('..', import.meta.url);
const read = (path: string) => readFile(new URL(path, root), 'utf8');

async function publicMarkdown(dir = ''): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(new URL(dir || '.', root), { withFileTypes: true })) {
    if (['node_modules', 'dist', '.git', '.local'].includes(entry.name)) continue;
    if (dir === '' && ['internal', 'examples'].includes(entry.name)) continue;
    const path = `${dir}${entry.name}`;
    if (entry.isDirectory()) found.push(...(await publicMarkdown(`${path}/`)));
    else if (path.endsWith('.md')) found.push(path);
  }
  return found;
}

const FORBIDDEN: [RegExp, string][] = [
  [/0\.3 to 0\.8|275 ms|772 ms/, 'historical stop-time measurements'],
  [/\b(Alice|Bob|Carol|Zo[eë] Ng)\b/, 'fictional participants'],
  [/README_DEMO/, 'the old meeting app guide name'],
  [/recording-notice-2026-11/, 'a hardcoded notice version'],
  [/What Consent Ledger does not offer yet/, 'the old Consent Ledger limitations heading'],
  [/voice agent/i, 'voice agent support'],
  [/\b(stops?|ends?) (the )?recording (instantly|instantaneously|immediately)\b/i, 'an instantaneous stop'],
  [/stop[^.\n]{0,60}before (the )?Consent Ledger (is contacted|write|POST)/i, 'a stop ordered before the Consent Ledger write'],
  [/throws on bad input instead of guessing/, 'the blanket input-validation claim'],
  [/bun:sqlite|Bun's/, 'an unsupported SQLite driver'],
  [/postgres|pglite/i, 'PostgreSQL'],
  [/\bexamples\//, 'the examples directory'],
];

test('public documentation avoids withdrawn claims and wording', async () => {
  const found: string[] = [];
  for (const path of await publicMarkdown()) {
    (await read(path)).split('\n').forEach((line, index) => {
      for (const [pattern, what] of FORBIDDEN) {
        // Listing voice agents among what is not included is a limitation, not a claim of support.
        if (what === 'voice agent support' && /Not included/.test(line)) continue;
        if (pattern.test(line)) found.push(`${path}:${index + 1} (${what})`);
      }
    });
  }
  assert.deepEqual(found, []);
});

test('the README states the version and the key behaviour', async () => {
  const readme = await read('README.md');
  assert.match(readme, /\*\*Version 1\.0\.0\*\*/);
  assert.match(readme, /mkdirSync\('data'/, 'the SQLite folder is created before the file is opened');
  assert.match(readme, /participant IDs you supply/, 'checkPermission checks only the supplied IDs');
  assert.match(readme, /does not guarantee that a recording starts/);
  assert.match(readme, /HTTP 401[^|]*HTTP 403/, '401 and 403 are told apart');
  assert.match(readme, /every 5 seconds[^|]*every 30 seconds/, 'polling and reconciliation are told apart');
});

test('the API reference matches the real result types and controller behaviour', async () => {
  const api = await read('docs/api.md');
  assert.match(api, /\{ status: 'rejected'; reason: string \}/);
  assert.match(api, /\{ status: 'unknown'; reason: string \}/);
  assert.match(api, /`localhost`, `127\.0\.0\.1`, and `\[::1\]`/);
  assert.match(api, /startOnConsent/);
  assert.match(api, /participant_joined/);
  assert.match(api, /close\(\)/);
});

test('every documented npm command exists', async () => {
  const root_ = JSON.parse(await read('package.json')).scripts as Record<string, string>;
  const demo = JSON.parse(await read('demo/package.json')).scripts as Record<string, string>;
  const missing: string[] = [];
  for (const path of await publicMarkdown()) {
    const text = await read(path);
    for (const [, name] of text.matchAll(/npm --prefix demo run ([a-z][\w:-]*)/g)) if (!demo[name]) missing.push(`${path}: demo ${name}`);
    for (const [, name] of text.matchAll(/(?<!--prefix demo )npm run ([a-z][\w:-]*)/g)) if (!root_[name]) missing.push(`${path}: ${name}`);
  }
  assert.deepEqual(missing, []);
});

test('every function the API reference documents is exported', async () => {
  const exported = new Set<string>();
  for (const entry of ['src/index.ts', 'src/livekit/index.ts', 'src/drizzle/index.ts']) {
    for (const name of Object.keys(await import(new URL(entry, root).href))) exported.add(name);
  }
  const documented = [...(await read('docs/api.md')).matchAll(/^### `([A-Za-z]\w*)\(/gm)].map(([, name]) => name);
  assert.ok(documented.length > 5, 'the API reference documents functions');
  assert.deepEqual(documented.filter((name) => !exported.has(name)), []);
});
