/** Two accounts never look like the same number, and none has an empty number or name (A01). All invented. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function book(deps, name) {
  const { workspaceId } = mintWorkspace(deps, name, `ws-${name}`);
  const call = (verb, input) => getAction(verb).run(deps, { workspaceId, ...input });
  const numbers = () => deps.store.db.prepare('SELECT number FROM account WHERE workspace_id = ? ORDER BY number').all(workspaceId).map((r) => r.number);
  return { deps, workspaceId, call, numbers };
}

test('every way to write 1020 a second time is refused, and nothing is written', () => {
  const b = book(freshDeps(), 'Zwilling AG');
  const before = b.numbers();
  for (const number of [' 1020', '1020 ', '\t1020\n', '1020', '1020\u00a0', '\u200b1020', '\uff11\uff10\uff12\uff10']) {
    assert.equal(b.call('create_account', { number, name: 'Bank zwei', type: 'asset' }).error, 'duplicate_number', JSON.stringify(number));
  }
  for (const [number, reason] of [['10 20', 'space_inside'], ['10\u00a020', 'space_inside'], ['10\u200b20', 'space_inside'], ['1020.', 'sign_at_the_end'], ['-1020', 'sign_at_the_end'], ['   ', 'empty'], ['\u200b', 'empty']]) {
    const r = b.call('create_account', { number, name: 'Bank zwei', type: 'asset' });
    assert.deepEqual([r.ok, r.error, r.field, r.reason], [false, 'invalid_input', 'number', reason], JSON.stringify(number));
  }
  assert.deepEqual(b.numbers(), before);
});

test('a number is stored without its ends cut off by hand, and numbers with a sign or a letter inside stay possible', () => {
  const b = book(freshDeps(), 'Eigene AG');
  for (const [typed, stored] of [[' 1025 ', '1025'], ['1020.1', '1020.1'], ['1020-EUR', '1020-EUR'], ['A100', 'A100']]) {
    const r = b.call('create_account', { number: typed, name: '  Kontokorrent²  ', type: 'asset' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(b.deps.store.db.prepare('SELECT number, name FROM account WHERE id = ?').get(r.accountId), { number: stored, name: 'Kontokorrent²' });
  }
  assert.equal(b.call('create_account', { number: 'a100', name: 'Bank', type: 'asset' }).looksLike, 'A100');
});

test('a raised digit is refused and never read as a digit, and every dash is one dash', () => {
  const b = book(freshDeps(), 'Hochzahl AG');
  for (const number of ['1020²', '1020¹', '²1020', '\u0661\u0662\u0663\u0664']) {
    assert.deepEqual([b.call('create_account', { number, name: 'Bank', type: 'asset' })].map((r) => [r.error, r.reason])[0], ['invalid_input', 'other_digits'], number);
  }
  assert.equal(b.call('create_account', { number: '1020\u2013EUR', name: 'Bank Euro', type: 'asset' }).ok, true);
  assert.ok(b.numbers().includes('1020-EUR'));
  for (const dash of ['-', '\u2011', '\u2013', '\u2014', '\u2212', '\uff0d']) {
    assert.equal(b.call('create_account', { number: `1020${dash}EUR`, name: 'Bank Euro', type: 'asset' }).error, 'duplicate_number', dash);
  }
});

test('the Kasse creates no account beside one that looks like it, and its own suggestion steps over it', () => {
  const b = book(freshDeps(), 'Kasse AG');
  const old = b.deps.store.db.prepare("INSERT INTO account (id, workspace_id, number, name, type) VALUES (?, ?, ?, 'Alt', 'asset')");
  old.run('o1', b.workspaceId, '10 35');
  old.run('o2', b.workspaceId, '1001 ');
  assert.equal(b.call('settings_set', { key: 'cash.registers', value: 'several', idempotencyKey: 's' }).ok, true);
  const before = b.numbers().length;
  const twin = b.call('create_cash_register', { name: 'Kasse 2', accountNumber: '1035', idempotencyKey: 'r1' });
  assert.deepEqual([twin.error, twin.looksLike], ['duplicate_number', '10 35']);
  assert.equal(b.numbers().length, before);
  assert.equal(b.call('create_cash_register', { name: 'Kasse 3', idempotencyKey: 'r2' }).ok, true);
  assert.ok(b.numbers().includes('1002') && !b.numbers().includes('1001'));
});

test('an older account stored with a space is found by the number it looks like, in its own company alone', () => {
  const deps = freshDeps();
  const b = book(deps, 'Alt AG');
  const other = book(deps, 'Nachbar AG');
  deps.store.db.prepare("INSERT INTO account (id, workspace_id, number, name, type) VALUES ('old', ?, '10 27', 'Alte Bank', 'asset')").run(b.workspaceId);
  const r = b.call('create_account', { number: '1027', name: 'Bank', type: 'asset' });
  assert.deepEqual([r.error, r.looksLike], ['duplicate_number', '10 27']);
  assert.equal(other.call('create_account', { number: '1027', name: 'Bank', type: 'asset' }).ok, true);
  deps.store.db.prepare("INSERT INTO account (id, workspace_id, number, name, type) VALUES ('old2', ?, '1028.', 'Alte Bank', 'asset')").run(b.workspaceId);
  assert.equal(b.call('create_account', { number: '1028', name: 'Bank', type: 'asset' }).looksLike, '1028.');
  // The exact number of the neighbour is no hit either.
  assert.equal(other.call('create_account', { number: '1029', name: 'Bank', type: 'asset' }).ok, true);
  assert.equal(b.call('create_account', { number: '1029', name: 'Bank', type: 'asset' }).ok, true);
});

test('a name is never empty, and a retry with the same key still answers with the first account', () => {
  const b = book(freshDeps(), 'Name AG');
  assert.deepEqual(['   ', '\u200b'].map((name) => b.call('create_account', { number: '1026', name, type: 'asset' }).field), ['name', 'name']);
  const input = { number: ' 1026 ', name: 'Bank', type: 'asset', idempotencyKey: 'k1' };
  const first = b.call('create_account', input);
  assert.equal(b.call('create_account', input).accountId, first.accountId);
  const blank = b.call('update_account', { accountId: first.accountId, name: '  ' });
  assert.deepEqual([blank.error, blank.field], ['invalid_input', 'name']);
  assert.equal(b.call('update_account', { accountId: first.accountId, name: ' Hausbank ' }).ok, true);
  assert.equal(deps(b).get(first.accountId).name, 'Hausbank');
});

const deps = (b) => b.deps.store.db.prepare('SELECT name FROM account WHERE id = ?');
