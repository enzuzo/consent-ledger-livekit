import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';

const root = new URL('..', import.meta.url);
const SKIP = new Set(['node_modules', 'dist', '.git', '.local']);

// Every Markdown file in the repository, so folder READMEs and docs/reports/ are checked too.
async function markdownFiles(dir = ''): Promise<string[]> {
  const entries = await readdir(new URL(dir || '.', root), { withFileTypes: true });
  const found: string[] = [];
  for (const entry of entries) {
    if (SKIP.has(entry.name)) continue;
    const path = `${dir}${entry.name}`;
    if (entry.isDirectory()) found.push(...(await markdownFiles(`${path}/`)));
    else if (entry.name.endsWith('.md')) found.push(path);
  }
  return found;
}

// Organization rule: documentation never uses em dashes.
test('documentation contains no em dashes', async () => {
  const paths = await markdownFiles();
  for (const required of ['README.md', 'demo/README.md', 'docs/architecture.md']) {
    assert.ok(paths.includes(required), `${required} was not scanned`);
  }
  for (const path of paths) {
    const lines = (await readFile(new URL(path, root), 'utf8')).split('\n');
    const found = lines.flatMap((line, index) => (line.includes('—') ? [`${path}:${index + 1}`] : []));
    assert.deepEqual(found, [], `em dashes in ${path}`);
  }
});

// internal/ holds team-only material that is never copied to the public repository.
async function publicMarkdown(): Promise<string[]> {
  return (await markdownFiles()).filter((path) => !path.startsWith('internal/'));
}

// Launch wording: product claims never use these words, even when negated.
const CLAIM_WORDS = /\b(proofs?|verified|immutable|immutability|permanent|permanently|compliant|blockchain)\b/i;

test('public documentation avoids launch claim words', async () => {
  const found: string[] = [];
  for (const path of await publicMarkdown()) {
    const lines = (await readFile(new URL(path, root), 'utf8')).split('\n');
    lines.forEach((line, index) => {
      const match = CLAIM_WORDS.exec(line);
      if (match) found.push(`${path}:${index + 1} "${match[0]}"`);
    });
  }
  assert.deepEqual(found, []);
});

test('public documentation links only to files that exist in the public repository', async () => {
  const broken: string[] = [];
  for (const path of await publicMarkdown()) {
    const text = await readFile(new URL(path, root), 'utf8');
    const base = new URL(path, root);
    for (const [, target] of text.matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) {
      if (/^[a-z]+:/i.test(target)) continue;
      const resolved = new URL(target, base);
      const relative = resolved.pathname.slice(new URL('.', root).pathname.length);
      if (relative.startsWith('internal/')) broken.push(`${path} links to internal material: ${target}`);
      else {
        try {
          await readFile(resolved).catch(async () => readdir(resolved));
        } catch {
          broken.push(`${path} links to a missing file: ${target}`);
        }
      }
    }
  }
  assert.deepEqual(broken, []);
});

// GitHub's heading anchors: lowercase, punctuation removed, each space a hyphen, and "-1", "-2", ...
// for repeated headings. Headings inside fenced code blocks do not count.
function anchors(markdown: string): Set<string> {
  const found = new Set<string>();
  const seen = new Map<string, number>();
  let fenced = false;
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    for (const [, id] of line.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) found.add(id);
    const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (!heading) continue;
    const base = heading[1]
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/<[^>]+>/g, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .replace(/ /g, '-');
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    found.add(count === 0 ? base : `${base}-${count}`);
  }
  return found;
}

test('public documentation links only to headings that exist', async () => {
  const broken: string[] = [];
  const cache = new Map<string, Set<string> | undefined>();
  for (const path of await publicMarkdown()) {
    const source = new URL(path, root);
    const text = await readFile(source, 'utf8');
    for (const [, target, fragment] of text.matchAll(/\]\(([^)\s#]*)#([^)\s]+)\)/g)) {
      if (/^[a-z]+:/i.test(target) || (target && !target.endsWith('.md'))) continue;
      const file = target ? new URL(target, source) : source;
      if (!cache.has(file.href)) {
        // A missing file is reported by the test above.
        cache.set(file.href, await readFile(file, 'utf8').then(anchors, () => undefined));
      }
      const ids = cache.get(file.href);
      if (ids && !ids.has(fragment)) broken.push(`${path}: ${target}#${fragment}`);
    }
  }
  assert.deepEqual(broken, []);
});

// Every text file the public repository would contain; internal/ is never exported.
const TEXT = /\.(md|ts|tsx|mts|mjs|js|css|html)$|(^|\/)package\.json$/;
async function publicTextFiles(dir = ''): Promise<string[]> {
  const entries = await readdir(new URL(dir || '.', root), { withFileTypes: true });
  const found: string[] = [];
  for (const entry of entries) {
    // internal/, examples/, and the examples' test are development material, not part of the public export.
    if (SKIP.has(entry.name) || (dir === '' && (entry.name === 'internal' || entry.name === 'examples'))) continue;
    if (dir === 'tests/' && entry.name === 'examples.test.ts') continue;
    const path = `${dir}${entry.name}`;
    if (entry.isDirectory()) found.push(...(await publicTextFiles(`${path}/`)));
    else if (TEXT.test(path)) found.push(path);
  }
  return found;
}

// Launch wording: this project is a reference integration, not an SDK. Other vendors' SDKs
// (LiveKit's, AWS's, a storage provider's) may be named. The record field `sdk` is lowercase.
test('the integration is never called an SDK', async () => {
  const paths = await publicTextFiles();
  for (const required of ['README.md', 'src/index.ts', 'demo/package.json', 'demo/server/sessions.ts']) {
    assert.ok(paths.includes(required), `${required} was not scanned`);
  }
  const found: string[] = [];
  // This file names the rule itself.
  for (const path of paths.filter((path) => path !== 'tests/docs.test.ts')) {
    const lines = (await readFile(new URL(path, root), 'utf8')).split('\n');
    lines.forEach((line, index) => {
      for (const match of line.matchAll(/\bSDKs?\b/g)) {
        const before = line.slice(Math.max(0, (match.index ?? 0) - 40), match.index);
        if (!/LiveKit|AWS|provider/i.test(before)) found.push(`${path}:${index + 1}`);
      }
    });
  }
  assert.deepEqual(found, []);
});

// The public repository has one address, and every mention of it uses that address exactly.
const REPOSITORY = 'https://github.com/enzuzo/consent-ledger-livekit';

test('public code and documentation name the repository only as https://github.com/enzuzo/consent-ledger-livekit', async () => {
  const paths = await publicTextFiles();
  for (const required of ['README.md', 'CHANGELOG.md', 'docs/api.md', 'demo/README.md']) {
    assert.ok(paths.includes(required), `${required} was not scanned`);
  }
  const found: string[] = [];
  // package.json holds the address in npm's normalized form, checked below and in package.test.ts.
  const exempt = new Set(['package.json', 'tests/package.test.ts', 'tests/docs.test.ts']);
  for (const path of paths.filter((path) => !exempt.has(path))) {
    const lines = (await readFile(new URL(path, root), 'utf8')).split('\n');
    lines.forEach((line, index) => {
      // Another owner, another host, a git@ address, or a .git suffix all differ from the address.
      for (const match of line.matchAll(/(?:git\+)?(?:https?:\/\/|git@)[\w.-]+[/:][\w.-]+\/consent-ledger-livekit[\w.-]*/gi)) {
        if (match[0] !== REPOSITORY) found.push(`${path}:${index + 1} ${match[0]}`);
      }
    });
  }
  assert.deepEqual(found, []);
  const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  assert.equal(pkg.homepage, REPOSITORY);
  assert.deepEqual(pkg.repository, { type: 'git', url: `git+${REPOSITORY}.git` });
  const readme = await readFile(new URL('README.md', root), 'utf8');
  assert.ok(readme.includes(`git clone ${REPOSITORY}\n`), 'the README clones the repository from its public address');
});

test('LiveKit is the platform in public code and documentation, never the Consent Ledger surface kind', async () => {
  // Tests are left out: they send the old kind on purpose to show that it is refused.
  const paths = (await publicTextFiles()).filter((path) => !/^(demo\/)?tests\//.test(path));
  for (const required of ['README.md', 'docs/ledger.md', 'docs/api.md', 'src/ledger/mapping.ts']) {
    assert.ok(paths.includes(required), `${required} was not scanned`);
  }
  const found: string[] = [];
  for (const path of paths) {
    const lines = (await readFile(new URL(path, root), 'utf8')).split('\n');
    lines.forEach((line, index) => {
      // kind: 'livekit', "kind": "livekit", surfaceKind: 'livekit', and prose such as surface kind `livekit`.
      if (/kind['"]?\s*:\s*['"`]livekit['"`]|surface\.?\s?kinds?[^'"`\n]{0,12}['"`]livekit['"`]/i.test(line)) {
        found.push(`${path}:${index + 1}`);
      }
    });
  }
  assert.deepEqual(found, []);
});

test('public code and documentation never place the integration\'s fields where Consent Ledger drops them', async () => {
  // Consent Ledger keeps only platform and custom in surface metadata, and only the surface kinds it lists.
  // Tests are left out: they use the old layout and kinds on purpose to show that they are refused or fail.
  const paths = (await publicTextFiles()).filter((path) => !/^(demo\/)?tests\//.test(path));
  for (const required of ['README.md', 'docs/ledger.md', 'docs/api.md', 'docs/storage.md', 'src/ledger/mapping.ts']) {
    assert.ok(paths.includes(required), `${required} was not scanned`);
  }
  const found: string[] = [];
  for (const path of paths) {
    const lines = (await readFile(new URL(path, root), 'utf8')).split('\n');
    lines.forEach((line, index) => {
      // surface.metadata.choice, surface.metadata.sdk, and so on (but surface.metadata.custom.choice is fine),
      // and a surface kind list that names `other`, which the client does not write.
      if (/surface\.metadata\.(sdk|submissionId|purposeId|revision|choice|sessionId)\b|voice['"`]?,\s*(and\s+|or\s+)?['"`]?meeting['"`]?,\s*(and\s+|or\s+)?['"`]?other\b/.test(line)) {
        found.push(`${path}:${index + 1}`);
      }
    });
  }
  assert.deepEqual(found, []);
});
