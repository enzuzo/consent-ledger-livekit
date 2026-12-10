import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const root = new URL('..', import.meta.url);
const read = (path: string) => JSON.parse(readFileSync(new URL(path, root), 'utf8'));
const pkg = read('package.json');
const demo = read('demo/package.json');

// A reference integration that developers clone and adapt, or build into a local package; not published to npm.
test('package metadata names the reference integration and cannot be published by accident', () => {
  assert.equal(pkg.name, 'consent-ledger-livekit');
  assert.equal(demo.name, 'consent-ledger-livekit-demo');
  assert.equal(demo.version, pkg.version, 'the demo and integration share a release version');
  assert.equal(pkg.private, true, 'npm refuses to publish a private package');
  assert.equal(demo.private, true);
  assert.equal(pkg.homepage, 'https://github.com/enzuzo/consent-ledger-livekit');
  assert.deepEqual(pkg.repository, { type: 'git', url: 'git+https://github.com/enzuzo/consent-ledger-livekit.git' });
  assert.equal(pkg.publishConfig, undefined, 'there is no registry to publish to');
  assert.equal(pkg.bugs, undefined, 'the support channel is not decided');
  // The oldest Node.js release everything here runs on. better-sqlite3 13, the SQLite driver the tests,
  // the example, and docs/storage.md use, needs Node-API 10, which Node.js 22.14 added; on 22.12 and
  // 22.13 it crashes when it opens a database.
  assert.equal(pkg.engines.node, '>=22.14');
  assert.equal(demo.engines.node, '>=22.14');
  assert.equal(pkg.scripts.prepublishOnly, undefined, 'there is no registry to publish to');
  assert.match(pkg.scripts.prepack, /rmSync\('dist'/, 'a local npm pack builds dist/ from a clean folder');
  assert.equal(pkg.description, 'Enzuzo Consent Ledger integration for LiveKit with per-participant recording consent, receipt confirmation, and withdrawal handling.');
  assert.ok(readFileSync(new URL('README.md', root), 'utf8').includes(pkg.description), 'the README introduction uses the same description');
  assert.match(pkg.description, /Enzuzo Consent Ledger/);
  for (const [lockfile, manifest] of [['package-lock.json', pkg], ['demo/package-lock.json', demo]]) {
    const lock = read(lockfile);
    assert.equal(lock.name, manifest.name, `${lockfile} names the package`);
    assert.equal(lock.packages[''].name, manifest.name, `${lockfile} names the root package`);
    assert.equal(lock.version, manifest.version, `${lockfile} matches the package version`);
    assert.equal(lock.packages[''].version, manifest.version, `${lockfile} matches the root package version`);
  }
});

test('npm pack includes only the built code, its migrations, and the guides', () => {
  for (const entry of pkg.files as string[]) {
    assert.ok(entry === 'dist' || entry === 'drizzle' || entry === 'CHANGELOG.md' || /^docs\/[a-z-]+\.md$/.test(entry),
      `unexpected packaged path ${entry}`);
    if (entry !== 'dist') assert.ok(existsSync(new URL(entry, root)), `${entry} is listed but missing`);
  }
  // The Drizzle migrations sit beside dist/, where consentLedgerMigrations() finds them.
  assert.ok(existsSync(new URL('drizzle/sqlite/meta/_journal.json', root)), 'drizzle/sqlite migrations are missing');
  assert.ok(!existsSync(new URL('drizzle/postgres', root)), 'PostgreSQL migrations are not part of the release');
  for (const target of Object.values(pkg.exports as Record<string, { types: string; default: string }>)) {
    assert.match(target.types, /^\.\/dist\/.+\.d\.ts$/);
    assert.match(target.default, /^\.\/dist\/.+\.js$/);
  }
  assert.deepEqual(Object.keys(pkg.exports), ['.', './livekit', './drizzle']);
});
