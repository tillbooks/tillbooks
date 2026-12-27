// D212 phase C (D216 W2): `search_global` finds RECORDS, bank lines, journal entries, accounts, Buchungsregeln,
// settlement events and pending Vorschläge, by every word of the query in any order, by an amount in every
// common spelling and by a date. Each kind is seeded through its own real verb, never by INSERT, and the seed
// map is total over `SEARCHABLE_RECORD_KINDS`, so a record kind added tomorrow reddens this file until driven.
//
// SYNTHETIC DATA ONLY: every counterparty, text, id and amount below is invented for this file.

import test from 'node:test';
import assert from 'node:assert/strict';

import { searchGlobal, SEARCHABLE_KIND_IDS } from '../../dist/core/search/index.js';
import { SEARCHABLE_RECORD_KINDS, SEARCHABLE_ENTITY_KINDS } from '../../dist/core/search/registry.js';
import { RECORD_READERS } from '../../dist/core/search/records.js';
import { amountReadings, dateReadings, parseRecordQuery } from '../../dist/core/search/recordQuery.js';
import { postEntry } from '../../dist/core/ledger/postEntry.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { setBankStandard, createBankAccount } from '../../dist/core/banking/index.js';
import { importSettlement } from '../../dist/core/settlement/index.js';
import { getAction } from '../../dist/api/registry.js';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { settlementWorld, setTemplate, julyFile } from '../settlement/support.mjs';
import { importLines, must, secondWorkspace, MAIN_IBAN } from '../banking/bank-inbox-support.mjs';

const SHOP = 'Wolkenhaus Zürich AG';

const governed = (t, name, input) => runGoverned({ store: t.store, clock: t.clock, ids: t.ids, actor: 'agent' }, getAction(name), { workspaceId: t.workspaceId, ...input });

/** A bank world with one record of every record kind, each made by its own verb. */
function recordWorld() {
  const t = settlementWorld();
  const ids = {};
  const { lines } = importLines(t, {
    statementId: 'SR-1',
    entries: [
      { ref: 'R1', amountMinor: 12990, cd: 'DBIT', name: SHOP, ustrd: 'Hosting Oktober', date: '2026-07-15' },
      { ref: 'R2', amountMinor: 3300, cd: 'DBIT', name: 'Bäckerei Morgenrot', ustrd: 'Znüni Team', date: '2026-07-16' },
    ],
  });
  ids.bank_line = lines.R1;
  ids.other_line = lines.R2;
  ids.journal_entry = must(
    postEntry(t.ctx, {
      date: '2026-07-21',
      description: 'Druckpatronen Sonnhalde',
      source: 'manual',
      lines: [
        { account: t.acc('6500'), debit: 4560 },
        { account: t.acc('1020'), credit: 4560 },
      ],
      idempotencyKey: 'sr-entry',
    }),
    'postEntry',
  ).entryId;
  ids.account = must(createAccount(t.ctx, { number: '6599', name: 'Kaffeemaschine Unterhalt', type: 'expense', idempotencyKey: 'sr-acc' }), 'createAccount').accountId;
  ids.bank_rule = must(
    setBankStandard(t.ctx, { bankTxnId: ids.other_line, accountId: t.acc('6500'), taxCode: null, label: 'Znüni Morgenrot', idempotencyKey: 'sr-rule' }),
    'setBankStandard',
  ).standard.id;
  setTemplate(t);
  must(importSettlement(t.ctx, { settlement: julyFile(), idempotencyKey: 'sr-july' }), 'importSettlement');
  ids.settlement_event = t.store.db
    .prepare("SELECT id FROM settlement_feed_event WHERE workspace_id = ? AND event_id = 'zf_tr_0002'")
    .get(t.workspaceId).id;
  const drafted = must(
    governed(t, 'book_bank_line', {
      bankTxnId: ids.bank_line,
      target: { kind: 'accounts', legs: [{ accountId: t.acc('6500'), amountMinor: 12990 }] },
      text: 'Serverkosten Vorschlag',
      idempotencyKey: 'sr-draft',
    }),
    'draft',
  );
  assert.equal(drafted.drafted, true, 'the agent seat drafts');
  ids.vorschlag = drafted.actionId;
  const studio = (name, input) => must(getAction(name).run({ store: t.store, clock: t.clock, ids: t.ids, actor: 'studio' }, { workspaceId: t.workspaceId, ...input }), name);
  const contactId = studio('create_contact', { partyRole: 'customer', name: 'Quellhof Muster', idempotencyKey: 'sr-c' }).contact.id;
  ids.employee = studio('hr_employee_upsert', { employee: { firstName: 'Rahel', lastName: 'Beispielmann', startsOn: '2026-01-01', employmentPct: 100 }, idempotencyKey: 'sr-emp' }).employee.id;
  ids.retainer = studio('retainer_create', { contactId, period: 'quarterly', feeRappen: 300000, includedHours: 0, taxCode: 'UST81', startsOn: '2026-10-01', idempotencyKey: 'sr-ret' }).retainer.id;
  ids.recurring_schedule = studio('create_recurring_schedule', { contactId, name: 'Hallenmiete', lines: [{ description: 'Miete', unitPriceMinor: 80000, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-08-01', idempotencyKey: 'sr-rec' }).schedule.id;
  return { t, ids };
}

const search = (t, q, extra = {}) => must(searchGlobal(t.ctx, { q, limit: 50, ...extra }), `search ${q}`);
const idsOf = (res, kind) => res.results.filter((r) => r.entityKind === kind).map((r) => r.entityId);

/** One query per record kind that finds exactly the seeded record of that kind. */
const PROBES = {
  bank_line: 'wolkenhaus hosting',
  journal_entry: 'druckpatronen',
  account: 'kaffeemaschine',
  bank_rule: 'znüni morgenrot',
  settlement_event: 'zf_tr_0002',
  vorschlag: 'serverkosten',
  employee: 'beispielmann',
  retainer: 'quellhof',
  recurring_schedule: 'hallenmiete',
};

test('W2: the probe map is total over the record kinds, and every record kind has a reader', () => {
  const kinds = SEARCHABLE_RECORD_KINDS.map((d) => d.kind).sort();
  assert.deepEqual(Object.keys(PROBES).sort(), kinds);
  assert.deepEqual(Object.keys(RECORD_READERS).sort(), kinds);
  assert.deepEqual([...SEARCHABLE_KIND_IDS], [...SEARCHABLE_ENTITY_KINDS.map((d) => d.kind), ...SEARCHABLE_RECORD_KINDS.map((d) => d.kind)]);
});

test('W2: every record kind is found by its words, routed to its surface', () => {
  const { t, ids } = recordWorld();
  for (const [kind, q] of Object.entries(PROBES)) {
    const res = search(t, q, { entityKinds: [kind] });
    assert.deepEqual(idsOf(res, kind), [ids[kind]], `${kind} by '${q}': ${JSON.stringify(res.results)}`);
    const hit = res.results[0];
    assert.ok(hit.route.startsWith('/'), `${kind} route ${hit.route}`);
    assert.ok(hit.title.length > 0, `${kind} has a title`);
  }
});

test('W2: token-AND, any order, folded: every word must match, an umlaut matches its plain letter', () => {
  const { t, ids } = recordWorld();
  assert.deepEqual(idsOf(search(t, 'oktober wolkenhaus', { entityKinds: ['bank_line'] }), 'bank_line'), [ids.bank_line]);
  assert.deepEqual(idsOf(search(t, 'zurich hosting', { entityKinds: ['bank_line'] }), 'bank_line'), [ids.bank_line], 'ü folds to u');
  assert.deepEqual(idsOf(search(t, 'wolkenhaus znüni', { entityKinds: ['bank_line'] }), 'bank_line'), [], 'one word missing is no hit');
});

test('W2: an amount in every common spelling finds the line, and a wrong amount does not', () => {
  const { t, ids } = recordWorld();
  for (const q of ['129.90', '129,90', '129.9', '-129.90', 'CHF 129.90', 'Wolkenhaus 129.90']) {
    assert.deepEqual(idsOf(search(t, q, { entityKinds: ['bank_line'] }), 'bank_line'), [ids.bank_line], `amount spelling '${q}'`);
  }
  assert.deepEqual(idsOf(search(t, '33.-', { entityKinds: ['bank_line'] }), 'bank_line'), [ids.other_line], 'whole francs 33.-');
  assert.deepEqual(idsOf(search(t, '129.91', { entityKinds: ['bank_line'] }), 'bank_line'), []);
  // An entry's amount: the line amount of either side.
  assert.deepEqual(idsOf(search(t, '45.60', { entityKinds: ['journal_entry'] }), 'journal_entry'), [ids.journal_entry]);
  // A settlement event by its gross.
  assert.ok(idsOf(search(t, '104,86', { entityKinds: ['settlement_event'] }), 'settlement_event').includes(ids.settlement_event));
});

test('W2: a date in every common spelling finds the line', () => {
  const { t, ids } = recordWorld();
  for (const q of ['15.07.', '15.7.', '15.07.2026', '15.07.26', '2026-07-15', 'Wolkenhaus 15.07.']) {
    assert.ok(idsOf(search(t, q, { entityKinds: ['bank_line'] }), 'bank_line').includes(ids.bank_line), `date spelling '${q}'`);
  }
  assert.ok(!idsOf(search(t, '15.07.2025', { entityKinds: ['bank_line'] }), 'bank_line').includes(ids.bank_line), 'another year is another day');
  assert.deepEqual(idsOf(search(t, '21.07. druckpatronen', { entityKinds: ['journal_entry'] }), 'journal_entry'), [ids.journal_entry]);
});

test('W2: a record hit carries its day, its signed amount and its currency', () => {
  const { t, ids } = recordWorld();
  const hit = search(t, 'wolkenhaus', { entityKinds: ['bank_line'] }).results[0];
  assert.equal(hit.entityId, ids.bank_line);
  assert.equal(hit.date, '2026-07-15');
  assert.equal(hit.amountMinor, -12990, 'money out is negative');
  assert.equal(hit.currency, 'CHF');
  assert.equal(hit.route, '/bank');
});

test('W2: results group by kind, one query across every kind at once', () => {
  const { t, ids } = recordWorld();
  const res = search(t, 'wolkenhaus');
  const kinds = new Set(res.results.map((r) => r.entityKind));
  assert.ok(kinds.has('bank_line'), 'the bank line');
  assert.ok(kinds.has('vorschlag'), 'the Vorschlag on that line names its counterparty');
  assert.ok(res.results.find((r) => r.entityKind === 'vorschlag').entityId === ids.vorschlag);
  assert.deepEqual(res.failedKinds, []);
  assert.deepEqual(res.truncatedKinds, []);
});

test('W2 §H-TENANT: the same words and the same amount in another workspace never cross over', () => {
  const { t, ids } = recordWorld();
  const b = secondWorkspace(t);
  const bankB = must(createBankAccount(b.ctx, { name: 'Konto B', iban: MAIN_IBAN, currency: 'CHF', ledgerAccountId: b.bankId, idempotencyKey: 'sr-bank-b' }), 'bank B').bankAccountId;
  const inBLines = importLines(t, { statementId: 'SR-B', entries: [{ ref: 'RB', amountMinor: 12990, cd: 'DBIT', name: SHOP, ustrd: 'Hosting Oktober', date: '2026-07-15' }] }, { ctx: b.ctx, bankAccountId: bankB }).lines;
  const fromB = must(searchGlobal(b.ctx, { q: 'wolkenhaus 129.90', limit: 50, entityKinds: ['bank_line'] }), 'B finds its own line');
  assert.deepEqual(idsOf(fromB, 'bank_line'), [inBLines.RB], 'B finds its own line and only it');
  const inA = search(t, 'wolkenhaus 129.90', { entityKinds: ['bank_line'] });
  assert.deepEqual(idsOf(inA, 'bank_line'), [ids.bank_line]);
  const inB = must(searchGlobal(b.ctx, { q: 'druckpatronen kaffeemaschine', limit: 50 }), 'search in B');
  assert.deepEqual(inB.results, [], 'B sees none of A\'s records');
  const inBKinds = must(searchGlobal(b.ctx, { q: 'zf_tr_0002', limit: 50 }), 'B settlement');
  assert.deepEqual(inBKinds.results, []);
});

test('W2: a kind the caller cannot read is silently absent', () => {
  const { t } = recordWorld();
  const onlyBooks = { ...t.ctx, capabilities: { assert: (c) => (c === 'read_books' ? { ok: true } : { ok: false, error: 'permission_denied', capability: c }) } };
  const res = must(searchGlobal(onlyBooks, { q: 'wolkenhaus', limit: 50 }), 'search read_books only');
  const kinds = new Set(res.results.map((r) => r.entityKind));
  assert.ok(!kinds.has('bank_line'), 'bank lines need read_sales');
  assert.ok(!kinds.has('bank_rule'), 'rules need read_sales');
  // The Vorschlag matched 'wolkenhaus' only through its bank line, which the join fence keeps from read_books alone.
  assert.ok(!kinds.has('vorschlag'), 'a bank-only word does not reach a Vorschlag without read_sales');
  assert.equal(res.total, res.results.length);
  const own = must(searchGlobal(onlyBooks, { q: 'serverkosten', limit: 50 }), 'search own words');
  assert.ok(own.results.some((r) => r.entityKind === 'vorschlag'), 'Vorschläge need read_books');
});

test('W2 join fence: without read_sales a Vorschlag is not found by a bank-only word and carries no line fields', () => {
  const { t, ids } = recordWorld();
  const onlyBooks = { ...t.ctx, capabilities: { assert: (c) => (c === 'read_books' ? { ok: true } : { ok: false, error: 'permission_denied', capability: c }) } };
  // 'Hosting' is only in the bank line's remittance, never in the Vorschlag's own payload.
  const byBankWord = must(searchGlobal(onlyBooks, { q: 'hosting', limit: 50, entityKinds: ['vorschlag'] }), 'bank-only word');
  assert.deepEqual(byBankWord.results, [], 'the line\'s remittance is not searchable without read_sales');
  const byOwnWord = must(searchGlobal(onlyBooks, { q: 'serverkosten', limit: 50, entityKinds: ['vorschlag'] }), 'own word');
  assert.deepEqual(byOwnWord.results.map((r) => r.entityId), [ids.vorschlag], 'its own text still finds it');
  const hit = byOwnWord.results[0];
  assert.equal(hit.date, undefined, 'no line date');
  assert.equal(hit.amountMinor, undefined, 'no line amount');
  assert.equal(hit.currency, undefined, 'no line currency');
  assert.equal(hit.title, 'Serverkosten Vorschlag', 'the title is the proposal\'s own text, never the counterparty');
  // With read_sales the same word finds it (the fence, not the data, made the difference).
  assert.deepEqual(idsOf(search(t, 'hosting', { entityKinds: ['vorschlag'] }), 'vorschlag'), [ids.vorschlag]);
  // A rule's account (the chart) is fenced the same way: read_sales alone does not search the account name.
  const onlySales = { ...t.ctx, capabilities: { assert: (c) => (c === 'read_sales' ? { ok: true } : { ok: false, error: 'permission_denied', capability: c }) } };
  const rule = must(searchGlobal(onlySales, { q: 'znüni', limit: 50, entityKinds: ['bank_rule'] }), 'rule own words');
  assert.deepEqual(rule.results.map((r) => r.entityId), [ids.bank_rule]);
  const accountWord = t.store.db.prepare("SELECT name FROM account WHERE workspace_id = ? AND number = '6500'").get(t.workspaceId).name;
  const firstWord = accountWord.split(/\s+/)[0];
  const ruleByAccount = must(searchGlobal(onlySales, { q: `morgenrot ${firstWord}`, limit: 50, entityKinds: ['bank_rule'] }), 'rule by account name');
  assert.deepEqual(ruleByAccount.results, [], 'the account name is not searchable without read_books');
});

test('W2: a pure read, it writes not one row', () => {
  const { t } = recordWorld();
  const count = () => t.store.db.prepare('SELECT SUM(n) AS n FROM (SELECT COUNT(*) AS n FROM journal_entry UNION ALL SELECT COUNT(*) FROM agent_action UNION ALL SELECT COUNT(*) FROM bank_txn UNION ALL SELECT COUNT(*) FROM settlement_feed_event UNION ALL SELECT COUNT(*) FROM bank_standard)').get().n;
  const before = count();
  search(t, 'wolkenhaus 129.90 15.07.');
  assert.equal(count(), before);
});

test('W2: the readings of a token (amounts, dates), and punctuation alone finds nothing', () => {
  assert.deepEqual(amountReadings('129.90'), [12990]);
  assert.deepEqual(amountReadings('129,90'), [12990]);
  assert.deepEqual(amountReadings("1'290.90"), [129090]);
  assert.deepEqual(amountReadings('1.290,90'), [129090]);
  assert.deepEqual(amountReadings('1,290.90'), [129090]);
  assert.deepEqual(amountReadings('129.-'), [12900]);
  assert.deepEqual(amountReadings('129'), [12900]);
  assert.deepEqual(amountReadings('1.290'), [129000]);
  assert.deepEqual(amountReadings('abc'), []);
  assert.deepEqual(dateReadings('15.11.'), [{ day: 15, month: 11, year: null }]);
  assert.deepEqual(dateReadings('15.11.2026'), [{ day: 15, month: 11, year: 2026 }]);
  assert.deepEqual(dateReadings('2026-11-15'), [{ day: 15, month: 11, year: 2026 }]);
  assert.deepEqual(dateReadings('31.02.2026'), [], 'no such day');
  assert.deepEqual(dateReadings('32.13.'), []);
  assert.deepEqual(parseRecordQuery('-- ..'), []);
});
