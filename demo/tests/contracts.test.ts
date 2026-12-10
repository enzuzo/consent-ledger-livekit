import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanDisplayName, guestCodeFrom, guestLink } from '../shared/contracts.js';

test('guest names: real names in any script are accepted and stored in one form; markup and stacked marks are refused', () => {
  assert.equal(cleanDisplayName('  Zoë   Ng '), 'Zoë Ng');
  assert.equal(cleanDisplayName('O’Brien'), "O'Brien", 'the apostrophe phones type');
  assert.equal(cleanDisplayName('José'), 'José', 'an accent typed as a separate mark');
  for (const name of ['राम', 'ศักดิ์', 'می‌خواهم', '李小龍', 'Ана-Мария', "D'Angelo_2", 'a'.repeat(40)]) {
    assert.equal(cleanDisplayName(name), name, name);
  }
  for (const name of ['', '   ', '<b>', 'a'.repeat(41), '́abc', 'Zax́̂̃̄̅', '-dash', 'smile 🙂', 'nul\u0000']) {
    assert.equal(cleanDisplayName(name), undefined, JSON.stringify(name));
  }
});

test('a guest link carries its code only after #guest=, and nothing else is read as one', () => {
  const code = 'AV2S-PNHP-3TPX-HM7A-VCMY-KKTB-AY66-9Q1F';
  const link = guestLink('http://localhost:5173', code);
  assert.equal(link, `http://localhost:5173/#guest=${code}`);
  assert.equal(guestCodeFrom(new URL(link).hash), code);
  for (const hash of ['', '#', '#guest=', '#code=ABCD', `#guest=${code}.`, `#guest=${code}&x=1`, `#other#guest=${code}`]) {
    assert.equal(guestCodeFrom(hash), undefined, hash);
  }
});
