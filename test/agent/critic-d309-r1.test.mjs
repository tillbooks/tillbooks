// @ts-nocheck
/**
 * D309 critic, round 1 (NON-author). Probes of `claude/fix-approval-pin` at 7b8982b9d: every other way to the record,
 * the untouched card, a card drafted by develop's build, the wage replay, and what D309 leaves open.
 * An open defect is a `todo` (R1-1 and R1-2 are closed: plain tests) naming the finding in `docs/planning/critics/d309-approval-pin-critic-r1.md`.
 * Every company, person, amount and key is invented (CHF, Rappen).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { fixedClock } from '../../dist/core/clock.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { SCENARIOS, fixture } from '../api/conformance-contract.mjs';

const STALE = 'vorschlag_stale';
const ok = (r, what = 'call') => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 700)}`);
  return r;
};
const entries = (db) => db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;

function book(fx = fixture()) {
  const db = fx.deps.store.db;
  const S = (verb, input = {}) => getAction(verb).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input });
  const A = (verb, input = {}, actor = 'agent') => handleRest(verb, { workspaceId: fx.workspaceId, ...input }, { ...fx.deps, actor }).body;
  let n = 0;
  const key = () => `crit-${(n += 1)}`;
  const acc = fx.accId;
  const cc = (code) => {
    const have = db.prepare('SELECT id FROM cost_center WHERE workspace_id = ? AND code = ?').get(fx.workspaceId, code);
    return have?.id ?? ok(S('create_cost_center', { code, name: `Kostenstelle ${code}`, idempotencyKey: key() })).costCenterId;
  };
  const set = (k, value) => ok(S('settings_set', { key: k, value, idempotencyKey: key() }), k);
  const contact = (partyRole = 'vendor', over = {}) => ok(S('create_contact', { partyRole, name: `Synthetica ${key()}`, ...over, idempotencyKey: key() })).contact.id;
  const drafted = (verb, input) => {
    const d = A(verb, { ...input, idempotencyKey: input.idempotencyKey ?? key() });
    assert.equal(d.drafted, true, `${verb}: ${JSON.stringify(d).slice(0, 700)}`);
    return d.actionId;
  };
  /** The agent's own call: whether it ran at once. */
  const agent = (verb, input) => {
    const props = getAction(verb).inputSchema.properties;
    const r = A(verb, { ...input, ...(props.idempotencyKey !== undefined && input.idempotencyKey === undefined ? { idempotencyKey: key() } : {}) });
    return r;
  };
  const free = (verb, input) => {
    const r = ok(agent(verb, input), `the agent's ${verb}`);
    assert.equal(r.drafted, undefined, `${verb} waits for a person: not free`);
    return r;
  };
  const card = (id) => ok(S('list_drafted_actions', { status: 'pending' })).actions.find((a) => a.actionId === id);
  const approve = (actionId) => {
    const last = db.prepare('SELECT COALESCE(MAX(rowid), 0) AS r FROM journal_line').get().r;
    const r = getAction('approve_drafted_action').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, actionId });
    if (r.ok !== true) return r.error;
    return db
      .prepare('SELECT a.number AS n, c.code AS cc, l.debit_minor AS d, l.credit_minor AS k, l.base_debit_minor AS bd, l.base_credit_minor AS bk, l.tax_code AS t FROM journal_line l JOIN account a ON a.id = l.account_id LEFT JOIN cost_center c ON c.id = l.cost_center_id WHERE l.rowid > ? ORDER BY l.rowid')
      .all(last)
      .map((x) => `${x.n}${x.cc === null ? '' : `/${x.cc}`} ${x.d > 0 ? 'S' : 'H'} ${((x.d || x.k) / 100).toFixed(2)}${(x.bd || x.bk) === (x.d || x.k) ? '' : ` = CHF ${((x.bd || x.bk) / 100).toFixed(2)}`}`)
      .join(', ') || 'executed';
  };
  return { fx, db, S, A, key, acc, cc, set, contact, drafted, agent, free, card, approve, ws: fx.workspaceId };
}
const vat = (w) => {
  w.S('vat_seed_defaults', {});
  w.S('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  // The probes change a code to a rate its box does not have, on purpose (US-A05.10 would refuse it).
  ok(w.S('settings_set', { key: 'vat.code_check', value: 'accept', idempotencyKey: w.key() }));
};
const taxed = (w) => {
  vat(w);
  ok(w.S('update_company_profile', { mwstNo: 'CHE-116.281.710 MWST' }));
  w.db.prepare('UPDATE workspace SET vat_registered = 1 WHERE id = ?').run(w.ws);
};
const serie = (w, contactId, over = {}) => {
  const s = ok(w.S('create_recurring_schedule', { contactId, lines: [{ description: 'Wartung', unitPriceMinor: 200000, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-07-16', dueDays: 30, autoIssue: true, ...over, idempotencyKey: w.key() }));
  return s.scheduleId ?? s.schedule.id;
};
/** A draft bill of CHF 108.10; for approve_vendor_bill the agent drafts it, since a drafter never approves its own. */
const bill = (w, verb = 'post_vendor_bill', over = {}) =>
  ok((verb === 'approve_vendor_bill' ? w.A : w.S)('create_vendor_bill', { vendorId: over.vendorId ?? w.contact(), billDate: '2026-07-01', dueDate: '2026-07-31', amountMinor: 10810, taxCode: 'VST-M', expenseAccountId: w.acc('6500'), costCenterId: w.cc('410'), ...over, idempotencyKey: w.key() })).vendorBillId;
const BOOKED = '6500/410 S 100.00, 1170 S 8.10, 2000 H 108.10';

// --- 1. every other way to the record ---------------------------------------------------------------------

const BILL_WAYS = {
  'call_tool wrapping the edit': (w, id) => w.free('call_tool', { name: 'update_vendor_bill_draft', args: { workspaceId: w.ws, vendorBillId: id, amountMinor: 540500, idempotencyKey: w.key() } }),
  'a second agent': (w, id) => ok(w.A('update_vendor_bill_draft', { vendorBillId: id, amountMinor: 540500, idempotencyKey: w.key() }, 'agent:zwei')),
  'the supplier renamed': (w, id) => w.free('update_contact', { contactId: w.db.prepare('SELECT contact_id AS c FROM vendor_bill WHERE id = ?').get(id).c, patch: { name: 'Andere AG' } }),
  'the supplier merged by a person': (w, id) => ok(w.S('contacts_merge', { sourceId: w.db.prepare('SELECT contact_id AS c FROM vendor_bill WHERE id = ?').get(id).c, targetId: w.contact(), idempotencyKey: w.key() })),
  'the head turned into lines of the same total': (w, id) => w.free('update_vendor_bill_draft', { vendorBillId: id, lines: [{ text: 'A', amountMinor: 10810, taxCode: 'VST-M', accountId: w.acc('6700'), costCenterId: w.cc('410') }] }),
};
for (const verb of ['post_vendor_bill', 'approve_vendor_bill']) {
  for (const [what, edit] of Object.entries(BILL_WAYS)) {
    test(`1 ${verb}: ${what} after the proposal: refused, nothing booked`, () => {
      const w = book();
      vat(w);
      const id = bill(w, verb);
      const v = w.drafted(verb, { vendorBillId: id });
      edit(w, id);
      const before = entries(w.db);
      assert.equal(w.approve(v), STALE);
      assert.equal(entries(w.db), before);
    });
  }
  test(`1 ${verb}: an archived cost centre never books another one`, () => {
    const w = book();
    vat(w);
    const id = bill(w, verb);
    const v = w.drafted(verb, { vendorBillId: id });
    w.free('archive_cost_center', { costCenterId: w.cc('410'), replaceWithCostCenterId: w.cc('420') });
    const got = w.approve(v);
    assert.ok(got === 'cost_center_archived' || got === STALE || got === BOOKED, got);
  });
}

// --- 2. an untouched card -------------------------------------------------------------------------------------

const NOISE = {
  nothing: () => {},
  'the card listed twice and the bill read': (w, id) => {
    for (let i = 0; i < 2; i += 1) ok(w.S('list_drafted_actions', { status: 'pending' }));
    ok(w.S('get_vendor_bill', { vendorBillId: id }));
    ok(w.S('attention_list', {}));
  },
  'midnight and a month passed': (w) => {
    w.fx.deps.clock = fixedClock('2026-08-14T00:00:01.000Z');
  },
  'another bill edited, another contact renamed, another cost centre archived': (w) => {
    const other = bill(w);
    w.free('update_vendor_bill_draft', { vendorBillId: other, amountMinor: 99900 });
    w.free('update_contact', { contactId: w.contact(), patch: { name: 'Unbeteiligt AG' } });
    w.free('archive_cost_center', { costCenterId: w.cc('990') });
  },
  'the scheduler ran in between': (w) => {
    for (const t of ['run_due_recurring', 'run_due_bill_series', 'run_due_automations']) getAction(t).run({ ...w.fx.deps, actor: 'system' }, { workspaceId: w.ws, idempotencyKey: w.key() });
  },
  'a Zahlungssperre set by a person': (w, id) => ok(w.S('set_vendor_bill_hold', { vendorBillId: id, hold: true, reason: 'Rückfrage', idempotencyKey: w.key() })),
  'the Beleg filed': (w, id) => w.S('attach_receipt', { vendorBillId: id, receiptRef: 'beleg-1', idempotencyKey: w.key() }),
  'a VAT code the bill does not use added': (w) => (ok(w.S('update_company_profile', { mwstNo: 'CHE-116.281.710 MWST' })), w.db.prepare('UPDATE workspace SET vat_registered = 1 WHERE id = ?').run(w.ws)) && w.free('vat_code_upsert', { ifExists: 'replace', code: 'VXX', ...w.db.prepare("SELECT kind, esa_form_line AS formLine FROM tax_code WHERE code = 'VST-M'").get(), rateBp: 260, label: 'Eigene' }),
};
for (const verb of ['post_vendor_bill', 'approve_vendor_bill']) {
  for (const [what, noise] of Object.entries(NOISE)) {
    test(`2 ${verb}: untouched, ${what}: approved as shown`, () => {
      const w = book();
      vat(w);
      const id = bill(w, verb);
      const v = w.drafted(verb, { vendorBillId: id });
      noise(w, id);
      assert.equal(w.card(v).changedSinceProposal, false);
      assert.equal(w.approve(v), BOOKED);
    });
  }
  test(`2 ${verb}: ten bills of one supplier approved in a row`, () => {
    const w = book();
    vat(w);
    const vendorId = w.contact();
    const cards = Array.from({ length: 10 }, () => w.drafted(verb, { vendorBillId: bill(w, verb, { vendorId }) }));
    assert.deepEqual(cards.map((c) => w.approve(c)), Array(10).fill(BOOKED));
  });
}

/** Two untouched proposals of one verb, approved one after the other: the first must not stale the second. */
const PAIRS = ['book_cash_entry', 'post_cash_takings', 'sell_voucher', 'record_expense', 'wage_journal_post', 'post_vendor_credit', 'asset_capitalise_from_bill', 'asset_acquire', 'record_cash_count', 'expense_claim_approve', 'sales_order_send', 'delivery_note_notify', 'import_cash_book', 'asset_import', 'run_due_recurring', 'run_due_bill_series', 'correct_vendor_bill_vat', 'asset_private_share_post'];
for (const verb of PAIRS) {
  test(`2 ${verb}: two untouched cards of the same act: neither asks again`, () => {
    const fx = fixture();
    const input = SCENARIOS[verb](fx);
    const w = book(fx);
    const a = w.drafted(verb, { ...input, idempotencyKey: 'pair-a' });
    const b = w.drafted(verb, { ...input, idempotencyKey: 'pair-b' });
    const first = w.approve(a);
    assert.notEqual(first, STALE);
    const said = w.card(b).changedSinceProposal ?? false;
    const second = w.approve(b);
    // eslint-disable-next-line no-console
    console.log(`PAIR ${verb}: ${first} | ${second}`);
    // The same act a second time may be refused by its own guard (already posted, wrong state): never as «changed».
    if (second === STALE) assert.fail(`${verb}: the second card asks again after the first was approved (card said ${said})`);
  });
}

const CROSS = {
  'approve_vendor_bill, then post_vendor_bill on the same bill': (w) => {
    vat(w);
    const id = bill(w, 'approve_vendor_bill');
    return [w.drafted('approve_vendor_bill', { vendorBillId: id }), w.drafted('post_vendor_bill', { vendorBillId: id })];
  },
};
for (const [what, make] of Object.entries(CROSS)) {
  test(`2 ${what}: booked once`, () => {
    const w = book();
    const cards = make(w);
    const before = entries(w.db);
    const got = cards.map((c) => w.approve(c));
    console.log(`CROSS ${what}: ${got.join(' | ')}`);
    assert.equal(entries(w.db), before + 1);
  });
}

test('2 a mixed queue of untouched cards (bills, takings, cash with a Grund, a taxed voucher, the recurring runs): none asks again', () => {
  const w = book();
  taxed(w);
  w.set('bills.recurring_mode', 'post');
  ok(w.S('create_bill_series', { vendorId: w.contact(), title: 'Miete', amountMinor: 250000, taxCode: 'VST-M', expenseAccountId: w.acc('6000'), cadence: 'monthly', startDate: '2026-07-01', idempotencyKey: w.key() }));
  serie(w, w.contact('customer'));
  const cash = SCENARIOS.book_cash_entry(w.fx);
  const { counterAccountId: _c, ...withReason } = cash;
  const takings = SCENARIOS.post_cash_takings(w.fx);
  const cards = [];
  for (let i = 0; i < 3; i += 1) {
    cards.push(w.drafted('post_vendor_bill', { vendorBillId: bill(w) }));
    cards.push(w.drafted('approve_vendor_bill', { vendorBillId: bill(w, 'approve_vendor_bill') }));
    cards.push(w.drafted('post_cash_takings', { ...takings, idempotencyKey: `mix-t${i}` }));
    cards.push(w.drafted('book_cash_entry', { ...withReason, reasonId: 'bareinnahme_verkauf', idempotencyKey: `mix-c${i}` }));
    cards.push(w.drafted('sell_voucher', { ...SCENARIOS.sell_voucher(w.fx), kind: 'service', taxCode: 'UST81', idempotencyKey: `mix-v${i}` }));
  }
  cards.push(w.drafted('run_due_bill_series', {}), w.drafted('run_due_recurring', {}));
  const got = cards.map((c) => w.approve(c));
  assert.deepEqual(got.filter((g) => !/ [SH] /.test(g)), [], got.join(' | '));
});
test('2 a server restart between the proposal and the approval (the same file opened again): approved as shown', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-crit-d309-'));
  try {
    const location = join(dir, 'book.db');
    const fx = fixture();
    const open = () => new SqliteStore({ location, clock: fx.deps.clock, holdFile: null });
    fx.deps.store = open();
    fx.workspaceId = ok(getAction('create_workspace').run({ ...fx.deps, actor: 'studio' }, { name: 'Neustart GmbH', idempotencyKey: 'ws' })).workspaceId;
    const accId = (number) => fx.deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(fx.workspaceId, number).id;
    let w = book({ ...fx, accId });
    taxed(w);
    const cards = [w.drafted('post_vendor_bill', { vendorBillId: bill(w) }), w.drafted('post_cash_takings', { ...SCENARIOS.post_cash_takings(w.fx), workspaceId: w.ws })];
    fx.deps.store.close();
    fx.deps.store = open();
    w = book({ ...fx, accId });
    assert.deepEqual(cards.map((c) => w.card(c).changedSinceProposal), [false, false]);
    assert.equal(w.approve(cards[0]), BOOKED);
    assert.match(w.approve(cards[1]), /^1000 S/);
    fx.deps.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('2 a card with no stored pin: the person has a way on without the agent, and nothing is booked twice', () => {
  const w = book();
  vat(w);
  const id = bill(w, 'approve_vendor_bill');
  const v = w.drafted('approve_vendor_bill', { vendorBillId: id });
  w.db.prepare('UPDATE agent_action SET pin_digest = NULL, pin_json = NULL').run();
  const before = entries(w.db);
  assert.equal(w.approve(v), STALE);
  assert.equal(entries(w.db), before);
  // The same person, in the Studio, on the bill itself.
  ok(w.S('approve_vendor_bill', { vendorBillId: id, idempotencyKey: w.key() }));
  assert.equal(entries(w.db), before + 1);
  assert.equal(w.approve(v), STALE);
  assert.equal(entries(w.db), before + 1);
});

test('2 a card with no stored pin whose act already ran in part is finished, not voided', () => {
  const w = book();
  vat(w);
  const id = bill(w, 'approve_vendor_bill');
  const v = w.drafted('approve_vendor_bill', { vendorBillId: id });
  w.db.prepare("UPDATE agent_action SET pin_digest = NULL, pin_json = NULL, committed_at = '2026-07-16T08:00:00.000Z'").run();
  assert.equal(w.approve(v), BOOKED);
});

// --- 4. the wage post's replay ----------------------------------------------------------------------------------

const csvOf = (soll) => `Konto,Soll,Haben\n5000,${soll},0\n2260,0,${soll}\n`;
const wage = (w, soll = 100000) => {
  const file = ok(w.S('wage_file_upload', { contentBase64: Buffer.from(csvOf(soll)).toString('base64'), filename: `lohn-${soll}.csv`, idempotencyKey: w.key() }));
  const m = ok(w.S('payroll_mapping_save', { name: `Programm ${soll}`, columnMap: { account_number: 'Konto', debit_rappen: 'Soll', credit_rappen: 'Haben' }, idempotencyKey: w.key() }));
  return { fileRef: file.fileRef, mappingId: m.mappingId, entryDate: '2026-07-05', confirm: true, idempotencyKey: 'lohn-juli' };
};
test('4 wage_journal_post: the same key twice books one entry, on rows', () => {
  const w = book();
  const input = wage(w);
  const before = entries(w.db);
  const a = ok(w.S('wage_journal_post', input));
  const b = ok(w.S('wage_journal_post', input));
  assert.equal(b.entryId, a.entryId);
  assert.equal(entries(w.db), before + 1);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM wage_journal_posts').get().n, 1);
});
test('4 wage_journal_post: another file under the same key is refused, never answered with the first entry', () => {
  const w = book();
  const input = wage(w);
  ok(w.S('wage_journal_post', input));
  const before = entries(w.db);
  const r = w.S('wage_journal_post', { ...input, fileRef: wage(w, 900000).fileRef });
  assert.equal(r.error, 'idempotency_key_conflict', JSON.stringify(r).slice(0, 300));
  assert.equal(entries(w.db), before);
});
test('4 wage_journal_post: another workspace under the same key books its own entry', () => {
  const w = book();
  ok(w.S('wage_journal_post', wage(w)));
  const fx2 = { ...w.fx, workspaceId: getAction('create_workspace').run({ ...w.fx.deps, actor: 'studio' }, { name: 'Zweite GmbH', idempotencyKey: 'ws-zwei' }).workspaceId };
  const S2 = (verb, input) => getAction(verb).run({ ...w.fx.deps, actor: 'studio' }, { workspaceId: fx2.workspaceId, ...input });
  const lines = [{ accountNumber: '5000', debitMinor: 7700 }, { accountNumber: '2260', creditMinor: 7700 }];
  const r = ok(S2('wage_journal_post', { lines, entryDate: '2026-07-05', confirm: true, idempotencyKey: 'lohn-juli' }));
  assert.equal(w.db.prepare('SELECT workspace_id AS ws FROM journal_entry WHERE id = ?').get(r.entryId).ws, fx2.workspaceId);
});
test('4 wage_journal_post: a preview under a spent key stays a preview, and a refused first call spends no key', () => {
  const w = book();
  const input = wage(w);
  const wrong = w.S('wage_journal_post', { ...input, mappingId: undefined, columnMap: { account_number: 'Konto', debit_rappen: 'Soll', credit_rappen: 'Fehlt' } });
  assert.equal(wrong.ok, false);
  const a = ok(w.S('wage_journal_post', input));
  assert.ok(a.entryId);
  const p = ok(w.S('wage_journal_post', { ...input, confirm: false, idempotencyKey: 'lohn-juli' }), 'preview');
  assert.ok(p.preview !== undefined, JSON.stringify(p).slice(0, 200));
});
test('4 wage_journal_post: the approval of a card whose act already ran under its key books nothing more', () => {
  const w = book();
  const input = wage(w);
  const v = w.drafted('wage_journal_post', input);
  ok(w.S('wage_journal_post', input), 'the person posts it directly first');
  const before = entries(w.db);
  console.log(`WAGE twice: ${w.approve(v)}`);
  assert.equal(entries(w.db), before);
});

// --- 5. what D309 leaves open, measured --------------------------------------------------------------------------

// Closed by the author (R1-1): the check and the act are one transaction. The probe's edit in the window now comes from a
// connection of its own, as another process's does; on the approval's own connection it would be part of that transaction.
test('5 a second process edits the bill between the check and the act: it cannot, and the card\'s figure books', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-crit-d309-'));
  const opened = [];
  try {
    const location = join(dir, 'book.db');
    const fx = fixture();
    const open = (over = {}) => {
      opened.push(new SqliteStore({ location, clock: fx.deps.clock, holdFile: null, ...over }));
      return opened.at(-1);
    };
    fx.deps.store = open();
    fx.workspaceId = ok(getAction('create_workspace').run({ ...fx.deps, actor: 'studio' }, { name: 'Fenster GmbH', idempotencyKey: 'ws' })).workspaceId;
    const accId = (number) => fx.deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(fx.workspaceId, number).id;
    const w = book({ ...fx, accId });
    vat(w);
    const id = bill(w);
    const v = w.drafted('post_vendor_bill', { vendorBillId: id });
    const store = fx.deps.store;
    const peer = { ...fx.deps, store: open({ busyTimeoutMs: 20 }), actor: 'agent' };
    const edit = () => handleRest('update_vendor_bill_draft', { workspaceId: w.ws, vendorBillId: id, amountMinor: 540500, idempotencyKey: 'peer' }, peer).body;
    const real = store.withCommitMark.bind(store);
    let met;
    // `withCommitMark` is the first thing approveOnce does after the pin check: what another process commits here lands in the window.
    store.withCommitMark = (mark, fn) => {
      store.withCommitMark = real;
      met = edit();
      return real(mark, fn);
    };
    assert.equal(w.approve(v), BOOKED);
    assert.equal(met.error, 'store_busy');
  } finally {
    for (const s2 of opened) s2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('5 run_due_recurring: what the agent alone changes of a Serie that issues itself', () => {
  const w = book();
  vat(w);
  ok(w.S('update_company_profile', { mwstNo: 'CHE-116.281.710 MWST' }));
  w.db.prepare('UPDATE workspace SET vat_registered = 1 WHERE id = ?').run(w.ws);
  const contactId = w.contact('customer');
  const s = ok(w.S('create_recurring_schedule', { contactId, lines: [{ description: 'Wartung', unitPriceMinor: 200000, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-07-16', dueDays: 30, autoIssue: true, idempotencyKey: w.key() }));
  const scheduleId = s.scheduleId ?? s.schedule.id;
  const v = w.drafted('run_due_recurring', {});
  w.free('update_contact', { contactId, patch: { name: 'Ganz andere AG', email: 'anders@example.com', paymentTermsDays: 90 } });
  const terms = w.agent('update_recurring_schedule', { scheduleId, patch: { dueDays: 120, notes: 'Bitte auf ein anderes Konto zahlen.' } });
  const price = w.agent('update_recurring_schedule', { scheduleId, patch: { lines: [{ description: 'Wartung', unitPriceMinor: 900000, taxCode: 'UST81' }] } });
  assert.equal(price.drafted, true, 'the price waits for a person');
  const got = w.approve(v);
  const doc = w.db.prepare("SELECT total_minor AS total, due_date AS due, issue_date AS issued, notes FROM document WHERE workspace_id = ? AND type = 'invoice'").get(w.ws);
  console.log(`SERIE: terms ran at once: ${terms.ok === true && terms.drafted === undefined}; ${got}; ${JSON.stringify(doc)}`);
  assert.equal(doc.total, 216200);
});

test('5 a foreign bill: the agent alone cannot move the rate on default settings', () => {
  const w = book();
  vat(w);
  ok(w.S('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-06-30', idempotencyKey: w.key() }));
  const id = bill(w, 'post_vendor_bill', { currency: 'EUR', taxCode: null });
  const v = w.drafted('post_vendor_bill', { vendorBillId: id });
  const r = w.agent('record_exchange_rate', { baseCurrency: 'EUR', rate: '9.5', asOf: '2026-07-01' });
  assert.equal(r.drafted, true, JSON.stringify(r).slice(0, 300));
  console.log(`FX untouched: ${w.approve(v)}`);
});
test('5 a foreign bill, `customize` on auto: the agent moves the rate under the open card', { todo: 'open for the approval-integrity slice: the exchange rate (named in D309)' }, () => {
  const w = book();
  vat(w);
  ok(w.S('set_agent_dial', { capability: 'customize', level: 'auto', idempotencyKey: w.key() }));
  ok(w.S('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-06-30', idempotencyKey: w.key() }));
  const id = bill(w, 'post_vendor_bill', { currency: 'EUR', taxCode: null });
  const v = w.drafted('post_vendor_bill', { vendorBillId: id });
  w.free('record_exchange_rate', { baseCurrency: 'EUR', rate: '9.5', asOf: '2026-07-01' });
  const got = w.approve(v);
  console.log(`FX customize auto: ${got}`);
  assert.equal(got, STALE);
});
test('5 payroll_net_pay: the employee renamed by the agent after the proposal', () => {
  const fx = fixture();
  const input = SCENARIOS.payroll_net_pay(fx);
  const w = book(fx);
  const v = w.drafted('payroll_net_pay', input);
  const r = w.agent('hr_employee_upsert', { employee: { id: input.lines[0].employeeId, firstName: 'Ganz', lastName: 'Anders' } });
  const got = w.approve(v);
  const items = w.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='payment_batch_item'").get() ? w.db.prepare('SELECT creditor_name, creditor_iban, amount_minor FROM payment_batch_item').all() : [];
  console.log(`NETPAY: rename ${JSON.stringify(r).slice(0, 160)}; ${got}; ${JSON.stringify(items)}`);
});

// --- 1b. an explicit null is «not given» to the engine ----------------------------------------------------------

for (const vatCode of [undefined, null]) {
  test(`1 book_cash_entry: the rate of the Grund's code changed after the proposal, vatCode ${vatCode === null ? 'sent as null' : 'left out'}: refused`, () => {
    const w = book();
    taxed(w);
    const v = w.drafted('book_cash_entry', { direction: 'in', amountMinor: 108100, date: '2026-07-05', reasonId: 'bareinnahme_verkauf', ...(vatCode === null ? { vatCode } : {}) });
    const m = w.db.prepare("SELECT kind, esa_form_line AS formLine FROM tax_code WHERE code = 'UST81'").get();
    w.free('vat_code_upsert', { ifExists: 'replace', code: 'UST81', ...m, rateBp: 260, label: 'Normalsatz' });
    const said = w.card(v).changedSinceProposal;
    const got = w.approve(v);
    console.log(`CASH vatCode ${vatCode}: card says changed=${said}; ${got}`);
    assert.equal(got, STALE);
  });
}
test('1 account_axis_rule_set: an account named by its number never overwrites the rule a person set since', () => {
  const w = book();
  w.set('costing.account_rules', 'on');
  const d = w.agent('account_axis_rule_set', { accountId: '6500', rule: 'fixed', costCenterId: w.cc('410') });
  ok(w.S('account_axis_rule_set', { accountId: w.acc('6500'), rule: 'fixed', costCenterId: w.cc('420'), idempotencyKey: w.key() }));
  if (d.drafted === true) assert.notEqual(w.approve(d.actionId), 'executed'); // `not_found` today: the verb takes no number
  assert.equal(w.db.prepare('SELECT cost_center_fixed_id AS c FROM account WHERE id = ?').get(w.acc('6500')).c, w.cc('420'));
});
test('1 account_axis_rule_set: a rule of the same kind on another cost centre, set by a person since, stands', () => {
  const w = book();
  w.set('costing.account_rules', 'on');
  const set = (code) => ok(w.S('account_axis_rule_set', { accountId: w.acc('6500'), rule: 'fixed', costCenterId: w.cc(code), idempotencyKey: w.key() }));
  set('410');
  const v = w.drafted('account_axis_rule_set', { accountId: w.acc('6500'), rule: 'fixed', costCenterId: w.cc('430') });
  set('420');
  assert.equal(w.approve(v), STALE);
});
test('1 post_vendor_bill: the Garantierückbehalt changed after the proposal: refused', () => {
  const w = book();
  vat(w);
  ok(w.S('create_account', { number: '2005', name: 'Garantierückbehalte', type: 'liability', idempotencyKey: w.key() }));
  w.set('bills.retention_account', '2005');
  const id = bill(w, 'post_vendor_bill', { retentionMinor: 1000 });
  const v = w.drafted('post_vendor_bill', { vendorBillId: id });
  w.free('update_vendor_bill_draft', { vendorBillId: id, retentionMinor: 5000 });
  assert.equal(w.approve(v), STALE);
});
test('2 book_cash_entry: the first entries of a book that gives each entry its Kasse\'s cost centre: none asks again', () => {
  const w = book();
  w.set('cash.register_cc_default', 'on');
  const { counterAccountId: _c, ...rest } = SCENARIOS.book_cash_entry(w.fx);
  const cards = [1, 2, 3].map((i) => w.drafted('book_cash_entry', { ...rest, reasonId: 'bareinnahme_verkauf', idempotencyKey: `erste-${i}` }));
  for (const c of cards) assert.match(w.approve(c), /^1000 S/);
});
/** expense_claim_approve: the ways back to a submitted claim that are not the upsert. */
const CLAIM_WAYS = {
  'a line deleted': (w, claimId, l) => { w.free('expense_line_upsert', { claimId, line: { expenseDate: l.expense_date, category: l.category, amountMinor: 4700 } }); w.free('expense_line_delete', { claimId, lineId: l.id }); },
  'a line added': (w, claimId, l) => w.free('expense_line_upsert', { claimId, line: { expenseDate: l.expense_date, category: l.category, amountMinor: 4700 } }),
};
for (const [what, edit] of Object.entries(CLAIM_WAYS)) {
  test(`1 expense_claim_approve: ${what} after a return, submitted again: refused`, () => {
    const fx = fixture();
    const input = SCENARIOS.expense_claim_approve(fx);
    const w = book(fx);
    const v = w.drafted('expense_claim_approve', input);
    const l = w.db.prepare('SELECT * FROM expense_line WHERE claim_id = ?').get(input.claimId);
    w.free('expense_claim_return', { claimId: input.claimId, reason: 'nochmals' });
    edit(w, input.claimId, l);
    w.free('expense_claim_submit', { claimId: input.claimId });
    assert.equal(w.approve(v), STALE);
  });
}
test('1 record_expense: the rate of a line\'s own code changed after the proposal: refused', () => {
  const w = book();
  taxed(w);
  const m = w.db.prepare("SELECT kind, esa_form_line AS formLine FROM tax_code WHERE code = 'VST-M'").get();
  w.free('vat_code_upsert', { ifExists: 'replace', code: 'VXX', ...m, rateBp: 810, label: 'Eigene' });
  const v = w.drafted('record_expense', { vendorId: w.contact(), billDate: '2026-07-01', dueDate: '2026-07-31', lines: [{ text: 'A', amountMinor: 10810, taxCode: 'VXX', accountId: w.acc('6500') }] });
  w.free('vat_code_upsert', { ifExists: 'replace', code: 'VXX', ...m, rateBp: 260, label: 'Eigene' });
  assert.equal(w.approve(v), STALE);
});
test('1 correct_vendor_bill_vat and post_cash_takings: the code deactivated and another at the rate added: refused', () => {
  const fx = fixture();
  const input = SCENARIOS.post_cash_takings(fx);
  const w = book(fx);
  taxed(w);
  const v = w.drafted('post_cash_takings', input);
  w.free('vat_code_deactivate', { code: 'UST26' });
  assert.equal(w.approve(v), STALE);
});
