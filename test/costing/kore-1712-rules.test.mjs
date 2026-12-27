// @ts-nocheck
/**
 * D285 point 2 and D283 point 5 (17.12.2026): the Kostenrechnung rules and reports, each test written to fail on the
 * code before the fix.
 *   F8 ks-delete-guard      delete checks every use in THIS company; another company's cost centre is not_found.
 *   F7 ks-archive-check     archive lists the master data that still names it, and can move it to a replacement.
 *   wo-report-pl            the Erfolgsrechnung per cost centre, tied to the filed Erfolgsrechnung.
 *   wo-register-cc          a Kasse's cost centre is the default of its entries (cash.register_cc_default).
 *   ks-archived-post        costing.archived_posting=refuse refuses a new posting on an archived cost centre.
 *   rg-engine               costing.account_switch=everywhere holds the account's cost-centre switch in the engine.
 *   wo-project-cc           billing.project_cost_centre=on: a bill for a project takes the project's cost centre.
 *   ko-bill                 reclassify_vendor_bill moves a multi-line bill.
 *   wo-bill-project         a project named on a bill LINE is the project's cost; a credit note reduces it.
 *   wo-doc-project          billing.document_project=on names the project on the hours invoice.
 *   wo-bilanz-ic            OR Art. 959a Abs. 4: marked accounts shown as their own positions on the Bilanz.
 * Every setting defaults to today's behaviour, and the default is asserted too.
 * Fixtures are synthetic by construction: every name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world(name = 'Kostenrechnung Beispiel GmbH', key = 'kr-ws', shared = undefined) {
  // A second company shares the first one's store and id sequence, so its ids never collide with the first one's.
  const deps = shared ?? freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, name, key);
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  call('vat_seed_defaults', {});
  call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  const cc = (code) => {
    const r = call('create_cost_center', { code, name: `Kostenstelle ${code}`, idempotencyKey: `cc-${code}` });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.costCenterId;
  };
  const vendor = () => {
    const v = call('create_contact', { partyRole: 'vendor', name: 'Muster Lieferant AG', idempotencyKey: 'kr-v' });
    assert.equal(v.ok, true, JSON.stringify(v));
    return v.contact.id;
  };
  const set = (key, value) => {
    const r = call('settings_set', { key, value, idempotencyKey: `set-${key}-${value}` });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  const db = deps.store.db;
  const customer = () => {
    const c = call('create_contact', { partyRole: 'customer', name: 'Kundin AG', address: { street: 'Musterstrasse', houseNo: '5', zip: '3000', city: 'Bern', country: 'CH' }, idempotencyKey: 'kr-cust' });
    assert.equal(c.ok, true, JSON.stringify(c));
    return c.contact.id;
  };
  const project = (name, extra = {}) => {
    const p = call('project_create', { name, contactId: customer(), idempotencyKey: `kr-p-${name}`, ...extra });
    assert.equal(p.ok, true, JSON.stringify(p));
    return p.project.id;
  };
  return { deps, workspaceId, accId, call, cc, vendor, set, db, customer, project };
}

const second = (w) => world('Andere Firma AG', 'kr-ws2', w.deps);

const allowCc = (w, number) => {
  const r = w.call('update_account', { accountId: w.accId(number), costCenterAllowed: true });
  assert.equal(r.ok, true, JSON.stringify(r));
};

const manual = (w, key, lines, extra = {}) => w.call('post_entry', { date: '2026-07-05', description: 'Testbuchung', source: 'manual', idempotencyKey: key, lines, ...extra });

const netByCc = (w, entryId, number) =>
  w.db
    .prepare(
      `SELECT l.cost_center_id AS cc, SUM(l.debit_minor - l.credit_minor) AS net FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = ? JOIN account a ON a.id = l.account_id
        WHERE l.entry_id = ? AND a.number = ? GROUP BY l.cost_center_id HAVING net <> 0 ORDER BY l.cost_center_id`,
    )
    .all(w.workspaceId, entryId, number)
    .map((r) => [r.cc, r.net]);

// ---------------------------------------------------------------------------------------------- F8 and F7

test('F8 ks-delete-guard: a cost centre a project names is not deleted; another company cost centre is not_found', () => {
  const w = world();
  const a = w.cc('A');
  w.project('Umbau', { costCenterId: a });
  const del = w.call('delete_cost_center', { costCenterId: a });
  assert.equal(del.ok, false);
  assert.equal(del.error, 'cost_center_in_use');
  assert.deepEqual(del.uses, [{ table: 'project', column: 'cost_center_id', count: 1 }]);
  const listed = w.call('list_cost_centers', {});
  assert.equal(listed.costCenters.find((c) => c.id === a).inUse, true, 'the list says it is in use, so the Studio offers Archive');
  assert.notEqual(w.db.prepare('SELECT 1 FROM cost_center WHERE id = ?').get(a), undefined, 'the row is still there');

  // §H-TENANT: another company's cost centre is not found, and stays.
  const other = second(w);
  const foreign = other.cc('X');
  const cross = w.call('delete_cost_center', { costCenterId: foreign });
  assert.equal(cross.ok, false);
  assert.equal(cross.error, 'not_found');
  assert.notEqual(other.db.prepare('SELECT 1 FROM cost_center WHERE id = ?').get(foreign), undefined);

  // A cost centre nothing names is deleted.
  const b = w.cc('B');
  assert.equal(w.call('delete_cost_center', { costCenterId: b }).ok, true);
});

test('F8: a cost centre named only on a bill line split is in use', () => {
  const w = world();
  const a = w.cc('A');
  const b = w.cc('B');
  w.set('bills.line_split', 'on');
  const vendorId = w.vendor();
  const draft = w.call('create_vendor_bill', {
    vendorId,
    billDate: '2026-07-01',
    lines: [{ text: 'Reinigung', amountMinor: 100000, taxCode: 'none', accountId: w.accId('6500'), splits: [{ costCenterId: a, percent: 50 }, { costCenterId: b, percent: 50 }] }],
    idempotencyKey: 'kr-split-draft',
  });
  assert.equal(draft.ok, true, JSON.stringify(draft));
  const del = w.call('delete_cost_center', { costCenterId: b });
  assert.equal(del.error, 'cost_center_in_use', JSON.stringify(del));
  assert.deepEqual(del.uses, [{ table: 'vendor_bill_line', column: 'splits_json', count: 1 }]);
});

test('F7 ks-archive-check: archiving lists what still names it; replaceWithCostCenterId moves it in the same step', () => {
  const w = world();
  const a = w.cc('A');
  const b = w.cc('B');
  const c = w.cc('C');
  const p = { project: { id: w.project('Umbau', { costCenterId: a }) } };
  const archived = w.call('archive_cost_center', { costCenterId: a });
  assert.equal(archived.ok, true, JSON.stringify(archived));
  assert.deepEqual(archived.stillNamedBy, [{ kind: 'project', count: 1 }]);
  assert.deepEqual(archived.warnings, ['cost_center_still_named']);
  assert.equal(w.call('unarchive_cost_center', { costCenterId: a }).ok, true);

  const replaced = w.call('archive_cost_center', { costCenterId: a, replaceWithCostCenterId: b });
  assert.equal(replaced.ok, true, JSON.stringify(replaced));
  assert.deepEqual(replaced.moved, [{ kind: 'project', count: 1 }]);
  assert.deepEqual(replaced.stillNamedBy, []);
  assert.equal(w.db.prepare('SELECT cost_center_id AS cc FROM project WHERE id = ?').get(p.project.id).cc, b);

  // An archived replacement, itself, or another company's id are refused, and nothing moves.
  assert.equal(w.call('archive_cost_center', { costCenterId: b, replaceWithCostCenterId: a }).ok, false, 'archived replacement');
  assert.equal(w.call('archive_cost_center', { costCenterId: b, replaceWithCostCenterId: b }).ok, false, 'itself');
  const other = second(w);
  const foreign = other.cc('X');
  assert.equal(w.call('archive_cost_center', { costCenterId: b, replaceWithCostCenterId: foreign }).error, 'not_found');
  assert.equal(w.call('archive_cost_center', { costCenterId: foreign }).error, 'not_found');
  assert.equal(other.db.prepare('SELECT archived FROM cost_center WHERE id = ?').get(foreign).archived, 0);
  assert.equal(w.db.prepare('SELECT cost_center_id AS cc FROM project WHERE id = ?').get(p.project.id).cc, b);
  void c;
});

// ---------------------------------------------------------------------------------------------- report

test('wo-report-pl: the Erfolgsrechnung per cost centre has a column per cost centre and ties to the filed result', () => {
  const w = world();
  const a = w.cc('A');
  const b = w.cc('B');
  allowCc(w, '6500');
  allowCc(w, '3400');
  assert.equal(manual(w, 'r1', [{ account: w.accId('6500'), debit: 30000, costCenter: a }, { account: w.accId('1000'), credit: 30000 }]).ok, true);
  assert.equal(manual(w, 'r2', [{ account: w.accId('6500'), debit: 12000, costCenter: b }, { account: w.accId('1000'), credit: 12000 }]).ok, true);
  assert.equal(manual(w, 'r3', [{ account: w.accId('1000'), debit: 50000 }, { account: w.accId('3400'), credit: 50000, costCenter: a }]).ok, true);
  assert.equal(manual(w, 'r4', [{ account: w.accId('6500'), debit: 1000 }, { account: w.accId('1000'), credit: 1000 }]).ok, true);

  const rep = w.call('income_statement_by_cost_center', { periodStart: '2026-01-01', periodEnd: '2026-12-31' });
  assert.equal(rep.ok, true, JSON.stringify(rep));
  assert.deepEqual(rep.columns.map((c) => [c.key, c.resultMinor]), [[a, 20000], [b, -12000], ['none', -1000]]);
  assert.equal(rep.resultMinor, 7000);
  assert.equal(rep.reconciles, true);
  const filed = w.call('income_statement', { periodStart: '2026-01-01', periodEnd: '2026-12-31' });
  assert.equal(filed.reingewinnMinor, rep.resultMinor);

  const one = w.call('income_statement_by_cost_center', { periodStart: '2026-01-01', periodEnd: '2026-12-31', costCenterId: b });
  assert.deepEqual(one.columns.map((c) => [c.key, c.resultMinor]), [[b, -12000]]);
  assert.equal(one.resultMinor, -12000);
  const none = w.call('income_statement_by_cost_center', { periodStart: '2026-01-01', periodEnd: '2026-12-31', costCenterId: 'none' });
  assert.equal(none.resultMinor, -1000);

  const other = second(w);
  const foreign = other.cc('X');
  assert.equal(w.call('income_statement_by_cost_center', { periodStart: '2026-01-01', periodEnd: '2026-12-31', costCenterId: foreign }).error, 'not_found');
  assert.equal(other.call('income_statement_by_cost_center', { periodStart: '2026-01-01', periodEnd: '2026-12-31' }).noActivity, true, 'the other company sees none of these lines');
});

// ---------------------------------------------------------------------------------------------- posting rules

test('wo-register-cc: off by default the Kasse cost centre is not copied; on, it is the default and an explicit choice wins', () => {
  const w = world();
  const filiale = w.cc('F1');
  const other = w.cc('F2');
  allowCc(w, '6500');
  w.set('cash.registers', 'several');
  w.set('cash.register_cost_center', 'optional');
  const reg = w.call('create_cash_register', { name: 'Marktstand', costCenterId: filiale, idempotencyKey: 'kr-reg' });
  assert.equal(reg.ok, true, JSON.stringify(reg));
  const registerId = reg.registerId ?? reg.register?.id;
  const book = (key, extra = {}) =>
    w.call('book_cash_entry', { registerId, direction: 'out', amountMinor: 2000, date: '2026-07-05', counterAccountId: w.accId('6500'), vatCode: 'none', party: 'Bäckerei', purpose: 'Znüni', idempotencyKey: key, ...extra });

  const off = book('kr-c1');
  assert.equal(off.ok, true, JSON.stringify(off));
  assert.deepEqual(netByCc(w, off.entryId, '6500'), [[null, 2000]], 'default off: today, no cost centre unless named');

  w.set('cash.register_cc_default', 'on');
  const on = book('kr-c2');
  assert.equal(on.ok, true, JSON.stringify(on));
  assert.deepEqual(netByCc(w, on.entryId, '6500'), [[filiale, 2000]]);
  const cashLeg = w.db.prepare('SELECT cost_center_id AS cc FROM journal_line WHERE entry_id = ? AND credit_minor > 0').all(on.entryId);
  assert.ok(cashLeg.every((l) => l.cc === null), 'the Kasse line itself carries no cost centre');
  const named = book('kr-c3', { costCenterId: other });
  assert.deepEqual(netByCc(w, named.entryId, '6500'), [[other, 2000]], 'an explicit cost centre wins');
});

test('ks-archived-post: allow by default; refuse refuses a new posting on an archived cost centre, a reversal still mirrors', () => {
  const w = world();
  const a = w.cc('A');
  allowCc(w, '6500');
  const first = manual(w, 'ap-1', [{ account: w.accId('6500'), debit: 5000, costCenter: a }, { account: w.accId('1000'), credit: 5000 }]);
  assert.equal(first.ok, true, JSON.stringify(first));
  w.call('archive_cost_center', { costCenterId: a });
  assert.equal(manual(w, 'ap-2', [{ account: w.accId('6500'), debit: 5000, costCenter: a }, { account: w.accId('1000'), credit: 5000 }]).ok, true, 'default allow: today');

  w.set('costing.archived_posting', 'refuse');
  const refused = manual(w, 'ap-3', [{ account: w.accId('6500'), debit: 5000, costCenter: a }, { account: w.accId('1000'), credit: 5000 }]);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'cost_center_archived');
  const rev = w.call('reverse_entry', { entryId: first.entryId, idempotencyKey: 'ap-rev' });
  assert.equal(rev.ok, true, `a reversal mirrors what it reverses: ${JSON.stringify(rev)}`);
});

test('rg-engine: studio by default; everywhere refuses a cost centre on an account whose switch is off', () => {
  const w = world();
  const a = w.cc('A');
  assert.equal(w.call('update_account', { accountId: w.accId('6500'), costCenterAllowed: false }).ok, true);
  const lines = [{ account: w.accId('6500'), debit: 5000, costCenter: a }, { account: w.accId('1000'), credit: 5000 }];
  assert.equal(manual(w, 'rg-1', lines).ok, true, 'default studio: today, the engine books it');
  w.set('costing.account_switch', 'everywhere');
  const refused = manual(w, 'rg-2', lines);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'cost_center_not_allowed');
  allowCc(w, '6500');
  assert.equal(manual(w, 'rg-3', lines).ok, true, 'with the switch on, it books');
  assert.equal(manual(w, 'rg-4', [{ account: w.accId('1000'), debit: 5000 }, { account: w.accId('1020'), credit: 5000 }]).ok, true, 'a line without a cost centre is not checked');
});

// ---------------------------------------------------------------------------------------------- bills and projects

test('wo-project-cc: off by default a project bill carries no cost centre; on, it takes the project one', () => {
  const w = world();
  const a = w.cc('A');
  const p = { project: { id: w.project('Umbau', { costCenterId: a }) } };
  const vendorId = w.vendor();
  const bill = (key) => w.call('record_expense', { vendorId, billDate: '2026-07-05', amountMinor: 108100, amountIsGross: true, taxCode: 'VST-M', expenseAccountId: w.accId('6500'), projectId: p.project.id, idempotencyKey: key });
  const off = bill('pc-1');
  assert.equal(off.ok, true, JSON.stringify(off));
  assert.deepEqual(netByCc(w, off.entryId, '6500'), [[null, 100000]]);
  w.set('billing.project_cost_centre', 'on');
  const on = bill('pc-2');
  assert.deepEqual(netByCc(w, on.entryId, '6500'), [[a, 100000]]);
  assert.deepEqual(netByCc(w, on.entryId, '2000'), [[null, -108100]], 'never on the Kreditoren line');
});

test('ko-bill: a posted two-line bill moves to another cost centre, every line, and the payable stays', () => {
  const w = world();
  const a = w.cc('A');
  const b = w.cc('B');
  const vendorId = w.vendor();
  const bill = w.call('record_expense', {
    vendorId,
    billDate: '2026-07-01',
    lines: [
      { text: 'Reinigung', amountMinor: 60000, taxCode: 'none', accountId: w.accId('6500'), costCenterId: a },
      { text: 'Miete', amountMinor: 40000, taxCode: 'none', accountId: w.accId('6000'), costCenterId: a },
    ],
    idempotencyKey: 'kb-1',
  });
  assert.equal(bill.ok, true, JSON.stringify(bill));
  const moved = w.call('reclassify_vendor_bill', { vendorBillId: bill.vendorBillId, costCenterId: b, date: '2026-07-10', idempotencyKey: 'kb-r' });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  const net = w.db
    .prepare(
      `SELECT a.number AS n, l.cost_center_id AS cc, SUM(l.debit_minor - l.credit_minor) AS net FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = ? JOIN account a ON a.id = l.account_id
        WHERE e.status = 'posted' GROUP BY a.number, l.cost_center_id HAVING net <> 0 ORDER BY a.number, l.cost_center_id`,
    )
    .all(w.workspaceId)
    .map((r) => [r.n, r.cc, r.net]);
  assert.deepEqual(net, [
    ['2000', null, -100000],
    ['6000', b, 40000],
    ['6500', b, 60000],
  ]);
  const replay = w.call('reclassify_vendor_bill', { vendorBillId: bill.vendorBillId, costCenterId: b, date: '2026-07-10', idempotencyKey: 'kb-r' });
  assert.deepEqual(replay, moved, 'a replay returns the first answer');
});

test('wo-bill-project: a project named on a bill line is its cost, and a credit note on the bill reduces it', () => {
  const w = world();
  const projectId = w.project('Umbau');
  const vendorId = w.vendor();
  const bill = w.call('record_expense', {
    vendorId,
    billDate: '2026-07-01',
    lines: [
      { text: 'Material', amountMinor: 30000, taxCode: 'none', accountId: w.accId('6500'), projectId },
      { text: 'Allgemein', amountMinor: 70000, taxCode: 'none', accountId: w.accId('6500') },
    ],
    idempotencyKey: 'bp-1',
  });
  assert.equal(bill.ok, true, JSON.stringify(bill));
  const pl = w.call('costing_project_pl', { projectId });
  assert.equal(pl.ok, true, JSON.stringify(pl));
  assert.equal(pl.costBreakdown.expensesMinor, 30000, 'only the line that names the project');

  const credit = w.call('create_vendor_credit', { creditDate: '2026-07-10', amountMinor: 10000, correctsBillId: bill.vendorBillId, idempotencyKey: 'bp-c' });
  assert.equal(credit.ok, true, JSON.stringify(credit));
  assert.equal(w.call('post_vendor_credit', { vendorCreditId: credit.vendorCreditId, idempotencyKey: 'bp-cp' }).ok, true);
  const after = w.call('costing_project_pl', { projectId });
  assert.equal(after.costBreakdown.expensesMinor, 27000, 'the credit reduces the project share by the bill key (30%)');
});

// ---------------------------------------------------------------------------------------------- Bilanz

test('wo-bilanz-ic OR Art. 959a Abs. 4: a marked account shows as its own position; auto by default, off hides it', () => {
  const w = world();
  // An invented account for a shareholder loan, then marked: synthetic by construction.
  const acc = w.call('create_account', { number: '2459', name: 'Darlehen Gesellschafterin', type: 'liability', idempotencyKey: 'bs-acc' });
  assert.equal(acc.ok, true, JSON.stringify(acc));
  const accountId = acc.account?.id ?? acc.accountId;
  assert.equal(manual(w, 'bs-1', [{ account: w.accId('1020'), debit: 2500000 }, { account: accountId, credit: 2500000 }]).ok, true);
  const before = w.call('balance_sheet', { asOf: '2026-12-31' });
  const all = (bs) => bs.sections.flatMap((s) => (s.relatedParty ?? []).map((r) => [s.key, r.key, r.balanceMinor]));
  assert.deepEqual(all(before), [], 'no account marked: no new line');

  assert.equal(w.call('update_account', { accountId, relatedParty: 'invented' }).ok, false, 'an unknown kind is refused');
  const marked = w.call('update_account', { accountId, relatedParty: 'owners' });
  assert.equal(marked.ok, true, JSON.stringify(marked));
  const bs = w.call('balance_sheet', { asOf: '2026-12-31' });
  assert.equal(bs.ok, true, JSON.stringify(bs));
  const rows = all(bs);
  assert.equal(rows.length, 1);
  assert.equal(rows[0][1], 'owners');
  assert.equal(rows[0][2], 2500000);
  const section = bs.sections.find((s) => s.key === rows[0][0]);
  assert.equal(section.relatedParty[0].labels.de, 'davon Verbindlichkeiten gegenüber Beteiligten und Organen');
  assert.equal(section.relatedParty[0].cite, 'OR Art. 959a Abs. 4');
  assert.equal(typeof bs.passivenMinor, 'number');
  assert.equal(bs.passivenMinor, before.passivenMinor, 'the foot is unchanged');
  assert.equal(section.subtotalMinor, before.sections.find((s) => s.key === section.key).subtotalMinor, 'the subtotal is unchanged');
  assert.equal(w.call('update_account', { accountId: w.accId('2800'), relatedParty: 'owners' }).ok, false, 'equity is not a receivable or payable (N3)');

  w.set('reports.related_party_positions', 'off');
  assert.deepEqual(all(w.call('balance_sheet', { asOf: '2026-12-31' })), []);

  // §H-TENANT: another company cannot mark this account.
  const other = second(w);
  assert.equal(other.call('update_account', { accountId, relatedParty: 'participations' }).ok, false);
  assert.equal(w.db.prepare('SELECT related_party FROM account WHERE id = ?').get(accountId).related_party, 'owners');
});

// ---------------------------------------------------------------------------------------------- the hours invoice

test('wo-doc-project: off by default the hours invoice note is as today; on, it names the project', () => {
  const w = world();
  w.call('set_creditor_profile', {
    creditorName: 'Kostenrechnung Beispiel GmbH',
    address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' },
    qrIban: 'CH4431999123000889012',
  });
  const contact = w.call('create_contact', { partyRole: 'customer', name: 'Kundin AG', address: { street: 'Musterstrasse', houseNo: '5', zip: '3000', city: 'Bern', country: 'CH' }, idempotencyKey: 'dp-c' });
  const p = w.call('project_create', { name: 'Relaunch', contactId: contact.contact.id, idempotencyKey: 'dp-p' });
  w.call('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01', idempotencyKey: 'dp-r' });
  const log = (k, day) => w.call('time_log', { userId: 'user-a', projectId: p.project.id, startedAt: `2026-07-0${day}T08:00:00.000Z`, minutes: 60, idempotencyKey: k });
  log('dp-t1', 1);
  log('dp-t2', 2);
  const sub = w.call('time_submit', { period: '2026-07', idempotencyKey: 'dp-sub' });
  w.call('time_approve', { entryIds: sub.entryIds, idempotencyKey: 'dp-app' });
  const ids = w.db.prepare('SELECT id FROM time_entry WHERE workspace_id = ? ORDER BY started_at').all(w.workspaceId).map((r) => r.id);
  const gen = (k, entry) => w.call('billing_generate_invoice', { contactId: contact.contact.id, timeEntryIds: [entry], idempotencyKey: k });
  const off = gen('dp-g1', ids[0]);
  assert.equal(off.ok, true, JSON.stringify(off));
  const note = (id) => w.db.prepare('SELECT notes FROM document WHERE workspace_id = ? AND id = ?').get(w.workspaceId, id).notes;
  assert.equal(note(off.invoiceId), 'Zeitabrechnung');
  w.set('billing.document_project', 'on');
  const on = gen('dp-g2', ids[1]);
  assert.equal(on.ok, true, JSON.stringify(on));
  assert.equal(note(on.invoiceId), 'Zeitabrechnung, Projekt: Relaunch');
});
