// A00: an address is stored only against the version whose values its writer saw. Every value is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixture } from '../api/conformance-contract.mjs';

const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
const IBAN = 'CH9300762011623852957';
const IBAN2 = 'CH5604835012345678009';
const A1 = { street: 'Musterweg', buildingNo: '4', zip: '8000', town: 'Zürich', country: 'CH' };
const A2 = { ...A1, street: 'Seeweg', buildingNo: '9' };
const A3 = { ...A1, street: 'Bergweg' };
const CREATE = { name: 'Muster AG', legalForm: 'ag', baseCurrency: 'CHF', fiscalYearStart: '01-01', idempotencyKey: 'w1' };

function book() {
  const fx = fixture();
  const at = (workspaceId, actor = 'studio') => (verb, input = {}) => getAction(verb).run({ ...fx.deps, actor }, { workspaceId, ...input });
  const S = at(fx.workspaceId);
  const enter = (address, more = {}) => S('set_creditor_profile', { address, ...more });
  const profile = () => ok(S('get_company_profile', { changes: 100 })).profile;
  return { fx, at, S, enter, profile, A: (input) => handleRest('set_creditor_profile', { workspaceId: fx.workspaceId, ...input }, { ...fx.deps, actor: 'agent' }).body };
}

test('an address typed against an older one is refused with the one that stands there; nothing of the call is stored', () => {
  const { S, enter, profile } = book();
  const first = ok(enter(A1, { iban: IBAN, seen: profile().addressVersion })).addressVersion;
  assert.equal(profile().addressVersion, first);
  const second = ok(enter(A2, { seen: first })).addressVersion;
  assert.notEqual(second, first);
  const stood = profile();
  const refused = enter(A3, { seen: first, iban: IBAN2, creditorName: 'Muster Verkauf' });
  const { changes } = ok(S('get_company_profile', { changes: 1 }));
  assert.deepEqual([refused.error, refused.current], ['address_changed_since', { address: A2, version: second, at: changes[0].at, by: 'studio' }]);
  assert.deepEqual(profile(), stood, 'neither the address nor the IBAN nor the name');
  assert.equal(ok(enter(A3, { seen: refused.current.version })).ok, true);
  assert.deepEqual(profile().creditorAddress, A3);
});

test('A to B to A is a new version, and so is a write that left no history; the same address again is none', () => {
  const { fx, enter, profile } = book();
  const one = ok(enter(A1)).addressVersion;
  ok(enter(A2));
  const back = ok(enter(A1)).addressVersion;
  assert.notEqual(back, one);
  assert.equal(enter(A3, { seen: one }).error, 'address_changed_since');
  const count = profile().changeCount;
  const again = ok(enter(A1, { seen: back }));
  assert.deepEqual([again.unchanged, again.addressVersion, profile().changeCount], [true, back, count]);
  // A tool that writes the column directly: the version moves, and nobody is named for what stands there.
  fx.deps.store.db.prepare('UPDATE workspace SET creditor_address = ? WHERE id = ?').run(JSON.stringify(A2), fx.workspaceId);
  assert.notEqual(profile().addressVersion, back);
  const { current } = enter(A3, { seen: back });
  assert.deepEqual([current.address, current.at, current.by], [A2, null, null]);
});

test('the address that stands there already counts as stored, whatever version was seen, and the rest of the call is written', () => {
  const { enter, profile } = book();
  const old = profile().addressVersion;
  const now = ok(enter(A1, { iban: IBAN })).addressVersion;
  const r = ok(enter(A1, { seen: old, iban: IBAN2, creditorName: 'Muster Verkauf' }));
  assert.deepEqual([r.unchanged, r.addressVersion], [true, now]);
  assert.deepEqual([profile().creditorIban, profile().creditorName], [IBAN2, 'Muster Verkauf']);
  assert.equal(ok(enter(A2, { seen: now })).unchanged, undefined);
});

test('a value of the call that is refused is refused before the version, and stores nothing', () => {
  const { enter, profile } = book();
  const old = profile().addressVersion;
  ok(enter(A1, { iban: IBAN }));
  const stood = profile();
  assert.equal(enter({ ...A2, zip: '' }, { seen: old }).error, 'needs_structured_address');
  assert.equal(enter({ ...A2, country: 'Schweiz' }, { seen: old }).error, 'invalid_country');
  assert.equal(enter({ ...A2, street: 'a\nb' }, { seen: old }).error, 'illegal_character');
  assert.equal(enter(A2, { seen: stood.addressVersion, iban: 'CH00' }).error, 'invalid_iban');
  assert.equal(enter(A2, { seen: stood.addressVersion, creditorName: ' ' }).error, 'invalid_name');
  assert.deepEqual(profile(), stood);
});

test('seen needs an address and is a text; without it the verb asks nothing', () => {
  const { S, enter, profile } = book();
  const { addressVersion } = profile();
  assert.deepEqual([S('set_creditor_profile', { iban: IBAN, seen: addressVersion }).error, S('set_creditor_profile', { iban: IBAN, seen: addressVersion }).field], ['invalid_input', 'seen']);
  assert.equal(enter({ street: '', zip: ' ' }, { seen: addressVersion }).error, 'invalid_input');
  assert.equal(enter(A1, { seen: 7 }).ok, false);
  assert.equal(enter(A1, { seen: '' }).error, 'address_changed_since');
  ok(enter(A1));
  ok(enter(A2));
  assert.deepEqual(profile().creditorAddress, A2);
});

test('an address says nothing about the IBAN and the name: an old account that is no longer accepted does not stand in its way', () => {
  const { fx, enter, profile } = book();
  fx.deps.store.db.prepare("UPDATE workspace SET creditor_iban = 'DE89370400440532013000', creditor_name = 'Alt AG' WHERE id = ?").run(fx.workspaceId);
  ok(enter(A1));
  assert.deepEqual([profile().creditorIban, profile().creditorName], ['DE89370400440532013000', 'Alt AG']);
});

test('a change of the country alone is a change, and a part of blanks is none', () => {
  const { S, enter, profile, A } = book();
  const one = ok(enter(A1)).addressVersion;
  const two = ok(enter({ ...A1, country: 'LI' }, { seen: one })).addressVersion;
  assert.notEqual(two, one);
  assert.equal(profile().creditorAddress.country, 'LI');
  for (const part of Object.keys(A1).filter((p) => p !== 'buildingNo')) for (const by of [enter, (address) => A({ address })]) assert.equal(by({ ...A1, [part]: ' ' }).error, 'needs_structured_address', part);
  assert.equal(ok(S('get_company_profile')).profile.addressVersion, two);
  // An address needs no house number: one of blanks is stored as none.
  ok(enter({ ...A1, buildingNo: ' ' }, { seen: two }));
  assert.equal('buildingNo' in profile().creditorAddress, false);
});

test('who and when belong to the newest change, not to whoever entered the other parts', () => {
  const { fx, at, enter } = book();
  const one = ok(enter(A1)).addressVersion;
  const two = ok(at(fx.workspaceId, 'zweite')('set_creditor_profile', { address: { ...A1, buildingNo: '5' }, seen: one })).addressVersion;
  const { current } = enter(A2, { seen: one });
  assert.deepEqual([current.by, current.version], ['zweite', two]);
});

test('the version of another company is none of this one, also where both hold the same address', () => {
  const { fx, at, enter } = book();
  const other = at(ok(getAction('create_workspace').run({ ...fx.deps, actor: 'studio' }, { ...CREATE, name: 'Nachbar AG', idempotencyKey: 'w2' })).workspaceId);
  const { db } = fx.deps.store;
  db.prepare('UPDATE workspace SET creditor_address = ?').run(JSON.stringify(A1));
  const theirs = ok(other('get_company_profile')).profile.addressVersion;
  assert.equal(enter(A2, { seen: theirs }).error, 'address_changed_since');
  ok(enter(A2));
  assert.equal(ok(other('get_company_profile')).profile.addressVersion, theirs, 'a neighbour writing moves nothing here');
});

test('the setup step names the version of the values it draws, the country with them', () => {
  const { S, enter, profile } = book();
  ok(enter({ ...A1, country: 'LI' }));
  const steps = ok(S('setup_status', { show: 'all' })).steps;
  const f2 = steps.find((s) => s.id === 'F2');
  assert.deepEqual([f2.addressVersion, f2.values], [profile().addressVersion, { ...A1, country: 'LI' }]);
  assert.deepEqual(steps.filter((s) => 'addressVersion' in s).map((s) => s.id), ['F2']);
});

test('an agent: an old version is refused when it proposes; one that ages while the proposal waits is stale at the approval', () => {
  const { fx, S, A, enter, profile } = book();
  const approve = (actionId) => S('approve_drafted_action', { actionId });
  const old = ok(enter(A1, { iban: IBAN })).addressVersion;
  const now = ok(enter(A2)).addressVersion;
  assert.equal(A({ address: A3, iban: IBAN2, seen: old }).error, 'address_changed_since');
  assert.equal(fx.deps.store.db.prepare("SELECT COUNT(*) AS n FROM agent_action WHERE action_tool = 'set_creditor_profile' AND status = 'drafted'").get().n, 0, 'nothing waits for a person');
  const waits = A({ address: A3, iban: IBAN2, seen: now });
  ok(enter(A1));
  assert.equal(approve(waits.actionId).error, 'vorschlag_stale');
  assert.deepEqual([profile().creditorAddress, profile().creditorIban], [A1, IBAN]);
  const fresh = A({ address: A3, iban: IBAN2, seen: profile().addressVersion, idempotencyKey: 'fresh' });
  ok(approve(fresh.actionId));
  assert.deepEqual([profile().creditorAddress, profile().creditorIban], [A3, IBAN2]);
  // An address alone is the agent's to enter, against the version it saw.
  assert.equal(A({ address: A2, seen: old, idempotencyKey: 'x' }).error, 'address_changed_since');
});

test('two processes on one book: one address is written, the other is told, and an IBAN entered beside it survives', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-address-'));
  const location = join(dir, 'book.db');
  const now = '2026-07-16T09:00:00.000Z';
  const clock = { now: () => now };
  const store = new SqliteStore({ location, clock });
  const run = (verb, input) => ok(getAction(verb).run({ store, clock, ids: systemIdGen, actor: 'studio' }, input));
  const { workspaceId } = run('create_workspace', CREATE);
  run('set_creditor_profile', { workspaceId, address: A1, iban: IBAN });
  const read = () => run('get_company_profile', { workspaceId }).profile;
  const seen = read().addressVersion;
  // Each stops at its first write lock: what it read before is stale by then.
  const child = fileURLToPath(new URL('../sales/delivery-race.child.mjs', import.meta.url));
  const start = (input) => {
    const p = spawn(process.execPath, [child, JSON.stringify({ location, workspaceId, now, verb: 'set_creditor_profile', input })], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    const ready = new Promise((r) => p.stdout.on('data', (x) => ((out += x), out.includes('ready\n') && r())));
    const done = new Promise((r) => p.on('close', () => r(JSON.parse(out.split('\n')[1]))));
    return { ready, go: () => (p.stdin.end('g'), done) };
  };
  try {
    const writers = [start({ address: A2, seen }), start({ address: A3, seen }), start({ iban: IBAN2 })];
    await Promise.all(writers.map((w) => w.ready));
    const answers = await Promise.all(writers.map((w) => w.go()));
    ok(answers[2]);
    assert.equal(answers.slice(0, 2).filter((r) => r.ok).length, 1, JSON.stringify(answers));
    const [won, lost] = answers[0].ok ? [A2, answers[1]] : [A3, answers[0]];
    assert.equal(lost.error, 'address_changed_since');
    assert.deepEqual([lost.current.address, read().creditorAddress, read().creditorIban], [won, won, IBAN2]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
