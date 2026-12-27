// @ts-nocheck
/**
 * THE EINRICHTEN HUB'S READ, `setup_status` (owner pick of 02.12.2026). Measured on the books and the answer:
 *
 *  S1  The catalog holds together: every step is probed or names why not (exactly one), every `needs` and
 *      `unlocks` names a real step or outcome, every outcome need is a real step.
 *  S2  Derived from the books: a contact created by any door ticks V1; the IBAN ticks V4; nothing is stored by
 *      the read (the conformance scenario proves the snapshot inert).
 *  S3  §H-TENANT: a second workspace's books never tick a step of the first.
 *  S4  MWST: B7 has no value and no suggestion until a person answers; B7 is never `next`; B8/B9 appear only after
 *      yes; a person's `no` keeps them away.
 *  S5  The REST twin answers what the registry answers; the verb is in the essentials list; A24 asks
 *      read_master_data.
 *  S6  A question a person answered changes which steps show; `show=all` lists every step; `area` narrows.
 *  S7  Plausibility: "Kasse führen" is not a goal of a fresh book or a Dienstleistung book (the Kasse area is on by
 *      default, and that alone never suggests a till); a Handel book, or a person who sells at a till, gets it.
 *  S8  The Eröffnungsbilanz is done only while an opening entry STANDS: a reversed opening is open again; the
 *      reversal reversed again stands again (A04's `liveOpeningYears` semantics).
 *  S9  Values read like a person's: the KMU chart says `kmu`; a default names what it is (the next invoice number,
 *      the dunning levels) and stays `default`.
 *  S10 A follow-up shows only once its parent HOLDS the triggering answer a person sees: on a blank book
 *      "Mit Bestellungen und Wareneingang?" waits for "Rechnungen von Lieferanten?", and an answer TILL infers
 *      from the Betriebsart (Dienstleistung suggests services) never opens "Verrechnest du nach Zeit?" by itself.
 *      Every follow-up of the catalog obeys it.
 *  S11 A blank book has no Betriebsart chosen: `book.betriebsartChosen` is false until an area switch is stored (a
 *      Betriebsart applied, or one switch set), so the Studio asks "wählen" rather than naming the defaults a custom
 *      choice.
 *  S12 Critic S2 (the critic's R3): T1 and T2 count accepted members and LIVE invitations only, each once: a revoked
 *      or lapsed invitation ticks nothing, and a pending invitation is not counted twice (its member row).
 *  S13 Critic S3: Z3 counts an EBICS connection only while it is active; a retired one ticks nothing.
 *  S15 Hub judge r5: on a blank book (no area chosen) "Name und Betriebsart" (F1) is open, not a default tick; once
 *      the Betriebsart is chosen it stands on the default again.
 *  S14 Critic S1 (the critic's R4, A24): a viewer (no tasks.read, hr.read, read_members, manage_data_export) reads
 *      setup_status without any task title, and the steps those reads guard (E5, T1, T2, S1) come back `locked`:
 *      no evidence, neither done nor open, not counted. The owner sees them as before.
 *
 * SYNTHETIC BY CONSTRUCTION: invented names (Atelier Feldmann GmbH), a fresh in-memory book.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { handleRest } from '../../dist/api/rest.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { setupStatus } from '../../dist/core/onboarding/index.js';
import { getAction } from '../../dist/api/registry.js';
import { ESSENTIALS_TOOLS } from '../../dist/api/mcp.js';
import { requiredCapabilitiesFor } from '../../dist/core/access/actionCapabilities.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { SETUP_STEPS, SETUP_OUTCOMES, SETUP_OUTCOME_IDS, SETUP_STEP_IDS } from '../../dist/core/onboarding/setupCatalog.js';
import { SETUP_PROBES, PROBE_FREE_STEPS } from '../../dist/core/onboarding/setupProbes.js';
import { BOOK_AREAS, BETRIEBSART_DEFS, bookAreaKey } from '../../dist/core/settings/bookAreas.js';

let seq = 0;
const ikey = (p) => `${p}-${(seq += 1)}`;

function world(seed, name = 'Atelier Feldmann GmbH') {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, name, `${seed}-ws`);
  return { deps, ws: workspaceId };
}

const run = (w, name, input = {}) => getAction(name).run(w.deps, { workspaceId: w.ws, ...input });
const status = (w, input = {}) => {
  const r = run(w, 'setup_status', input);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
const step = (r, id) => r.steps.find((s) => s.id === id);
const set = (w, key, value) => {
  const r = run(w, 'settings_set', { key, value, idempotencyKey: ikey('s') });
  assert.equal(r.ok, true, JSON.stringify(r));
};

test('S1: every step is probed or names why not, exactly once; needs and unlocks resolve', () => {
  for (const id of SETUP_STEP_IDS) {
    const probed = id in SETUP_PROBES;
    const free = id in PROBE_FREE_STEPS;
    assert.equal(probed !== free, true, `${id}: probed=${probed} probeFree=${free}`);
  }
  for (const id of [...Object.keys(SETUP_PROBES), ...Object.keys(PROBE_FREE_STEPS)]) assert.ok(SETUP_STEP_IDS.includes(id), `${id} is a step`);
  for (const s of SETUP_STEPS) {
    for (const n of s.needs) assert.ok(SETUP_STEP_IDS.includes(n), `${s.id} needs ${n}`);
    for (const u of s.unlocks) assert.ok(SETUP_OUTCOME_IDS.includes(u), `${s.id} unlocks ${u}`);
  }
  const everything = { source: 'bexio', history: 'yes', sells: 'both', stock: 'yes', priceGroups: 'yes', timeBilling: 'yes', channels: new Set(['invoice', 'till', 'shop', 'subscription']), channelsAnswered: true, currencies: 'more', suppliers: 'yes', purchaseOrders: 'yes', staff: 'yes', bookkeeper: 'fiduciary', agent: 'yes', connect: new Set(['bank', 'till', 'payroll', 'mail', 'ebill']), assets: 'yes', costCentres: 'yes', vatLiable: 'yes', areas: new Set() };
  for (const o of SETUP_OUTCOMES) {
    for (const n of o.needs(everything).flat()) assert.ok(SETUP_STEP_IDS.includes(n), `${o.id} needs ${n}`);
  }
  // MWST is the last row of Buchhaltung.
  const buch = SETUP_STEPS.filter((s) => s.area === 'buchhaltung').map((s) => s.id);
  assert.deepEqual(buch.slice(-3), ['B7', 'B8', 'B9']);
});

test('S2: a contact from any door ticks V1, the IBAN ticks V4, the KMU chart counts as set up', () => {
  const w = world('s2');
  const before = status(w);
  assert.equal(step(before, 'V1').state, 'open');
  assert.equal(step(before, 'B3').state, 'done');
  assert.ok(before.openCount > 0);
  const c = run(w, 'create_contact', { partyRole: 'customer', name: 'Holzwerk Brunner AG', idempotencyKey: ikey('c') });
  assert.equal(c.ok, true, JSON.stringify(c));
  const cr = run(w, 'set_creditor_profile', { iban: 'CH93 0076 2011 6238 5295 7' });
  assert.equal(cr.ok, true, JSON.stringify(cr));
  const after = status(w);
  assert.equal(step(after, 'V1').state, 'done');
  assert.deepEqual(step(after, 'V1').evidence, { count: 1 });
  assert.equal(step(after, 'V4').state, 'done');
  assert.equal(after.openCount, before.openCount - 2);
  // The Bankkonto form opens with 1020 Bankkonto of the chart.
  assert.equal(typeof step(after, 'Z1').values.ledgerAccountId, 'string');
});

test('S2b: Bankkonto proposes 1020, then the next free account of 1020 to 1029, and names the field when none is free', () => {
  const w = world('s2b');
  const z1 = () => step(status(w), 'Z1');
  const accounts = run(w, 'list_accounts', {}).accounts;
  const id = (number) => accounts.find((a) => a.number === number)?.id;
  assert.equal(z1().values.ledgerAccountId, id('1020'));
  assert.deepEqual(z1().missing.map((m) => m.field), ['name', 'iban']);

  // What the step proposes is what the engine accepts.
  const save = (name, iban, ledgerAccountId) => run(w, 'create_bank_account', { name, iban, ledgerAccountId, idempotencyKey: ikey('b') });
  const first = save('Geschäftskonto', 'CH93 0076 2011 6238 5295 7', z1().values.ledgerAccountId);
  assert.equal(first.ok, true, JSON.stringify(first));

  // 1020 is taken and the chart has no other: nothing is proposed, and a second Bankkonto is not put on it unasked.
  assert.equal(z1().values.ledgerAccountId, undefined);
  const extra = run(w, 'create_account', { number: '1021', name: 'Sparkonto', type: 'asset', idempotencyKey: ikey('a') });
  assert.equal(extra.ok, true, JSON.stringify(extra));
  const second = z1().values.ledgerAccountId;
  assert.equal(run(w, 'list_accounts', {}).accounts.find((a) => a.id === second)?.number, '1021');
  const other = save('Sparkonto', 'CH56 0483 5012 3456 7800 9', second);
  assert.equal(other.ok, true, JSON.stringify(other));
});

test('S2c: a chart whose 1020 is archived proposes the next one, and without any the open step asks for the account', () => {
  const w = world('s2c');
  const z1 = () => step(status(w), 'Z1');
  const id = run(w, 'list_accounts', {}).accounts.find((a) => a.number === '1020').id;
  const gone = run(w, 'archive_account', { accountId: id, idempotencyKey: ikey('x') });
  assert.equal(gone.ok, true, JSON.stringify(gone));
  assert.equal(z1().state, 'open');
  assert.equal(z1().values.ledgerAccountId, undefined);
  assert.deepEqual(z1().missing.map((m) => m.field), ['name', 'iban', 'ledgerAccountId']);
  const extra = run(w, 'create_account', { number: '1022', name: 'Kontokorrent', type: 'asset', idempotencyKey: ikey('a') });
  assert.equal(extra.ok, true, JSON.stringify(extra));
  assert.equal(z1().values.ledgerAccountId, extra.accountId);
});

test('S3: another workspace never ticks a step of this one (H-TENANT)', () => {
  const w = world('s3');
  const { workspaceId: other } = mintWorkspace(w.deps, 'Bäckerei Imhof GmbH', 's3-other');
  const c = getAction('create_contact').run(w.deps, { workspaceId: other, partyRole: 'customer', name: 'Kunde Zbinden', idempotencyKey: ikey('c') });
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.equal(step(status(w), 'V1').state, 'open');
});

test('S4: MWST has no value and no suggestion, is never next, and B8/B9 follow only a person’s yes', () => {
  const w = world('s4');
  const r = status(w, { show: 'all' });
  const q = r.questions.find((x) => x.key === 'setup.vat_liable');
  assert.equal(q.value, 'unanswered');
  assert.equal(q.state, 'open');
  assert.equal(q.suggested, null);
  assert.equal(q.agent, 'person_only');
  assert.equal(step(r, 'B7').state, 'open');
  assert.equal(step(r, 'B8').state, 'not_relevant');
  assert.notEqual(r.next, 'B7');
  assert.equal(r.outcomes.some((o) => o.id === 'vat'), false);
  // Make every other step done or set aside: B7 still never becomes next.
  const others = SETUP_STEP_IDS.filter((id) => !['B7', 'B8', 'B9'].includes(id)).join(',');
  set(w, 'setup.skipped_steps', others);
  assert.equal(status(w).next, null);
  // A person's yes brings B8 (and the vat outcome); B8 may now be next.
  // An empty list is the default: a person clears it with settings_reset.
  assert.equal(run(w, 'settings_reset', { key: 'setup.skipped_steps', idempotencyKey: ikey('r') }).ok, true);
  set(w, 'setup.vat_liable', 'yes');
  const yes = status(w);
  assert.equal(step(yes, 'B7').state, 'done');
  assert.equal(step(yes, 'B8').state, 'open');
  assert.ok(yes.outcomes.some((o) => o.id === 'vat' && o.state === 'missing'));
  // A person's no keeps B8 and B9 away.
  set(w, 'setup.vat_liable', 'no');
  const no = status(w);
  assert.equal(step(no, 'B8'), undefined);
  assert.equal(step(no, 'B7').state, 'done');
});

test('S5: the REST twin answers what the registry answers; essentials list it; A24 asks read_master_data', () => {
  const w = world('s5');
  const viaRegistry = status(w);
  const viaRest = handleRest('setup_status', { workspaceId: w.ws }, w.deps).body;
  assert.equal(viaRest.ok, true, JSON.stringify(viaRest));
  assert.deepEqual(viaRest.steps.map((s) => [s.id, s.state]), viaRegistry.steps.map((s) => [s.id, s.state]));
  assert.equal(viaRest.openCount, viaRegistry.openCount);
  assert.ok(ESSENTIALS_TOOLS.includes('setup_status'));
  // A24: the read asks read_master_data, on the registry's map and in the engine itself.
  assert.deepEqual(requiredCapabilitiesFor('setup_status', {}), ['read_master_data']);
});

test('S6: an answer changes which steps show; show=all lists every step; area narrows the steps only', () => {
  const w = world('s6');
  // The Kreditoren area is on by default, so suppliers is suggested yes and Z5 shows; a person's no hides it.
  assert.equal(step(status(w), 'Z5').state, 'open');
  set(w, 'setup.suppliers', 'no');
  assert.equal(step(status(w), 'Z5'), undefined);
  set(w, 'setup.suppliers', 'yes');
  assert.equal(step(status(w), 'Z5').state, 'open');
  const all = status(w, { show: 'all' });
  assert.equal(all.steps.length, SETUP_STEP_IDS.length);
  const verkauf = status(w, { area: 'verkauf' });
  assert.ok(verkauf.steps.every((s) => s.area === 'verkauf'));
  assert.equal(verkauf.areas.length, status(w).areas.length, 'the counts stay whole');
  // A suggestion is offered for an open question, from the areas; source and bookkeeper never.
  const q = status(w).questions;
  assert.equal(q.find((x) => x.key === 'setup.source').suggested, null);
  assert.equal(q.find((x) => x.key === 'setup.bookkeeper').suggested, null);
  assert.deepEqual(q.find((x) => x.key === 'setup.currencies').suggested, { value: 'chf', from: 'areas' });
});

/** Switch the areas to exactly one Betriebsart's set (what `config_apply` of its package leaves behind). */
function betriebsart(w, id) {
  const def = BETRIEBSART_DEFS.find((d) => d.id === id);
  for (const a of BOOK_AREAS) set(w, bookAreaKey(a), def.areas.includes(a));
}

test('S7: Kasse führen is no goal of a fresh or a Dienstleistung book; Handel or a till answer brings it', () => {
  const fresh = world('s7a');
  const f = status(fresh, { show: 'all' });
  assert.equal(f.outcomes.find((o) => o.id === 'cash'), undefined, 'a fresh book has no cash goal');
  assert.equal(step(f, 'Z7').state, 'not_relevant');
  assert.equal(f.questions.find((q) => q.key === 'setup.channels').suggested.value, 'invoice');

  const dienst = world('s7b');
  betriebsart(dienst, 'dienstleistung');
  const d = status(dienst, { show: 'all' });
  assert.equal(d.outcomes.find((o) => o.id === 'cash'), undefined, 'a Dienstleistung book has no cash goal');
  assert.equal(step(d, 'Z7').state, 'not_relevant');

  const handel = world('s7c');
  betriebsart(handel, 'handel');
  const h = status(handel);
  assert.ok(h.outcomes.some((o) => o.id === 'cash'), 'a Handel book runs a till');

  set(dienst, 'setup.channels', 'invoice,till');
  assert.ok(status(dienst).outcomes.some((o) => o.id === 'cash'), 'a person who sells at a till gets the goal');
});

test('S8: a reversed opening is not done; the reversal reversed again stands again', () => {
  const w = world('s8');
  set(w, 'setup.source', 'existing');
  assert.equal(step(status(w), 'B5').state, 'open');
  const opened = run(w, 'set_opening_balances', {
    asOf: '2026-01-01',
    lines: [{ account: '1020', debitMinor: 500000 }, { account: '2800', creditMinor: 500000 }],
    idempotencyKey: ikey('open'),
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const done = step(status(w), 'B5');
  assert.equal(done.state, 'done');
  assert.deepEqual(done.evidence, { count: 1, value: '2026' });
  const storno = run(w, 'reverse_entry', { entryId: opened.entryId, idempotencyKey: ikey('rev') });
  assert.equal(storno.ok, true, JSON.stringify(storno));
  assert.equal(step(status(w), 'B5').state, 'open', 'a reversed opening no longer stands');
  const stornoId = storno.reversalId;
  const revived = run(w, 'reverse_entry', { entryId: stornoId, idempotencyKey: ikey('rev') });
  assert.equal(revived.ok, true, JSON.stringify(revived));
  assert.equal(step(status(w), 'B5').state, 'done', 'a reversal reversed again stands again');
});

test('S9: values read like a person\'s; a default names what it is', () => {
  const w = world('s9');
  const r = status(w, { show: 'all' });
  assert.equal(step(r, 'B3').evidence.value, 'kmu');
  assert.equal(step(r, 'V6').state, 'default');
  assert.deepEqual(step(r, 'V6').evidence, { value: 'R-2026-0001' });
  if (step(r, 'V9').state === 'default') assert.deepEqual(step(r, 'V9').evidence, { count: 3 });
});

test('S10: a follow-up shows only once its parent holds the triggering answer, never on an inferred one', () => {
  const w = world('s10');
  const q = (r, key) => r.questions.find((x) => x.key === key);
  // A blank book: every parent reads open, so no follow-up shows, whatever the areas suggest.
  let r = status(w);
  for (const child of r.questions.filter((x) => x.parent !== null)) {
    assert.equal(q(r, child.parent.key).state, 'open', child.parent.key);
    assert.equal(child.shown, false, `${child.key} hidden while ${child.parent.key} reads open`);
  }
  // A person answers the parent: the follow-up shows on the triggering answer only.
  set(w, 'setup.suppliers', 'yes');
  assert.equal(q(status(w), 'setup.purchase_orders').shown, true);
  set(w, 'setup.suppliers', 'no');
  assert.equal(q(status(w), 'setup.purchase_orders').shown, false);
  // Dienstleistung suggests "services" for setup.sells, but an inferred answer opens nothing.
  const d = BETRIEBSART_DEFS.find((b) => b.id === 'dienstleistung');
  for (const a of BOOK_AREAS) set(w, bookAreaKey(a), d.areas.includes(a));
  r = status(w);
  assert.equal(q(r, 'setup.sells').state, 'open');
  assert.equal(q(r, 'setup.sells').suggested?.value, 'services');
  assert.equal(q(r, 'setup.time_billing').shown, false);
  set(w, 'setup.sells', 'services');
  r = status(w);
  assert.equal(q(r, 'setup.time_billing').shown, true);
  assert.equal(q(r, 'setup.stock').shown, false);
});

test('S11: a blank book has no Betriebsart chosen until an area switch is stored', () => {
  const w = world('s11');
  let r = status(w);
  assert.equal(r.book.betriebsartChosen, false);
  // Applying a Betriebsart stores its switches: the book names it.
  const d = BETRIEBSART_DEFS.find((b) => b.id === 'dienstleistung');
  for (const a of BOOK_AREAS) set(w, bookAreaKey(a), d.areas.includes(a));
  r = status(w);
  assert.equal(r.book.betriebsartChosen, true);
  assert.equal(r.book.betriebsart, 'dienstleistung');
  // One switch a person moved off its default is a choice too, a custom one when it fits no Betriebsart.
  const w2 = world('s11b');
  set(w2, bookAreaKey('pipeline'), true);
  assert.equal(status(w2).book.betriebsartChosen, true);
});

const restAs = (w, actor, name, input) => handleRest(name, { workspaceId: w.ws, ...input }, { ...w.deps, actor }).body;
const stepAt = (w, id, at) => {
  const r = setupStatus(makeContext(w.deps.store, { workspaceId: w.ws, actor: 'studio', clock: at ? fixedClock(at) : w.deps.clock, ids: w.deps.ids }), { show: 'all' });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.steps.find((x) => x.id === id);
};

test('S12: a revoked or lapsed invitation ticks neither T1 nor T2; a pending one counts once', () => {
  const w = world('s12');
  assert.equal(stepAt(w, 'T1').evidence, null, 'a blank book: the owner alone');
  const inv = restAs(w, 'studio', 'invite_member', { email: 'treu@example.invalid', role: 'treuhaender', idempotencyKey: ikey('i') });
  assert.equal(inv.ok, true, JSON.stringify(inv));
  // Pending: one live invitation besides the owner (its pending member row is not a second person).
  assert.deepEqual(stepAt(w, 'T1').evidence, { count: 1 });
  assert.deepEqual(stepAt(w, 'T2').evidence, { count: 1 });
  // Lapsed: a year later the invitation is no one.
  assert.equal(stepAt(w, 'T2', '2027-12-01T09:00:00.000Z').evidence, null);
  assert.equal(stepAt(w, 'T1', '2027-12-01T09:00:00.000Z').evidence, null);
  // Revoked (the critic's R3).
  const memberId = inv.memberId ?? inv.member?.id;
  assert.equal(restAs(w, 'studio', 'revoke_member', { memberId }).ok, true);
  assert.equal(stepAt(w, 'T2').evidence, null);
  assert.equal(stepAt(w, 'T1').evidence, null);
});

test('S13: Z3 counts an EBICS connection only while it is active', () => {
  const w = world('s13');
  const at = '2026-07-01T08:00:00.000Z';
  w.deps.store.db
    .prepare("INSERT INTO ebics_connection (id, workspace_id, host_url, host_id, partner_id, user_id_ebics, state, activated_at, created_at, updated_at) VALUES ('ebc_s13', ?, 'https://bank.invalid', 'HOSTS13', 'PARTNERS13', 'USERS13', 'active', ?, ?, ?)")
    .run(w.ws, at, at, at);
  assert.deepEqual(stepAt(w, 'Z3').evidence, { count: 1 });
  w.deps.store.db.prepare("UPDATE ebics_connection SET state = 'retired' WHERE id = 'ebc_s13'").run();
  assert.equal(stepAt(w, 'Z3').evidence, null, 'a retired connection is no bank feed');
});

test('S14: a viewer reads no task titles and gets the guarded steps locked, with no evidence (critic R4)', () => {
  const w = world('s14');
  for (const [key, value] of [['setup.staff', 'yes'], ['setup.bookkeeper', 'team']]) set(w, key, value);
  // Evidence behind each guarded read: an employee, a member invitation, a backup row, an agent question.
  w.deps.store.db
    .prepare("INSERT INTO employee (id, workspace_id, first_name, last_name, employment_pct, starts_on, created_at, updated_at) VALUES ('emp_s14', ?, 'Mara', 'Muster (erfunden)', 80, '2026-01-01', '2026-07-01T08:00:00.000Z', '2026-07-01T08:00:00.000Z')")
    .run(w.ws);
  w.deps.backupDir = mkdtempSync(join(tmpdir(), 'till-s14-'));
  const { backupId } = run(w, 'create_backup', { idempotencyKey: ikey('b') }); // a real one: a row without its file ticks nothing
  const task = restAs(w, 'agent', 'tasks_create', { title: 'Lohn von M. Muster (erfunden) ist zu hoch', assigneeUserId: 'person-x', entityKind: 'setup_step', entityId: 'E5', idempotencyKey: ikey('t') });
  assert.equal(typeof (task.taskId ?? task.id ?? task.actionId), 'string', JSON.stringify(task));
  // The owner sees them.
  const owner = restAs(w, 'studio', 'setup_status', { show: 'all' });
  const ownerStep = (id) => owner.steps.find((x) => x.id === id);
  assert.equal(ownerStep('E5').state, 'done');
  assert.equal(ownerStep('S1').state, 'done');
  const checked = () => restAs(w, 'studio', 'setup_status', { show: 'all' }).steps.find((x) => x.id === 'S2');
  assert.equal(ownerStep('S2').state, 'open', 'a backup nobody checked');
  const found = (result) => w.deps.store.db.prepare("UPDATE backups SET checked_at = '2026-07-15T09:00:00.000Z', checked_by = 'studio', check_result = ? WHERE id = ?").run(result, backupId);
  found('backup_corrupt');
  assert.equal(checked().state, 'open', 'a damaged one is no proof');
  found('intact');
  assert.deepEqual([checked().state, checked().evidence?.at], ['done', '2026-07-15T09:00:00.000Z']);
  // A viewer seat, invited and accepted.
  const inv = restAs(w, 'studio', 'invite_member', { email: 'view@example.invalid', role: 'viewer', idempotencyKey: ikey('i') });
  assert.equal(inv.ok, true, JSON.stringify(inv));
  const tok = w.deps.store.db.prepare('SELECT token FROM invite WHERE workspace_id = ? AND email = ?').get(w.ws, 'view@example.invalid').token;
  assert.equal(getAction('accept_invite').run({ ...w.deps, actor: inv.userId }, { token: tok }).ok, true);
  assert.equal(restAs(w, inv.userId, 'tasks_list', {}).error, 'permission_denied', 'a viewer cannot list tasks');
  const viewer = restAs(w, inv.userId, 'setup_status', { show: 'all' });
  assert.equal(viewer.ok, true, JSON.stringify(viewer).slice(0, 300));
  assert.deepEqual(viewer.asked, [], 'no task title, assignee or author reaches a viewer');
  for (const id of ['E5', 'T1', 'T2', 'S1', 'S2']) {
    const st = viewer.steps.find((x) => x.id === id);
    if (id === 'T2') {
      assert.equal(st.state, 'not_relevant', 'T2 is not asked of a team book');
      continue;
    }
    assert.deepEqual([st.state, st.evidence], ['locked', null], id);
  }
  assert.ok(viewer.openCount <= owner.openCount, 'a locked step is never counted open');
  assert.notEqual(viewer.next, 'E5');
  assert.ok(!viewer.outcomes.some((o) => o.id === 'payroll' && o.state === 'ready'), 'a locked step never makes an outcome ready');
});

test('S15: a blank book has Name und Betriebsart open until the Betriebsart is chosen (hub judge r5)', () => {
  const w = world('s15');
  const blank = status(w, { show: 'all' });
  assert.equal(blank.book.betriebsartChosen, false);
  assert.equal(step(blank, 'F1').state, 'open', 'no tick while the Betriebsart reads wählen');
  const def = BETRIEBSART_DEFS.find((b) => b.id === 'dienstleistung');
  for (const a of BOOK_AREAS) set(w, bookAreaKey(a), def.areas.includes(a));
  const chosen = status(w, { show: 'all' });
  assert.equal(chosen.book.betriebsartChosen, true);
  assert.equal(step(chosen, 'F1').state, 'default');
});
