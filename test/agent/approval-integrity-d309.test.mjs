// @ts-nocheck
/**
 * D309 (22.12.2026): what books is what the card showed, for a STORED draft or template too.
 *
 * An agent proposes an act on a stored record, changes that record through a verb no dial governs, and a person
 * approves the old card. Critic KR3 round 3 found the shape by reading the source (KR3-R3-1, -2, -3); the runs named
 * MEASURED below were made on `develop` 70a0287b8, before the fix, by this file.
 *
 * MEASURED on develop 70a0287b8 (each approved `ok`, with no `changedSinceProposal` and no refusal):
 *  A approve_vendor_bill, the amount 108.10 to 5'405.00:  6500/410 5000.00, and no pin at all (every edit books)
 *    post_vendor_bill, line 2 to 420 / to account 6700:   6500/420 100.00 / 6700/410 100.00 (the head was pinned)
 *  B run_due_bill_series after the archive:               6000/420 2500.00; a series added since: 9900.00 more
 *    resolve_bill_series_missed after the archive:        6000/420 2500.00, twice
 *  C account_axis_rule_set, the old card approved last:   410 replaces the person's 420, `free` removes their rule
 *  D sell_voucher, UST81 changed from 8.1 to 2.6 %:       3200 48.73, 2200 1.27; post_cash_takings: the same split (the
 *    rate is in the payload) on another code or Ziffer; a Serie on auto-issue: an invoice of CHF 2'052.00, not 2'162.00
 *  E book_cash_entry / import_cash_book after the archive: 420 instead of 410; the Grund moved under `customize` on
 *    auto: 3400 instead of 3200
 *  Step 3: wage_journal_post 9'000.00 instead of 1'000.00 (the saved mapping); asset_private_share_post 3'600.00.
 *
 * Every company, person, amount and key is invented (CHF, Rappen). Money path on ROWS.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { PIN_FOR_VERB, PIN_RECORDS, UNPINNED_COLUMNS } from '../../dist/core/agent/index.js';
import { mintWorkspace } from '../api/support.mjs';
import { SCENARIOS, fixture } from '../api/conformance-contract.mjs';
import { importLines, world as bankWorld } from '../banking/bank-inbox-support.mjs';

const STALE = 'vorschlag_stale';
const ok = (r, what = 'call') => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
};
const rows = (db) => db.prepare('SELECT (SELECT COUNT(*) FROM journal_entry) + (SELECT COUNT(*) FROM journal_line) AS n').get().n;

/** A book with the Studio person S, the agent A (over REST) and two cost centres, X (410) and Y (420). */
function book(fx = fixture()) {
  const db = fx.deps.store.db;
  const S = (verb, input = {}) => getAction(verb).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input });
  const A = (verb, input = {}) => handleRest(verb, { workspaceId: fx.workspaceId, ...input }, { ...fx.deps, actor: 'agent' }).body;
  let n = 0;
  const key = () => `d309-${(n += 1)}`;
  const acc = fx.accId;
  let ccs;
  const cc = (code) => {
    ccs ??= Object.fromEntries(['410', '420'].map((c) => [c, ok(S('create_cost_center', { code: c, name: `Kostenstelle ${c}`, idempotencyKey: key() })).costCenterId]));
    return ccs[code];
  };
  const ccName = (id) => (id === null ? 'ohne' : (Object.entries(ccs ?? {}).find(([, v]) => v === id)?.[0] ?? id));
  const set = (k, value) => ok(S('settings_set', { key: k, value, idempotencyKey: key() }), k);
  const contact = (partyRole = 'customer') => ok(S('create_contact', { partyRole, name: `Synthetica ${key()}`, idempotencyKey: key() })).contact.id;
  /** The agent proposes; the call must wait for a person. */
  const drafted = (verb, input) => {
    const d = A(verb, { ...input, idempotencyKey: input.idempotencyKey ?? key() });
    assert.equal(d.drafted, true, `${verb}: ${JSON.stringify(d).slice(0, 600)}`);
    return d.actionId;
  };
  /** The agent changes something at once: no Vorschlag of its own. */
  const free = (verb, input) => {
    const props = getAction(verb).inputSchema.properties;
    const r = ok(A(verb, { ...input, ...(props.idempotencyKey !== undefined && input.idempotencyKey === undefined ? { idempotencyKey: key() } : {}) }), `the agent's ${verb}`);
    assert.equal(r.drafted, undefined, `${verb} runs at once, with no Vorschlag of its own`);
    return r;
  };
  const changed = (actionId) => ok(S('list_drafted_actions', { status: 'pending' })).actions.find((a) => a.actionId === actionId)?.changedSinceProposal;
  /** Approve; the refusal, or what the new entries booked on income and expense accounts (`6500/410 100.00`). */
  const approve = (actionId, types = "'income','expense'") => {
    const last = db.prepare('SELECT COALESCE(MAX(rowid), 0) AS r FROM journal_line').get().r;
    const before = rows(db);
    const r = getAction('approve_drafted_action').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, actionId });
    if (r.ok !== true) {
      assert.equal(rows(db), before, 'a refused approval writes no journal row');
      return r.error;
    }
    const booked = db
      .prepare(
        "SELECT a.number AS n, l.cost_center_id AS cc, l.tax_code AS t, l.debit_minor + l.credit_minor AS m FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.rowid > ? AND a.type IN (@TYPES) ORDER BY l.rowid".replace('@TYPES', types),
      )
      .all(last)
      .map((x) => `${x.n}/${ccName(x.cc)} ${(x.m / 100).toFixed(2)}${types !== "'income','expense'" && x.t !== null ? ` ${x.t}` : ''}`)
      .join(', ');
    return booked === '' ? 'executed' : `booked ${booked}`;
  };
  return { fx, db, S, A, key, acc, cc, set, contact, drafted, free, changed, approve };
}

// --- A, B, C: the critic's probes -----------------------------------------------------------------------

const vat = (w) => {
  w.S('vat_seed_defaults', {});
  w.S('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  // The probes change a code to a rate its box does not have, on purpose (US-A05.10 would refuse it).
  ok(w.S('settings_set', { key: 'vat.code_check', value: 'accept', idempotencyKey: w.key() }));
};
/** A code of the company's own at 8.1 % (a statutory one keeps its rate), and the agent's free change of it to 2.6 %. */
const ownCode = (w) => {
  vat(w);
  ok(w.S('update_company_profile', { mwstNo: 'CHE-116.281.710 MWST' }));
  w.db.prepare('UPDATE workspace SET vat_registered = 1 WHERE id = ?').run(w.fx.workspaceId);
  w.free('vat_code_upsert', { ifExists: 'replace', ...codeAt(w, 810) });
  return 'VXX';
};
const codeAt = (w, rateBp) => {
  const m = w.db.prepare("SELECT kind, esa_form_line AS formLine FROM tax_code WHERE workspace_id = ? AND code = 'VST-M'").get(w.fx.workspaceId);
  return { code: 'VXX', kind: m.kind, formLine: m.formLine, rateBp, label: 'Vorsteuer eigene' };
};
const rerate = (w) => w.free('vat_code_upsert', { ifExists: 'replace', ...codeAt(w, 260) });
/** The agent's change of a code that a recurring booking uses waits for a person itself, so there a person makes it. */
const rerateByPerson = (w) => ok(w.S('vat_code_upsert', { ifExists: 'replace', ...codeAt(w, 260), idempotencyKey: w.key() }));
/** A bill is approved by another person than its drafter, so for approve_vendor_bill the agent drafts it. */
const billOf = (w, verb, before) => {
  vat(w);
  const by = verb === 'approve_vendor_bill' ? w.A : w.S;
  return ok(by('create_vendor_bill', { vendorId: w.contact('vendor'), billDate: '2026-07-01', dueDate: '2026-07-31', ...before, idempotencyKey: w.key() })).vendorBillId;
};
const line = (w, number, code) => ({ text: 'Papier', amountMinor: 10810, taxCode: 'VST-M', accountId: w.acc(number), costCenterId: w.cc(code) });
const head = (w) => ({ amountMinor: 10810, taxCode: 'VST-M', expenseAccountId: w.acc('6500'), costCenterId: w.cc('410') });
const twoLines = (w) => ({ lines: [line(w, '6500', '410'), line(w, '6500', '410')] });

/** What the agent changes on the draft bill after proposing: [name, the bill before, the edit]. */
const BILL_EDITS = [
  ['the amount, CHF 108.10 to 5405.00', head, () => ({ amountMinor: 540500 })],
  ['the account', head, (w) => ({ expenseAccountId: w.acc('6700') })],
  ['the cost centre', head, (w) => ({ costCenterId: w.cc('420') })],
  ['the supplier', head, (w) => ({ vendorId: w.contact('vendor') })],
  ['the bill date', head, () => ({ billDate: '2026-08-01' })],
  ['the due date', head, () => ({ dueDate: '2026-09-30' })],
  ['the received date', head, () => ({ receivedDate: '2026-07-20' })],
  ['the VAT code', head, () => ({ taxCode: 'VST-I' })],
  ['the invoice number', head, () => ({ vendorReference: 'RE-99' })],
  ['the payment message', head, () => ({ paymentMessage: 'Bitte an Kasse 2' })],
  ['the title', head, () => ({ title: 'Anderer Titel' })],
  ['the note', head, () => ({ note: 'Andere Notiz' })],
  ['the cost centre of line 2', twoLines, (w) => ({ lines: [line(w, '6500', '410'), line(w, '6500', '420')] })],
  ['the account of line 2', twoLines, (w) => ({ lines: [line(w, '6500', '410'), line(w, '6700', '410')] })],
  ['the text of line 2', twoLines, (w) => ({ lines: [line(w, '6500', '410'), { ...line(w, '6500', '410'), text: 'Beratung' }] })],
  ['the amounts of the lines, the total unchanged', twoLines, (w) => ({ lines: [{ ...line(w, '6500', '410'), amountMinor: 5405 }, { ...line(w, '6500', '410'), amountMinor: 16215 }] })],
];


for (const verb of ['post_vendor_bill', 'approve_vendor_bill']) {
  for (const [what, before, after] of BILL_EDITS) {
    test(`D309 A: the agent proposes ${verb}, then edits ${what}: the card says so and the approval books nothing`, () => {
      const w = book();
      const vendorBillId = billOf(w, verb, before(w));
      const v = w.drafted(verb, { vendorBillId });
      const untouched = w.changed(v);
      w.free('update_vendor_bill_draft', { vendorBillId, ...after(w) });
      const said = w.changed(v);
      assert.equal(w.approve(v), STALE);
      assert.deepEqual([untouched, said], [false, true], 'the card says that the bill changed, and only once it did');
      assert.equal(w.db.prepare('SELECT status FROM vendor_bill WHERE id = ?').get(vendorBillId).status, 'draft');
    });
  }
  for (const [what, before] of [['a head only', head], ['two lines', twoLines]]) {
    test(`D309 A: an untouched draft with ${what} is approved as before, and an edit that changes nothing does not count (${verb})`, () => {
      const w = book();
      const input = before(w);
      const vendorBillId = billOf(w, verb, input);
      const v = w.drafted(verb, { vendorBillId });
      w.free('update_vendor_bill_draft', { vendorBillId, ...(input.lines === undefined ? { amountMinor: 10810 } : { lines: input.lines }) });
      assert.equal(w.changed(v), false);
      assert.equal(w.approve(v), input.lines === undefined ? 'booked 6500/410 100.00' : 'booked 6500/410 100.00, 6500/410 100.00');
    });
  }
}

test('D309 A: the person\'s own edit of the draft makes the old card ask again too', () => {
  const w = book();
  const vendorBillId = billOf(w, 'post_vendor_bill', head(w));
  const v = w.drafted('post_vendor_bill', { vendorBillId });
  ok(w.S('update_vendor_bill_draft', { vendorBillId, amountMinor: 540500, idempotencyKey: w.key() }));
  assert.equal(w.approve(v), STALE);
});

test('D309 A: every column of a bill, its lines and its retention is in the pin, or named with the reason it is not', () => {
  const w = book();
  const spec = PIN_RECORDS.vendor_bill_draft;
  const pinned = Object.fromEntries([[spec.table, spec.columns], ...spec.children.map((c) => [c.table, c.columns])]);
  const left = Object.entries(pinned).flatMap(([table, columns]) =>
    w.db
      .prepare('SELECT name FROM pragma_table_info(?)')
      .all(table)
      .map((c) => c.name)
      .filter((c) => !columns.includes(c) && !['id', 'workspace_id', 'vendor_bill_id', 'created_by', 'created_at'].includes(c) && UNPINNED_COLUMNS[table]?.[c] === undefined)
      .map((c) => `${table}.${c}`),
  );
  assert.deepEqual(left, []);
  for (const verb of ['post_vendor_bill', 'approve_vendor_bill']) assert.deepEqual(PIN_FOR_VERB[verb].map((f) => f.record), ['vendor_bill_draft', 'prepayment_apply_settings']);
});

test('D309 A: the rate of a line\'s code changed after the proposal books nothing', () => {
  const w = book();
  const taxCode = ownCode(w);
  const vendorBillId = billOf(w, 'approve_vendor_bill', { lines: [line(w, '6500', '410'), { ...line(w, '6500', '410'), taxCode }] });
  const v = w.drafted('approve_vendor_bill', { vendorBillId });
  rerate(w);
  assert.equal(w.approve(v), STALE);
});

test('D309 (§H-TENANT): a bill of another workspace neither changes the pin nor is read by it', () => {
  const w = book();
  const vendorBillId = billOf(w, 'post_vendor_bill', head(w));
  const v = w.drafted('post_vendor_bill', { vendorBillId });
  const other = mintWorkspace(w.fx.deps, 'Andere Beispiel GmbH', 'ws-other').workspaceId;
  // The other book edits a row that names the same bill id: the pin of this book reads its own rows only.
  w.db.pragma('foreign_keys = OFF');
  w.db.prepare("INSERT INTO bill_retention (id, workspace_id, vendor_bill_id, amount_minor, rate_bp, created_by, created_at) VALUES ('ret_other', ?, ?, 500, NULL, 'studio', '2026-07-01T00:00:00Z')").run(other, vendorBillId);
  assert.equal(w.changed(v), false);
  assert.equal(w.approve(v), 'booked 6500/410 100.00');
});

test('D309: a card drafted before its verb was pinned (no pin stored) asks once more; one for a verb that needs none does not', () => {
  const w = book();
  const vendorBillId = billOf(w, 'approve_vendor_bill', head(w));
  const old = w.drafted('approve_vendor_bill', { vendorBillId });
  const none = w.drafted('post_entry', { date: '2026-07-05', source: 'manual', description: 'Papier', lines: [{ account: w.acc('6500'), debit: 4200 }, { account: w.acc('1020'), credit: 4200 }] });
  w.db.prepare('UPDATE agent_action SET pin_digest = NULL, pin_json = NULL').run();
  assert.deepEqual([w.changed(old), w.changed(none)], [true, undefined]);
  assert.equal(w.approve(old), STALE);
  assert.equal(w.approve(none), 'booked 6500/ohne 42.00');
  assert.equal(w.approve(w.drafted('approve_vendor_bill', { vendorBillId })), 'booked 6500/410 100.00');
});

// --- B: a recurring bill ----------------------------------------------------------------------------------

const seriesInput = (w, over = {}) => ({ vendorId: w.contact('vendor'), title: 'Miete', amountMinor: 250000, taxCode: 'none', expenseAccountId: w.acc('6000'), cadence: 'monthly', startDate: '2026-07-01', costCenterId: w.cc('410'), ...over, idempotencyKey: w.key() });
const seriesOf = (w, over) => ok(w.S('create_bill_series', seriesInput(w, over))).billSeriesId;
const SERIES_CHANGES = {
  'archives its cost centre with a replacement': (w) => w.free('archive_cost_center', { costCenterId: w.cc('410'), replaceWithCostCenterId: w.cc('420') }),
  // US-A17.20 (25.12.2026): the agent only proposes a series now, so it is a person who adds one meanwhile.
  'has a person add another series': (w) => seriesOf(w, { title: 'Leasing', amountMinor: 990000 }),
  'pauses it': (w, id) => w.free('pause_bill_series', { billSeriesId: id, pause: true }),
  // A17 US-A17.20: how many a run makes, and whether it posts them, are part of what was approved.
  'has a person lift the limit': (w) => w.set('bills.recurring_backlog_limit', 0),
  'has a person change the mode': (w) => w.set('bills.recurring_mode', 'draft'),
};
for (const [what, change] of Object.entries(SERIES_CHANGES)) {
  test(`D309 B: the agent proposes run_due_bill_series (it posts), then ${what}: the approval books nothing`, () => {
    const w = book();
    w.set('bills.recurring_mode', 'post');
    const id = seriesOf(w);
    const v = w.drafted('run_due_bill_series', {});
    change(w, id);
    assert.equal(w.approve(v), STALE);
  });
}
test('D309 B: the rate of the series\' code changed after the proposal books nothing', () => {
  const w = book();
  const taxCode = ownCode(w);
  w.set('bills.recurring_mode', 'post');
  seriesOf(w, { taxCode });
  const v = w.drafted('run_due_bill_series', {});
  rerateByPerson(w);
  assert.equal(w.approve(v), STALE);
});
test('D309 B: an untouched run books as before', () => {
  const w = book();
  w.set('bills.recurring_mode', 'post');
  seriesOf(w);
  assert.equal(w.approve(w.drafted('run_due_bill_series', {})), 'booked 6000/410 2500.00');
});
/** A series whose May and June fell into a pause. */
const missed = (w) => {
  w.set('bills.recurring_mode', 'post');
  const id = seriesOf(w, { startDate: '2026-04-01' });
  w.db.prepare("UPDATE bill_series SET paused_from = '2026-04-15', resumed_on = '2026-06-15' WHERE id = ?").run(id);
  return id;
};
test('D309 B: the agent proposes resolve_bill_series_missed, then archives the cost centre with a replacement: nothing is booked', () => {
  const w = book();
  const v = w.drafted('resolve_bill_series_missed', { billSeriesId: missed(w), decision: 'draft' });
  w.free('archive_cost_center', { costCenterId: w.cc('410'), replaceWithCostCenterId: w.cc('420') });
  assert.equal(w.approve(v), STALE);
});
test('D309 B: untouched, the missed periods are booked as before, whatever happens to another series', () => {
  const w = book();
  const v = w.drafted('resolve_bill_series_missed', { billSeriesId: missed(w), decision: 'draft' });
  seriesOf(w, { title: 'Leasing' });
  assert.equal(w.approve(v), 'booked 6000/410 2500.00, 6000/410 2500.00');
});

// --- C: an old proposal and a newer value -------------------------------------------------------------------

const ruleOf = (w, number) => w.db.prepare('SELECT cost_center_rule AS rule, cost_center_fixed_id AS cc FROM account WHERE id = ?').get(w.acc(number));
test('D309 C: an old account_axis_rule_set never overwrites the rule a person set since', () => {
  const w = book();
  w.set('costing.account_rules', 'on');
  const v = w.drafted('account_axis_rule_set', { accountId: w.acc('6500'), rule: 'fixed', costCenterId: w.cc('410') });
  const freed = w.drafted('account_axis_rule_set', { accountId: w.acc('6570'), rule: 'free' });
  for (const n of ['6500', '6570']) ok(w.S('account_axis_rule_set', { accountId: w.acc(n), rule: 'fixed', costCenterId: w.cc('420') }));
  const got = [w.approve(v), w.approve(freed)];
  assert.deepEqual([got, ruleOf(w, '6500'), ruleOf(w, '6570')], [[STALE, STALE], { rule: 'fixed', cc: w.cc('420') }, { rule: 'fixed', cc: w.cc('420') }]);
});
test('D309 C: sibling proposals for other accounts stay approvable, and one for an untouched account runs', () => {
  const w = book();
  w.set('costing.account_rules', 'on');
  const [a, b] = ['6500', '6570'].map((n) => w.drafted('account_axis_rule_set', { accountId: w.acc(n), rule: 'fixed', costCenterId: w.cc('410') }));
  assert.deepEqual([w.approve(a), w.changed(b), w.approve(b)], ['executed', false, 'executed']);
  assert.deepEqual(ruleOf(w, '6570'), { rule: 'fixed', cc: w.cc('410') });
});

// --- step 3: every other governed act on a stored draft or template ----------------------------------------------

const one = (w, sql, ...p) => w.db.prepare(sql).get(...p);
const DOC_LINES = { lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 9999900 }] };
const ALL = "'income','expense','asset','liability'";
const move410 = (w) => w.free('archive_cost_center', { costCenterId: w.cc('410'), replaceWithCostCenterId: w.cc('420') });
function claimEdit(w, i, patch) {
  const l = one(w, 'SELECT * FROM expense_line WHERE claim_id = ?', i.claimId);
  w.free('expense_claim_return', { claimId: i.claimId, reason: 'nochmals' });
  w.free('expense_line_upsert', { claimId: i.claimId, line: { lineId: l.id, expenseDate: l.expense_date, category: l.category, amountMinor: l.amount_minor, ...patch } });
  w.free('expense_claim_submit', { claimId: i.claimId });
}
const wageFile = (w, i) => {
  const { lines: _lines, ...rest } = i;
  const csv = 'Konto,Soll,Haben,SollNeu,HabenNeu\n5000,100000,0,900000,0\n2260,0,100000,0,900000\n';
  const file = ok(w.S('wage_file_upload', { contentBase64: Buffer.from(csv).toString('base64'), filename: 'lohn.csv', idempotencyKey: w.key() }));
  const m = ok(w.S('payroll_mapping_save', { name: 'Lohnprogramm Beispiel', columnMap: { account_number: 'Konto', debit_rappen: 'Soll', credit_rappen: 'Haben' }, idempotencyKey: w.key() }));
  return { ...rest, fileRef: file.fileRef, mappingId: m.mappingId };
};
const projectBill = (w, i) => {
  w.set('billing.project_cost_centre', 'on');
  const p = ok(w.S('project_create', { name: 'Umbau', contactId: w.contact(), costCenterId: w.cc('410'), idempotencyKey: w.key() }));
  return { ...i, projectId: p.project?.id ?? p.projectId };
};
const kasse = (w, i) => {
  // The first entry lays the default Kasse; it names no cost centre yet.
  ok(w.S('book_cash_entry', { ...i, idempotencyKey: w.key() }));
  w.set('cash.register_cc_default', 'on');
  w.db.prepare('UPDATE cash_register SET cost_center_id = ? WHERE workspace_id = ?').run(w.cc('410'), w.fx.workspaceId);
  return i;
};
/** The book charges VAT, no posted line names a code yet (a named one is frozen), and the agent changes the code `c`. */
const taxed = (w) => {
  vat(w);
  ok(w.S('update_company_profile', { mwstNo: 'CHE-116.281.710 MWST' }));
  w.db.prepare('UPDATE workspace SET vat_registered = 1 WHERE id = ?').run(w.fx.workspaceId);
};
const recode = (c, patch, who = 'agent') => (w) => {
  const m = one(w, 'SELECT kind, rate_bp AS rateBp, esa_form_line AS formLine FROM tax_code WHERE code = ?', c);
  const change = { ifExists: 'replace', code: c, label: c, ...m, ...patch };
  if (who === 'person') ok(w.S('vat_code_upsert', { ...change, idempotencyKey: w.key() }));
  else w.free('vat_code_upsert', change);
};
const ready = (over = {}) => (w, i) => {
  taxed(w);
  return { ...i, ...over };
};
/**
 * The company lets the agent shape fields, templates and Gründe alone (`customize` on auto) and keeps the act on ask: an
 * edit governed under another family than the act is then free for the agent, so it vouches for nothing.
 */
const customizeAuto = (w) => ok(w.S('set_agent_dial', { capability: 'customize', level: 'auto', idempotencyKey: w.key() }));
const grund = (w, over = {}) => ({ code: 'postkarten', name: 'Postkarten', direction: 'in', counterAccountNumber: '3200', ...over });
const withGrund = (w, i) => {
  customizeAuto(w);
  ok(w.S('set_cash_reason', { ...grund(w), idempotencyKey: w.key() }));
  const { counterAccountId: _c, ...rest } = i;
  return { ...rest, reasonId: 'postkarten' };
};
const withGrundFile = (w, i) => {
  withGrund(w, i);
  return { ...i, content: Buffer.from('Datum;Text;Einnahme;Ausgabe;Grund;Partei\n02.03.2026;Karten;45.00;;Postkarten;Laufkundschaft\n').toString('base64') };
};
const withTemplate = (documentKind) => (w, i) => {
  customizeAuto(w);
  ok(w.S('create_document_template', { documentKind, name: 'Briefpapier', footerI18n: { 'de-CH': 'Danke.' }, languageMode: 'fixed', fixedLocale: 'de-CH', idempotencyKey: w.key() }));
  ok(w.S('set_default_document_template', { documentKind, templateId: one(w, 'SELECT id FROM document_template').id, idempotencyKey: w.key() }));
  return i;
};
const refoot = (w) => w.free('update_document_template', { templateId: one(w, 'SELECT id FROM document_template').id, patch: { footerI18n: { 'de-CH': 'Zahlbar innert 5 Tagen.' } } });
/** name: [the agent's free edit after proposing, what the scenario needs before it]; the verb is the name's first word. */
const STORED = {
  issue_invoice: [(w, i) => w.free('update_document', { documentId: i.invoiceId, patch: DOC_LINES })],
  // A10 D315: `document_edit` is free on a draft; a text, a heading or the title is printed like a line.
  'issue_invoice (a text beside the lines)': [(w, i) => w.free('document_edit', { documentId: i.invoiceId, ops: [{ op: 'part_add', place: 'foot', part: { kind: 'text', body: 'Bitte auf unser neues Konto zahlen.' } }] })],
  'issue_invoice (the title)': [(w, i) => w.free('document_edit', { documentId: i.invoiceId, ops: [{ op: 'set', fields: { title: 'Schlussrechnung' } }] })],
  issue_credit_note: [(w, i) => w.free('update_document', { documentId: i.creditNoteId, patch: { notes: 'Andere Fassung' } })],
  transition_document: [(w, i) => w.free('update_document', { documentId: i.documentId, patch: DOC_LINES })],
  quotes_send: [(w, i) => w.free('quotes_update', { quoteId: i.quoteId, patch: DOC_LINES })],
  po_send: [(w, i) => w.free('po_upsert', { poId: i.poId, note: 'Andere Bestellung' })],
  po_amendment_apply: [(w, i) => w.free('po_amendment_update_lines', { amendmentId: i.amendmentId, changes: [{ op: 'change', poLineId: one(w, 'SELECT id FROM po_line').id, qty: 80, unitPriceRappen: 99000 }] })],
  requisition_approve: [
    (w, i) => {
      w.free('requisition_return', { requisitionId: i.requisitionId, reason: 'nochmals' });
      w.free('requisition_upsert', { id: i.requisitionId, lines: [{ description: 'Schmiermittel', qtyMilli: 90000, estimatedUnitCostRappen: 5000 }] });
      w.free('requisition_submit', { requisitionId: i.requisitionId });
    },
  ],
  goods_receipt_post: [(w, i) => w.free('goods_receipt_upsert_lines', { grId: i.grId, ops: [{ op: 'change', lineId: one(w, 'SELECT id FROM goods_receipt_doc_line WHERE gr_id = ?', i.grId).id, qty: 1 }] })],
  supplier_return_send: [(w, i) => w.free('supplier_return_update', { returnId: i.returnId, note: 'Kiste 9' })],
  supplier_return_agree: [(w, i) => w.free('supplier_return_update', { returnId: i.returnId, note: 'Kiste 9' })],
  'expense_claim_approve (the amount)': [(w, i) => claimEdit(w, i, { amountMinor: 4900 })],
  'expense_claim_approve (who paid)': [
    (w, i) => claimEdit(w, i, { paidBy: 'company' }),
    (w, i) => {
      w.set('spesen.card_paid_by', 'on');
      w.set('spesen.card_account', '2030');
      return i;
    },
  ],
  'expense_claim_approve (the category is pay now)': [
    (w, i) => {
      w.free('expense_category_upsert', { category: { id: 'travel', lohnausweisClass: 'salary' } });
      claimEdit(w, i, {});
    },
  ],
  'generate_pain001 (the payee renamed)': [(w) => w.free('update_contact', { contactId: one(w, 'SELECT contact_id AS id FROM vendor_bill').id, patch: { name: 'Andere Lieferantin AG' } })],
  issue_dunning_run: [(w) => w.free('set_dunning_config', { levels: [1, 2, 3].map((l) => ({ level: l, daysOverdue: l * 10, feeMinor: 0, deadlineDays: 3 })) })],
  stock_stocktake_commit: [
    (w, i) => {
      const r = one(w, 'SELECT item_id, location_id FROM stocktake_line WHERE session_id = ?', i.sessionId);
      w.free('stock_stocktake_count', { sessionId: i.sessionId, itemId: r.item_id, locationId: r.location_id, countedQty: 77 });
    },
  ],
  inventory_stocktake_commit: [
    (w, i) => {
      const r = one(w, 'SELECT item_id, location_id FROM cycle_count_line WHERE session_id = ?', i.sessionId);
      w.free('inventory_stocktake_count', { sessionId: i.sessionId, lines: [{ itemId: r.item_id, locationId: r.location_id, countedQty: 77 }] });
    },
  ],
  time_approve: [(w, i) => w.free('time_update', { entryId: i.entryIds[0], patch: { minutes: 475 } })],
  asset_acquire: [(w, i) => w.free('asset_update', { assetId: i.assetId, patch: { glDeprExpenseAccountId: w.acc('6700') } })],
  asset_private_share_post: [(w) => w.free('asset_update', { assetId: one(w, 'SELECT id FROM asset WHERE private_share_bp > 0').id, patch: { privateShareBp: 900 } })],
  'asset_reduce_cost (the cost centre of the asset)': [(w, i) => w.free('asset_update', { assetId: i.assetId, patch: { costCenterId: w.cc('420') } })],
  'asset_reduce_cost (the cost centre of its category)': [
    (w, i) => w.free('asset_category_update', { categoryId: one(w, 'SELECT category_id AS id FROM asset WHERE id = ?', i.assetId).id, patch: { defaultCostCenterId: w.cc('420') } }),
  ],
  asset_capitalise_from_bill: [(w, i) => w.free('asset_category_update', { categoryId: i.categoryId, patch: { usefulLifeMonths: 12 } })],
  asset_import: [(w) => w.free('asset_category_update', { categoryId: one(w, "SELECT id FROM asset_category WHERE code = 'IMPORT'").id, patch: { usefulLifeMonths: 12 } })],
  'post_vendor_credit (the rate of its code)': [
    rerate,
    (w, i) => {
      // D341: on a bill a credit gives back only the codes that bill carries, so this one stands alone.
      w.db.prepare('UPDATE vendor_credit SET tax_code = ?, corrects_bill_id = NULL WHERE id = ?').run(ownCode(w), i.vendorCreditId);
      return i;
    },
  ],
  'wage_journal_post (the saved mapping)': [
    (w, i) => w.free('payroll_mapping_save', { mappingId: i.mappingId, name: 'Lohnprogramm Beispiel', columnMap: { account_number: 'Konto', debit_rappen: 'SollNeu', credit_rappen: 'HabenNeu' } }),
    wageFile,
  ],
  'book_cash_entry (the cost centre of the Kasse)': [move410, kasse],
  'import_cash_book (the cost centre of the Kasse)': [
    move410,
    (w, i) => {
      kasse(w, SCENARIOS.book_cash_entry(w.fx));
      return i;
    },
  ],
  'book_cash_entry (the account of its Grund, customize on auto)': [(w) => w.free('set_cash_reason', grund(w, { counterAccountNumber: '3400' })), withGrund],
  'book_cash_entry (the VAT code of its Grund, customize on auto)': [(w) => w.free('set_cash_reason', grund(w, { vatCode: 'UST26' })), (w, i) => { taxed(w); return withGrund(w, i); }],
  'book_cash_entry (its Grund archived, customize on auto)': [(w) => w.free('archive_cash_reason', { code: 'postkarten' }), withGrund],
  'book_cash_entry (its Grund, changed by a person)': [(w) => ok(w.S('set_cash_reason', { ...grund(w, { counterAccountNumber: '3400' }), idempotencyKey: w.key() })), withGrund],
  'book_cash_entry (the legal form behind a private Grund)': [
    (w) => w.free('update_company_profile', { legalForm: 'einzelfirma' }),
    (w, i) => {
      ok(w.S('update_company_profile', { legalForm: 'gmbh' }));
      w.set('cash.private_account.gmbh', '2800');
      const { counterAccountId: _c, ...rest } = i;
      return { ...rest, reasonId: 'privateinlage' };
    },
  ],
  'import_cash_book (a Grund its file names, customize on auto)': [(w) => w.free('set_cash_reason', grund(w, { counterAccountNumber: '3400' })), withGrundFile],
  'sales_order_send (its template, customize on auto)': [refoot, withTemplate('order_confirmation')],
  'delivery_note_notify (its template, customize on auto)': [refoot, withTemplate('delivery_note')],
  'post_cash_takings (the Ziffer of the code its rate picks)': [recode('UST81', { formLine: '399' }), ready()],
  'post_cash_takings (another code at its rate)': [(w) => { recode('UST81', { rateBp: 0 })(w); w.free('vat_code_upsert', { ifExists: 'replace', code: 'AAA', kind: 'output', rateBp: 810, formLine: '399', label: 'Eigene' }); }, ready()],
  'sell_voucher (the rate of its code)': [recode('UST81', { rateBp: 260 }), ready({ kind: 'service', taxCode: 'UST81' })],
  'record_cash_count (a surplus taxed as a sale)': [
    recode('UST81', { rateBp: 260 }),
    (w, i) => { taxed(w); return { workspaceId: i.workspaceId, day: i.day, countedMinor: 60000, surplusAsSale: { reason: 'Barverkauf nicht getippt' } }; },
  ],
  'book_cash_entry (the rate of the code named)': [recode('UST81', { rateBp: 260 }), ready({ vatCode: 'UST81' })],
  'run_due_recurring (the rate of a Serie that issues itself)': [
    recode('UST81', { rateBp: 260 }, 'person'),
    (w, i) => {
      taxed(w);
      ok(w.S('create_recurring_schedule', { contactId: w.contact(), lines: [{ description: 'Wartung', unitPriceMinor: 200000, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-07-16', autoIssue: true, idempotencyKey: w.key() }));
      return i;
    },
  ],
  'correct_vendor_bill_vat (the rate of the new code)': [recode('VST-M26', { rateBp: 0 }), ready()],
  'record_expense (the cost centre of the project)': [(w, i) => w.free('project_update', { projectId: i.projectId, patch: { costCenterId: w.cc('420') } }), projectBill],
};
for (const [name, [edit, prepare]] of Object.entries(STORED)) {
  const verb = name.split(' ')[0];
  const world = () => {
    const fx = fixture();
    const input = SCENARIOS[verb](fx);
    const w = book(fx);
    const ready = prepare === undefined ? input : prepare(w, input);
    return { w, input: ready, v: w.drafted(verb, ready) };
  };
  test(`D309 step 3: ${name}: the agent edits after proposing, and the approval runs nothing`, () => {
    const { w, input, v } = world();
    edit(w, input);
    assert.equal(w.approve(v, ALL), STALE);
  });
  test(`D309 step 3: ${name}: untouched, it is approved as before`, () => {
    const { w, v } = world();
    assert.notEqual(w.changed(v), true);
    assert.match(w.approve(v, ALL), /^(executed|booked )/);
  });
}

test('D309: a wage post retried after its mapping changed answers the entry it posted, and posts no second one', () => {
  const w = book();
  const input = wageFile(w, { entryDate: '2026-07-05', confirm: true, idempotencyKey: 'wjp-retry' });
  const first = ok(w.S('wage_journal_post', input));
  const n = rows(w.db);
  w.free('payroll_mapping_save', { mappingId: input.mappingId, name: 'Lohnprogramm Beispiel', columnMap: { account_number: 'Fehlt', debit_rappen: 'Soll', credit_rappen: 'Haben' } });
  assert.equal(ok(w.S('wage_journal_post', input)).entryId, first.entryId);
  assert.equal(rows(w.db), n);
});

test('D309: a Grund of its own, a sibling Grund changed since: the card is approved as before', () => {
  const w = book();
  const input = withGrund(w, SCENARIOS.book_cash_entry(w.fx));
  const v = w.drafted('book_cash_entry', input);
  w.free('set_cash_reason', grund(w, { code: 'anderes', name: 'Anderes' }));
  assert.equal(w.approve(v), 'booked 3200/ohne 45.00');
});

test('D309: a seeded Grund stays the same Grund when the company stores its list for the first time', () => {
  const w = book();
  const { counterAccountId: _c, ...rest } = SCENARIOS.book_cash_entry(w.fx);
  const v = w.drafted('book_cash_entry', { ...rest, reasonId: 'bareinnahme_verkauf' });
  ok(w.S('set_cash_reason', { ...grund(w), idempotencyKey: w.key() }));
  assert.equal(w.approve(v), 'booked 3200/ohne 45.00');
});

for (const change of [true, false]) {
  test(`D309: a customer's Anzahlung taxed at receipt (bank.anzahlung_vat): the rate ${change ? 'changed after the proposal books nothing' : 'untouched is approved as before'}`, () => {
    const t = bankWorld();
    const S = (verb, input) => ok(getAction(verb).run({ ...t.deps, actor: 'studio' }, { workspaceId: t.workspaceId, ...input }), verb);
    const A = (verb, input) => handleRest(verb, { workspaceId: t.workspaceId, ...input }, { ...t.deps, actor: 'agent' }).body;
    S('settings_set', { key: 'bank.anzahlung_vat', value: true, reason: 'Art. 40 MWSTG', idempotencyKey: 'vat-on' });
    S('update_company_profile', { mwstNo: 'CHE-116.281.710 MWST' });
    S('settings_set', { key: 'vat.code_check', value: 'accept', idempotencyKey: 'code-any' });
    t.store.db.prepare('UPDATE workspace SET vat_registered = 1 WHERE id = ?').run(t.workspaceId);
    const code = getAction('settings_get').run({ ...t.deps, actor: 'studio' }, { workspaceId: t.workspaceId, key: 'bank.anzahlung_vat_code' });
    const vatCode = JSON.stringify(code).includes('UST81') ? 'UST81' : 'UST';
    const { lines } = importLines(t, { statementId: 'd309', from: '2026-09-01', to: '2026-09-30', entries: [{ ref: 'AN', amountMinor: 108100, cd: 'CRDT', date: '2026-09-20', name: 'Muster AG', ustrd: 'Anzahlung' }] });
    const v = A('book_bank_line', { bankTxnId: lines.AN, target: { kind: 'contact', contactId: t.customerId }, idempotencyKey: 'an-1' });
    assert.equal(v.drafted, true, JSON.stringify(v).slice(0, 400));
    if (change) {
      const m = t.store.db.prepare('SELECT kind, esa_form_line AS formLine FROM tax_code WHERE workspace_id = ? AND code = ?').get(t.workspaceId, vatCode);
      const e = A('vat_code_upsert', { ifExists: 'replace', code: vatCode, ...m, rateBp: 260, label: 'Normalsatz', idempotencyKey: 'an-2' });
      assert.deepEqual([e.ok, e.drafted], [true, undefined], JSON.stringify(e));
    }
    const before = rows(t.store.db);
    const r = getAction('approve_drafted_action').run({ ...t.deps, actor: 'studio' }, { workspaceId: t.workspaceId, actionId: v.actionId });
    assert.equal(r.error ?? 'executed', change ? STALE : 'executed', JSON.stringify(t.store.db.prepare('SELECT debit_minor d, credit_minor c, tax_code t FROM journal_line').all()));
    if (change) assert.equal(rows(t.store.db), before);
  });
}

test('D309 F: nothing can run between the pin check and the act in one process: the approval and the verbs it replays here are synchronous', () => {
  const w = book();
  const vendorBillId = billOf(w, 'post_vendor_bill', head(w));
  const v = w.drafted('post_vendor_bill', { vendorBillId });
  let ran = false;
  queueMicrotask(() => { ran = true; });
  const r = getAction('approve_drafted_action').run({ ...w.fx.deps, actor: 'studio' }, { workspaceId: w.fx.workspaceId, actionId: v });
  assert.deepEqual([r.ok, typeof r.then, ran], [true, 'undefined', false]);
  const verbs = ['approve_drafted_action', 'approve_vendor_bill', 'run_due_bill_series', 'resolve_bill_series_missed', 'account_axis_rule_set', ...Object.keys(STORED).map((n) => n.split(' ')[0])];
  assert.deepEqual(verbs.filter((n) => getAction(n).runAsync !== undefined), []);
});
