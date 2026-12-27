// A00 (owner pick of 23.12.2026, profile C «Pro Kanal»): the company profile remembers each field's change, takes a value
// out again, reads a UID the way people type it, and says per company what is missing. Every value is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { makeContext } from '../../dist/core/context.js';
import { profileChanges, withProfileHistory } from '../../dist/core/setup/profileHistory.js';
import { uidCheckDigitValid } from '../../dist/core/setup/uid.js';
import { fixture } from '../api/conformance-contract.mjs';

const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
const IBAN = 'CH9300762011623852957';
const UIDS = ['CHE-123.456.788', 'CHE-101.654.423', 'CHE-105.805.187'];
const ADDRESS = { street: 'Musterweg', buildingNo: '4', zip: '8000', town: 'Zürich', country: 'CH' };

/** Every last digit after a leading zero: one of them fits the sum. */
const LEADING_ZERO = Array.from({ length: 10 }, (_, d) => `CHE01234567${d}`);

function book() {
  const fx = fixture();
  const as = (actor) => (verb, input = {}) => getAction(verb).run({ ...fx.deps, actor }, { workspaceId: fx.workspaceId, ...input });
  const S = as('studio');
  const profile = () => ok(S('get_company_profile', { changes: 50 }));
  return { fx, S, A: (verb, input) => handleRest(verb, { workspaceId: fx.workspaceId, ...input }, { ...fx.deps, actor: 'agent' }).body, profile, trail: () => profile().changes.map((c) => [c.field, c.before, c.after]) };
}

test('each changed field leaves one row, newest first; the same value and a refusal leave none', () => {
  const { S, profile, trail } = book();
  const start = profile().profile.changeCount;
  ok(S('update_company_profile', { name: 'Muster Handel AG', defaultPaymentTermsDays: 20 }));
  const first = trail();
  assert.equal(profile().profile.changeCount, first.length);
  assert.ok(first.length > start);
  ok(S('update_company_profile', { name: 'Muster Handel AG', defaultPaymentTermsDays: 20 }));
  assert.equal(S('update_company_profile', { name: 'Andere AG', uid: 'CHE-1' }).error, 'invalid_uid');
  assert.deepEqual(trail(), first, 'nothing changed, nothing recorded');
  ok(S('set_creditor_profile', { address: ADDRESS, iban: IBAN }));
  ok(S('set_creditor_profile', { address: { ...ADDRESS, buildingNo: '5' } }));
  assert.deepEqual(trail()[0], ['buildingNo', '4', '5']);
  assert.ok(trail().some(([f, b, a]) => f === 'iban' && b === null && a === IBAN));
  assert.equal(profile().changes[0].actor, 'studio');
  ok(S('set_ebill_config', { billerPid: '41100000000012345' }));
  assert.deepEqual(trail()[0], ['billerPid', null, '41100000000012345']);
});

test('taking a value out is an act of its own; a blank, null or absent IBAN never removes the account', () => {
  const { S, profile, trail } = book();
  ok(S('set_creditor_profile', { address: ADDRESS, iban: IBAN }));
  ok(S('update_company_profile', { uid: 'CHE-123.456.788', mwstNo: 'CHE-123.456.788 MWST' }));
  ok(S('set_creditor_profile', { creditorName: 'Muster Verkauf' }));
  assert.equal(profile().profile.creditorIban, IBAN);
  ok(S('set_creditor_profile', { iban: null }));
  assert.equal(S('set_creditor_profile', { iban: '' }).error, 'invalid_iban');
  assert.equal(S('set_creditor_profile', { iban: IBAN, removeIban: true }).error, 'invalid_iban');
  assert.equal(profile().profile.creditorIban, IBAN);
  ok(S('set_creditor_profile', { removeIban: true }));
  assert.equal(profile().profile.creditorIban, null);
  assert.equal(profile().profile.creditorAddress.street, 'Musterweg');
  ok(S('update_company_profile', { uid: null, mwstNo: null }));
  assert.equal(profile().profile.uid, null);
  assert.equal(profile().profile.mwstNo, null);
  ok(S('set_ebill_config', { billerPid: '41100000000012345' }));
  assert.equal(ok(S('set_ebill_config', { remove: true })).config, null);
  assert.deepEqual(trail()[0], ['billerPid', '41100000000012345', null]);
  assert.equal(S('set_ebill_config', {}).error, 'invalid_biller_pid');
  // Removing the account is a change of the account: an agent only proposes it.
  const { A } = book();
  assert.equal(A('set_creditor_profile', { removeIban: true }).drafted, true);
  assert.equal(A('update_company_profile', { mwstNo: null }).drafted, true);
});

test('company.uid_check: a swapped digit is refused, or only the form counts; one form is stored', () => {
  const { S, profile } = book();
  for (const typed of ['CHE-123.456.788', 'che123456788', ' CHE 123 456 788 ', 'CHE\u2011123.456\u2013788', 'CHE-123.456.788 MWST', 'CHE-123.456.788 HR/MWST', 'CHE-123.456.788 VAT', 'CHE-123.456.788 TVA', 'CHE-123.456.788 IVA']) {
    ok(S('update_company_profile', { uid: null }));
    ok(S('update_company_profile', { uid: typed }));
    assert.equal(profile().profile.uid, 'CHE-123.456.788', typed);
  }
  const wrong = S('update_company_profile', { uid: 'CHE-123.456.878' });
  assert.deepEqual([wrong.error, wrong.reason, wrong.setting], ['invalid_uid', 'check_digit', 'company.uid_check']);
  ok(S('settings_set', { key: 'company.uid_check', value: 'shape', idempotencyKey: 'u1' }));
  ok(S('update_company_profile', { uid: 'CHE-123.456.878' }));
  assert.equal(S('update_company_profile', { uid: 'CHE-12.456.878' }).error, 'invalid_uid');
  for (const real of ['CHE101654423', 'CHE105805187']) assert.equal(uidCheckDigitValid(real), true, 'the two of the public register');
  assert.equal(LEADING_ZERO.some((n) => uidCheckDigitValid(n)), false, 'no UID starts with 0');
});

test('company.invoice_name_follows: the name on invoices moves with the company name while they are the same', () => {
  const { S, profile } = book();
  const names = () => [profile().profile.name, profile().profile.creditorName];
  ok(S('update_company_profile', { name: 'Muster AG' }));
  ok(S('set_creditor_profile', { creditorName: 'Muster AG', address: ADDRESS }));
  ok(S('update_company_profile', { name: 'Muster Holding AG' }));
  assert.deepEqual(names(), ['Muster Holding AG', 'Muster Holding AG']);
  ok(S('set_creditor_profile', { creditorName: 'Muster Verkauf' }));
  ok(S('update_company_profile', { name: 'Muster Gruppe AG' }));
  assert.deepEqual(names(), ['Muster Gruppe AG', 'Muster Verkauf'], 'a name of its own stays');
  ok(S('set_creditor_profile', { creditorName: 'Muster Gruppe AG' }));
  ok(S('settings_set', { key: 'company.invoice_name_follows', value: false, idempotencyKey: 'n1' }));
  ok(S('update_company_profile', { name: 'Muster Eins AG' }));
  assert.deepEqual(names(), ['Muster Eins AG', 'Muster Gruppe AG']);
});

test('a company name the QR-bill cannot carry is refused while the invoices follow it, and nothing is written', () => {
  const { S, profile } = book();
  ok(S('update_company_profile', { name: 'Muster AG' }));
  ok(S('set_creditor_profile', { creditorName: 'Muster AG', address: ADDRESS }));
  const { changeCount } = profile().profile;
  const long = `Muster ${'x'.repeat(70)}`;
  const tooLong = S('update_company_profile', { name: long, defaultPaymentTermsDays: 10 });
  assert.deepEqual([tooLong.error, tooLong.field, tooLong.max], ['field_too_long', 'creditorName', 70]);
  assert.equal(S('update_company_profile', { name: 'Muster 株式会社' }).error, 'illegal_character');
  const now = profile().profile;
  assert.deepEqual([now.name, now.creditorName, now.defaultPaymentTermsDays, now.changeCount], ['Muster AG', 'Muster AG', 30, changeCount]);
  // The way out: the invoices get a name of their own first.
  ok(S('set_creditor_profile', { creditorName: 'Muster' }));
  ok(S('update_company_profile', { name: long }));
  assert.deepEqual([profile().profile.name, profile().profile.creditorName], [long, 'Muster']);
});

test('an approved proposal names who proposed it; the history is append-only and stays in its company', () => {
  const { fx, S, A, profile } = book();
  const { actionId } = A('set_creditor_profile', { iban: IBAN, address: ADDRESS });
  ok(getAction('approve_drafted_action').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, actionId }));
  const row = profile().changes.find((c) => c.field === 'iban');
  assert.deepEqual([row.after, row.proposedBy], [IBAN, 'agent']);
  const { db } = fx.deps.store;
  assert.throws(() => db.prepare('UPDATE company_profile_change SET after_description = 1').run(), /append-only/);
  assert.throws(() => db.prepare('DELETE FROM company_profile_change').run(), /append-only/);
  const other = ok(getAction('create_workspace').run({ ...fx.deps, actor: 'studio' }, { name: 'Nachbar AG', legalForm: 'ag', baseCurrency: 'CHF', fiscalYearStart: '01-01', idempotencyKey: 'w2' })).workspaceId;
  const theirs = ok(getAction('get_company_profile').run({ ...fx.deps, actor: 'studio' }, { workspaceId: other, changes: 50 }));
  assert.deepEqual([theirs.changes, theirs.profile.changeCount], [[], 0]);
  for (const bad of [0, 201, 1.5]) assert.equal(S('get_company_profile', { changes: bad }).ok, false);
  // A write that fails halfway keeps neither the value nor the row.
  const ctx = makeContext(fx.deps.store, { workspaceId: fx.workspaceId, actor: 'studio', clock: fx.deps.clock, ids: fx.deps.ids });
  const before = profileChanges(ctx, 200).length;
  assert.throws(() => withProfileHistory(ctx, () => { db.prepare("UPDATE workspace SET name = 'x' WHERE id = ?").run(ctx.workspaceId); throw new Error('halt'); }), /halt/);
  assert.equal(profileChanges(ctx, 200).length, before);
  assert.notEqual(profile().profile.name, 'x');
});

test('the list of companies says place, UID, VAT method and what an invoice still lacks', () => {
  const { fx, S } = book();
  const mine = () => ok(getAction('list_workspaces').run({ ...fx.deps, actor: 'studio' }, {})).workspaces.find((w) => w.workspaceId === fx.workspaceId);
  ok(S('set_creditor_profile', { removeIban: true }));
  assert.ok(mine().missing.includes('iban'));
  ok(S('set_creditor_profile', { iban: IBAN, address: ADDRESS }));
  ok(S('update_company_profile', { uid: 'CHE-123.456.788' }));
  assert.deepEqual([mine().town, mine().uid, mine().missing], ['Zürich', 'CHE-123.456.788', []]);
  ok(S('update_company_profile', { uid: null }));
  const vat = mine().vatMethod;
  assert.deepEqual(mine().missing, vat === null || vat === 'none' ? [] : ['uid']);
  ok(S('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }));
  ok(S('update_company_profile', { uid: null, mwstNo: null }));
  assert.deepEqual(mine().missing, ['uid', 'mwstNo'], 'a registered company owes both numbers');
});

/** Seats the agent on a role: the first invitation puts both seats on the list of members, then the role is set. */
const seatAgent = (fx, S, role) => {
  if (!S('list_members').members.some((m) => m.actorId === 'agent')) ok(S('invite_member', { email: 'erste@muster.example', role: 'viewer', idempotencyKey: 'inv-1' }));
  const { memberId } = S('list_members').members.find((m) => m.actorId === 'agent');
  ok(S('set_role', { memberId, role }));
};

test('the list of companies keeps the profile from a member who may not read it, and says unknown, not complete', () => {
  const { fx, S } = book();
  ok(S('set_creditor_profile', { address: ADDRESS }));
  ok(S('update_company_profile', { uid: 'CHE-123.456.788' }));
  const { roleId } = ok(S('define_role', { name: 'Nur Kasse', capabilities: ['cash.read'], idempotencyKey: 'role-cash' }));
  const seen = (actor) => ok(getAction('list_workspaces').run({ ...fx.deps, actor }, {})).workspaces.find((w) => w.workspaceId === fx.workspaceId);
  const facts = (w) => [w.town, w.uid, w.vatMethod, w.missing];
  seatAgent(fx, S, roleId);
  assert.deepEqual(facts(seen('agent')), [null, null, null, null]);
  assert.equal(seen('agent').name, S('get_company_profile').profile.name, 'the company itself is still theirs to open');
  seatAgent(fx, S, 'viewer');
  assert.deepEqual([seen('agent').town, seen('agent').uid], ['Zürich', 'CHE-123.456.788']);
  assert.ok(Array.isArray(seen('agent').missing));
});

test('the biller id in the history is for whoever may read sales; the rest of the history is for every reader of the profile', () => {
  const { fx, S } = book();
  ok(S('set_ebill_config', { billerPid: '41100000000012345' }));
  ok(S('update_company_profile', { name: 'Muster Handel AG' }));
  const { roleId } = ok(S('define_role', { name: 'Nur Stammdaten', capabilities: ['read_master_data'], idempotencyKey: 'role-md' }));
  seatAgent(fx, S, roleId);
  const read = (actor) => ok(getAction('get_company_profile').run({ ...fx.deps, actor }, { workspaceId: fx.workspaceId, changes: 50 }));
  assert.ok(read('studio').changes.some((c) => c.field === 'billerPid'));
  const theirs = read('agent');
  assert.ok(theirs.changes.some((c) => c.field === 'name'));
  assert.ok(!theirs.changes.some((c) => c.field === 'billerPid'));
  assert.ok(!JSON.stringify(theirs).includes('41100000000012345'));
  assert.equal(theirs.profile.changeCount, theirs.changes.length, 'nor does the count tell of it');
  assert.equal(read('studio').profile.changeCount, theirs.profile.changeCount + 1);
});

test('a UID that is on file with a wrong last digit does not stand in the way of another change', () => {
  const { fx, S, profile } = book();
  // An old book, from before the check.
  fx.deps.store.db.prepare("UPDATE workspace SET uid = 'CHE-123.456.789' WHERE id = ?").run(fx.workspaceId);
  ok(S('update_company_profile', { name: 'Muster Handel AG', uid: 'CHE-123.456.789' }));
  assert.equal(profile().profile.name, 'Muster Handel AG');
  assert.equal(S('update_company_profile', { uid: 'CHE-123.456.787' }).error, 'invalid_uid', 'a new wrong one is still refused');
});

test('the VAT number set with the VAT settings is in the history like any other', () => {
  const { S, trail } = book();
  ok(S('vat_configure', { registered: true, method: 'effektiv', timing: 'soll', vatNumber: 'CHE-123.456.788 MWST', idempotencyKey: 'vat-1' }));
  const row = trail().find(([f]) => f === 'mwstNo');
  assert.equal(row?.[2], 'CHE-123.456.788 MWST');
});

test('a proposed name is stale once the name on invoices was set apart: it would not do what the card said', () => {
  const { fx, S, A, profile } = book();
  const drafted = A('update_company_profile', { name: 'Muster Neu AG', mwstNo: 'CHE-123.456.788 MWST' });
  assert.ok(drafted.actionId, JSON.stringify(drafted));
  ok(S('set_creditor_profile', { creditorName: 'Muster Rechnungen', address: ADDRESS }));
  const decided = getAction('approve_drafted_action').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, actionId: drafted.actionId });
  assert.equal(decided.error, 'vorschlag_stale', JSON.stringify(decided));
  assert.equal(profile().profile.creditorName, 'Muster Rechnungen');
});

test('a proposed name is stale once the setting that carries it to the invoices was switched, and only then', () => {
  for (const [input, error] of [[{ name: 'Muster Neu AG' }, 'vorschlag_stale'], [{ name: 'Muster Neu AG', invoiceName: 'keep' }, undefined], [{}, undefined]]) {
    const { fx, S, A } = book();
    const drafted = A('update_company_profile', { ...input, mwstNo: 'CHE-123.456.788 MWST' });
    assert.ok(drafted.actionId, JSON.stringify(drafted));
    ok(S('settings_set', { key: 'company.invoice_name_follows', value: false, idempotencyKey: 'off' }));
    const decided = getAction('approve_drafted_action').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, actionId: drafted.actionId });
    assert.equal(decided.error, error, JSON.stringify([input, decided]));
  }
});

test('the number a description of the company names is in the history from the start', () => {
  const { fx } = book();
  const as = { ...fx.deps, actor: 'studio' };
  const { workspaceId } = ok(getAction('bootstrap_workspace').run(as, { name: 'Bergquelle GmbH', description: 'Bergquelle GmbH, CHE-123.456.788 MWST, Saldosteuersatz', idempotencyKey: 'boot' }));
  const { changes } = ok(getAction('get_company_profile').run(as, { workspaceId, changes: 10 }));
  assert.deepEqual(changes.filter((c) => c.field === 'mwstNo').map((c) => c.after), ['CHE-123.456.788 MWST']);
});

test('one company following its name leaves its neighbour as it was', () => {
  const { fx, S, profile } = book();
  const as = { ...fx.deps, actor: 'studio' };
  const other = ok(getAction('create_workspace').run(as, { name: 'Nachbar AG', legalForm: 'ag', baseCurrency: 'CHF', fiscalYearStart: '01-01', idempotencyKey: 'w2' })).workspaceId;
  const row = () => fx.deps.store.db.prepare('SELECT * FROM workspace WHERE id = ?').get(other);
  const before = row();
  ok(S('set_creditor_profile', { creditorName: profile().profile.name, address: ADDRESS }));
  ok(S('update_company_profile', { name: 'Muster Handel AG' }));
  assert.equal(profile().profile.creditorName, 'Muster Handel AG');
  assert.deepEqual(row(), before);
});

test('only null empties a UID: a value of another type is refused and the number stays', () => {
  const { S, A, profile, trail } = book();
  ok(S('update_company_profile', { uid: 'CHE-123.456.788' }));
  const before = trail();
  for (const call of [S, A]) {
    for (const uid of [123456788, true, {}, ['CHE-123.456.788'], '', 0, false]) {
      assert.equal(call('update_company_profile', { uid }).error, 'invalid_uid', JSON.stringify(uid));
    }
    // The transport may refuse a missing name before the engine does; either way nothing is written.
    for (const name of [5, null]) assert.match(call('update_company_profile', { name }).error, /^invalid_(name|input)$/);
  }
  assert.equal(profile().profile.uid, 'CHE-123.456.788');
  assert.deepEqual(trail(), before);
  ok(S('update_company_profile', { uid: null }));
  assert.equal(profile().profile.uid, null);
});

test('invoiceName decides for one call what becomes of the name on invoices, and never moves one that differs', () => {
  const { S, profile } = book();
  const names = () => [profile().profile.name, profile().profile.creditorName, profile().profile.invoiceNameFollows];
  ok(S('update_company_profile', { name: 'Alpen Holding AG' }));
  ok(S('set_creditor_profile', { creditorName: 'Alpen Laden', address: ADDRESS }));
  // The company takes the name of its shop, and gives it back: the invoices keep theirs.
  ok(S('update_company_profile', { name: 'Alpen Laden' }));
  assert.deepEqual(names(), ['Alpen Laden', 'Alpen Laden', true]);
  ok(S('update_company_profile', { name: 'Alpen Holding AG', invoiceName: 'keep' }));
  assert.deepEqual(names(), ['Alpen Holding AG', 'Alpen Laden', false]);
  ok(S('update_company_profile', { name: 'Alpen Gruppe AG', invoiceName: 'follow' }));
  assert.deepEqual(names(), ['Alpen Gruppe AG', 'Alpen Laden', false], 'a name of its own never follows');
  ok(S('set_creditor_profile', { creditorName: 'Alpen Gruppe AG' }));
  ok(S('settings_set', { key: 'company.invoice_name_follows', value: false, idempotencyKey: 'f1' }));
  assert.equal(profile().profile.invoiceNameFollows, false);
  ok(S('update_company_profile', { name: 'Alpen AG', invoiceName: 'follow' }));
  assert.deepEqual(names().slice(0, 2), ['Alpen AG', 'Alpen AG'], 'one call goes against the setting');
  assert.deepEqual([S('update_company_profile', { name: 'X AG', invoiceName: 'maybe' }).error, profile().profile.name], ['invalid_input', 'Alpen AG']);
});

test('the fields of one write share an act', () => {
  const { S, profile } = book();
  ok(S('update_company_profile', { uid: 'CHE-123.456.788', mwstNo: 'CHE-123.456.788 MWST' }));
  ok(S('update_company_profile', { defaultPaymentTermsDays: 12 }));
  const [terms, ...rest] = profile().changes;
  const pair = rest.filter((c) => c.field === 'uid' || c.field === 'mwstNo').slice(0, 2);
  assert.equal(pair[0].act, pair[1].act);
  assert.notEqual(terms.act, pair[0].act);
});

test('a proposal to change or take out the account is stale once a person entered another account or address', () => {
  for (const wanted of [{ removeIban: true }, { iban: 'CH4431999123000889012' }]) {
    const { fx, S, A, profile } = book();
    const approve = (actionId) => getAction('approve_drafted_action').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, actionId });
    ok(S('set_creditor_profile', { iban: IBAN, address: ADDRESS }));
    const first = A('set_creditor_profile', wanted);
    ok(S('set_creditor_profile', { iban: 'CH5604835012345678009' }));
    assert.equal(approve(first.actionId).error, 'vorschlag_stale');
    assert.equal(profile().profile.creditorIban, 'CH5604835012345678009');
    const second = A('set_creditor_profile', { ...wanted, idempotencyKey: 'again' });
    ok(S('set_creditor_profile', { address: { ...ADDRESS, buildingNo: '9' } }));
    assert.equal(approve(second.actionId).error, 'vorschlag_stale');
    const third = A('set_creditor_profile', { ...wanted, idempotencyKey: 'third' });
    ok(approve(third.actionId));
    assert.equal(profile().profile.creditorIban, wanted.iban ?? null);
  }
});

test('invoiceName same and vatNumber read what is stored when the write runs', () => {
  const { S, profile: read } = book();
  const profile = () => read().profile;
  const id = (value) => ok(S('update_company_profile', value));
  const pay = (value) => ok(S('set_creditor_profile', value));
  id({ name: 'Tal AG' });
  pay({ creditorName: 'Tal Verkauf' });
  id({ name: 'Alpen Gruppe AG' });
  id({ invoiceName: 'same' });
  assert.equal(profile().creditorName, 'Alpen Gruppe AG');
  pay({ creditorName: 'Tal Verkauf' });
  id({ name: 'Berg AG', invoiceName: 'same' });
  assert.deepEqual([profile().name, profile().creditorName], ['Berg AG', 'Berg AG']);
  assert.equal(S('update_company_profile', { name: 'B'.repeat(80), invoiceName: 'same' }).error, 'field_too_long');

  ok(S('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }));
  id({ uid: UIDS[0], vatNumber: 'follow' });
  assert.equal(profile().mwstNo, `${UIDS[0]} MWST`, 'a registered company without a number gets it');
  id({ uid: UIDS[1], vatNumber: 'follow' });
  assert.equal(profile().mwstNo, `${UIDS[1]} MWST`);
  id({ mwstNo: `${UIDS[2]} MWST` });
  id({ uid: UIDS[0], vatNumber: 'follow' });
  assert.equal(profile().mwstNo, `${UIDS[2]} MWST`, 'a number of its own stays');
  id({ vatNumber: 'same' });
  assert.equal(profile().mwstNo, `${UIDS[0]} MWST`);
  id({ uid: null, vatNumber: 'follow' });
  assert.equal(profile().mwstNo, null);
  assert.equal(S('update_company_profile', { vatNumber: 'same', mwstNo: null }).error, 'invalid_input');
  assert.equal(S('update_company_profile', { vatNumber: 'keep' }).error, 'invalid_input');
});

test('a company that is not registered gets no VAT number from its UID', () => {
  const { S, profile } = book();
  ok(S('update_company_profile', { uid: UIDS[0], vatNumber: 'follow' }));
  assert.equal(profile().profile.mwstNo, null);
  ok(S('set_vat_method', { vatMethod: 'none', vatAccounting: 'soll' }));
  ok(S('update_company_profile', { uid: UIDS[1], vatNumber: 'follow' }));
  assert.equal(profile().profile.mwstNo, null, 'the method «none» is no registration either');
});

test('currency and fiscal year set before the first entry are in the history; an id and its removal in one call are refused', () => {
  const { S, trail } = book();
  ok(S('set_fiscal_config', { baseCurrency: 'EUR', fiscalYearStart: '07-01' }));
  const rows = trail();
  assert.ok(rows.some(([f, , after]) => f === 'baseCurrency' && after === 'EUR'), JSON.stringify(rows));
  assert.ok(rows.some(([f, , after]) => f === 'fiscalYearStart' && after === '07-01'), JSON.stringify(rows));
  ok(S('set_ebill_config', { billerPid: '41100000000012345' }));
  assert.equal(S('set_ebill_config', { billerPid: '41100000000012346', remove: true }).ok, false);
  assert.deepEqual(trail()[0], ['billerPid', null, '41100000000012345']);
});

test('a VAT number of another type than a text is refused', () => {
  const { S, profile } = book();
  for (const bad of [['CHE-123.456.788 MWST'], 7, {}, false]) assert.equal(S('update_company_profile', { mwstNo: bad }).error, 'invalid_mwst_no');
  assert.equal(profile().profile.mwstNo, null);
});

test('an agent writes the VAT number only through a proposal, also when it names it by the UID; a VAT method set since makes that stale', () => {
  const { S, A, profile } = book();
  const approve = (r) => S('approve_drafted_action', { actionId: r.actionId });
  const drafted = (input) => {
    const r = A('update_company_profile', input);
    assert.ok(r.actionId, JSON.stringify(r));
    return r;
  };
  drafted({ vatNumber: 'same' });
  // Not registered: the UID alone would store no number.
  const before = drafted({ uid: UIDS[1], vatNumber: 'follow' });
  ok(S('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }));
  assert.equal(approve(before).error, 'vorschlag_stale');
  // Registered: it would store one.
  const after = drafted({ uid: UIDS[1], vatNumber: 'follow' });
  ok(S('set_vat_method', { vatMethod: 'none', vatAccounting: 'soll' }));
  assert.equal(approve(after).error, 'vorschlag_stale');
  assert.equal(profile().profile.mwstNo, null);
  const plain = drafted({ uid: UIDS[1], vatNumber: 'follow' });
  ok(approve(plain));
  assert.equal(profile().profile.uid, UIDS[1]);
});

test('prof-2: the own VAT number answers to the check digit of the UID, in three languages, for each verb that stores it', () => {
  const { S, fx, profile } = book();
  const number = () => profile().profile.mwstNo;
  for (const typed of ['CHE-123.456.788 MWST', 'CHE-123.456.788 TVA', 'che123456788 iva']) {
    ok(S('update_company_profile', { mwstNo: null }));
    ok(S('update_company_profile', { mwstNo: typed }));
    assert.equal(number(), 'CHE-123.456.788 MWST', typed);
  }
  const vat = (vatNumber, key) => S('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, vatNumber, idempotencyKey: key });
  const swapped = 'CHE-123.456.878 MWST';
  for (const [r, code] of [[S('update_company_profile', { mwstNo: swapped }), 'invalid_mwst_no'], [vat(swapped, 'v1'), 'invalid_vat_number']])
    assert.deepEqual([r.error, r.reason, r.setting], [code, 'check_digit', 'company.uid_check']);
  assert.equal(number(), 'CHE-123.456.788 MWST');
  ok(vat('CHE-101.654.423 TVA', 'v2'));
  assert.equal(number(), 'CHE-101.654.423 MWST');
  assert.equal(S('update_company_profile', { mwstNo: 'CHE-123.456.788' }).error, 'invalid_mwst_no', 'without its suffix it is a UID');
  // A number on file from before the check goes through again with the rest of the settings.
  fx.deps.store.db.prepare('UPDATE workspace SET mwst_no = ? WHERE id = ?').run(swapped, fx.workspaceId);
  ok(vat(swapped, 'v3'));
  ok(S('settings_set', { key: 'company.uid_check', value: 'shape', idempotencyKey: 's1' }));
  ok(S('update_company_profile', { mwstNo: 'CHE-111.222.333 IVA' }));
  assert.equal(number(), 'CHE-111.222.333 MWST');
});

test('prof-2: a description with a number that cannot be one keeps its VAT method and asks for the number', () => {
  const { fx } = book();
  const made = ok(getAction('bootstrap_workspace').run({ ...fx.deps, actor: 'studio' }, { description: 'Muster GmbH, VAT-registered CHE-123.456.878 MWST, effective method, accrual', name: 'Muster GmbH', idempotencyKey: 'boot' }));
  assert.ok(made.needs.includes('mwstNo') && !made.applied.includes('mwstNo') && made.applied.includes('vatMethod'), JSON.stringify(made));
});

test('prof-4: a postcode has four digits in Switzerland and Liechtenstein; elsewhere and on file it is not judged', () => {
  const { S, fx, profile } = book();
  const save = (patch) => S('set_creditor_profile', { address: { ...ADDRESS, ...patch } });
  for (const [zip, country] of [['ABC', 'CH'], ['800', 'CH'], ['80000', 'CH'], ['80 0', 'CH'], ['94A0', 'LI']]) {
    const r = save({ zip, country });
    assert.deepEqual([r.error, r.field, r.zip], ['invalid_postcode', 'address.zip', zip]);
  }
  assert.equal(profile().profile.creditorAddress, null);
  ok(save({ zip: '9490', country: 'LI' }));
  ok(save({ zip: 'SW1A 1AA', town: 'London', country: 'GB' }));
  fx.deps.store.db.prepare('UPDATE workspace SET creditor_address = ? WHERE id = ?').run(JSON.stringify({ ...ADDRESS, zip: 'ABC' }), fx.workspaceId);
  ok(S('set_creditor_profile', { creditorName: 'Muster AG', address: { ...ADDRESS, zip: 'ABC' } }));
});

test('prof-6: the profile answers with the own fields of the company, without archived ones and without another book', () => {
  const { S, fx, profile } = book();
  const entityId = fx.workspaceId;
  const def = ok(S('define_field', { entityKind: 'workspace', key: 'branche', labelI18n: { 'de-CH': 'Branche', en: 'Trade' }, type: 'text' }));
  ok(S('set_field_value', { entityKind: 'workspace', entityId, fieldKey: 'branche', value: 'Druck' }));
  assert.deepEqual(profile().profile.customFields, [{ key: 'branche', type: 'text', labelI18n: { 'de-CH': 'Branche', en: 'Trade' }, value: 'Druck' }]);
  const other = ok(getAction('create_workspace').run({ ...fx.deps, actor: 'studio' }, { name: 'Andere GmbH', idempotencyKey: 'other' })).workspaceId;
  assert.deepEqual(ok(S('get_company_profile', { workspaceId: other })).profile.customFields, []);
  const draft = (on) => fx.deps.store.db.prepare('UPDATE custom_field_def SET draft = ? WHERE id = ?').run(on, def.fieldDef.fieldDefId);
  draft(1);
  assert.deepEqual(profile().profile.customFields, [], 'a field somebody only proposed is not one yet');
  draft(0);
  assert.equal(profile().profile.customFields.length, 1);
  ok(S('archive_field', { fieldDefId: def.fieldDef.fieldDefId }));
  assert.deepEqual(profile().profile.customFields, []);
});

test('prof-9: archiving needs its word; without it nothing changes', () => {
  const { S } = book();
  const archived = () => ok(S('get_workspace')).workspace?.archived;
  const before = archived();
  for (const word of [undefined, 'true', 1, null]) {
    const r = S('archive_workspace', { archived: word, idempotencyKey: `a${String(word)}` });
    assert.deepEqual([r.error, r.field], ['invalid_input', 'archived'], String(word));
  }
  assert.equal(archived(), before);
  ok(S('archive_workspace', { archived: true, idempotencyKey: 'yes' }));
});

test('prof-2: a UID from before the check digit makes no VAT number either; what is on file stays, in any form', () => {
  const { S, fx, profile } = book();
  const old = 'CHE-123.456.878';
  const put = (uid, mwstNo, method = null) => fx.deps.store.db.prepare('UPDATE workspace SET uid = ?, mwst_no = ?, vat_method = ? WHERE id = ?').run(uid, mwstNo, method, fx.workspaceId);
  const number = () => profile().profile.mwstNo;
  put(old, null, 'effektiv');
  const same = S('update_company_profile', { vatNumber: 'same' });
  assert.deepEqual([same.error, same.reason, same.setting], ['invalid_mwst_no', 'check_digit', 'company.uid_check']);
  ok(S('update_company_profile', { uid: old, name: 'Muster Neu', vatNumber: 'follow' }));
  assert.deepEqual([number(), profile().profile.name], [null, 'Muster Neu'], 'the old UID can be saved again, it makes no number');
  ok(S('update_company_profile', { uid: 'CHE-123.456.788', vatNumber: 'follow' }));
  assert.equal(number(), 'CHE-123.456.788 MWST');
  for (const form of [`${old} TVA`, 'CHE123456878 MWST', old]) {
    put(old, form);
    ok(S('update_company_profile', { mwstNo: `${old} MWST` }));
    assert.equal(number(), `${old} MWST`, form);
  }
});

test('prof-2: a finished vat_configure is replayed under its key, whatever number stands there now', () => {
  const { S, profile } = book();
  const old = { method: 'effektiv', timing: 'soll', registered: true, vatNumber: 'CHE-123.456.878 MWST', idempotencyKey: 'once' };
  ok(S('settings_set', { key: 'company.uid_check', value: 'shape', idempotencyKey: 's1' }));
  const first = ok(S('vat_configure', old));
  ok(S('update_company_profile', { mwstNo: 'CHE-123.456.788 MWST' }));
  ok(S('settings_set', { key: 'company.uid_check', value: 'check_digit', idempotencyKey: 's2' }));
  assert.deepEqual(S('vat_configure', old), first);
  assert.equal(profile().profile.mwstNo, 'CHE-123.456.788 MWST', 'the replay writes nothing');
  const refused = S('vat_configure', { ...old, idempotencyKey: 'twice' });
  assert.equal(refused.reason, 'check_digit');
  ok(S('settings_set', { key: 'company.uid_check', value: 'shape', idempotencyKey: 's3' }));
  ok(S('vat_configure', { ...old, idempotencyKey: 'twice' }));
});

test('prof-2: an agent hears of a wrong VAT number when it proposes it, not at the approval; nothing is filed', () => {
  const { A, fx } = book();
  const filed = () => fx.deps.store.db.prepare('SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ?').get(fx.workspaceId).n;
  const before = filed();
  const vat = { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'p1' };
  for (const [verb, input, code] of [
    ['update_company_profile', { mwstNo: 'CHE-123.456.878 MWST' }, 'invalid_mwst_no'],
    ['vat_configure', { ...vat, vatNumber: 'CHE-123.456.878 MWST' }, 'invalid_vat_number'],
  ]) {
    const r = A(verb, input);
    assert.deepEqual([r.error, r.reason], [code, 'check_digit'], verb);
  }
  assert.equal(filed(), before);
  for (const [verb, input] of [['update_company_profile', { mwstNo: 'CHE-123.456.788 TVA' }], ['vat_configure', { ...vat, vatNumber: 'CHE-123.456.788 TVA' }]]) assert.equal(A(verb, input).drafted, true, verb);
  assert.equal(filed(), before + 2);
});
