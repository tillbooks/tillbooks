// The text of a settlement booking names its payer, so an agent never reads it (DECISIONS.md, the Umsatz review, point 6;
// `settlement.agent_sees_email`, default `masked`). SYNTHETIC BY CONSTRUCTION: every person, source, id and amount here
// is invented for this file.
//
// THE SWEEP is the point: every READ verb of the registry is run on a book whose settlement bookings carry an invented
// name, once as the owner and once as an agent. Where the owner's answer carries the name, the agent's must not, and the
// list of verbs that carry it for the owner is held, so a reader this file stops reaching fails instead of passing empty.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { importSettlement, setSettlementTemplate, settlementOpenPayouts, settlementPayoutForBankLine } from '../../dist/core/settlement/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { postEntry, reverseEntry, getEntry, journalSummary, listJournal } from '../../dist/core/ledger/index.js';
import { exportJournal } from '../../dist/core/review/exports.js';
import { resolveDropLink } from '../../dist/core/files/dropLink.js';
import { readMemoOf, TEST_KINDS_TEMPLATE, verbEvidenceOf } from '../../dist/core/checklists/index.js';
import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { assertClaimInvariantHolds, importLines } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, secondWorkspace, setTemplate, templateKinds, must, PROCESSOR, SYSTEM } from './support.mjs';

afterEach(assertClaimInvariantHolds);

/** The invented payer. `NAMED` finds the name and the invented address in any answer, whatever surrounds them. */
const PAYER = 'Zwirbelina Quastenfux';
const NAMED = /zwirbelina|quastenfux/i;
const YEAR = { from: '2026-01-01', to: '2026-12-31' };
const JULY = { label: '2026-07', periodStart: '2026-07-01', periodEnd: '2026-07-31' };

/** One sale of 108.10 whose text and refs name the payer, booked against `clearing` by a source of its own. */
function namedSale(t, { system, clearing, day }) {
  must(setSettlementTemplate(t.ctx, { system, processor: PROCESSOR, clearingAccountId: t.acc(clearing), kinds: templateKinds(t), idempotencyKey: `tpl-${system}` }));
  const event = {
    id: `${system}:s1`, kind: 'sale', day, currency: 'CHF', amount: '108.10', net: '100.00', vat: { amount: '8.10', code: 'P', rate: 8.1 },
    description: 'Kauf', counterparty: PAYER, refs: { counterpartyName: PAYER, counterpartyEmail: 'zwirbelina@quastenfux.example', orderId: `order-${system}` },
  };
  const report = must(importSettlement(t.ctx, {
    settlement: { schema: 'till-settlement/v1', source: { system, processor: PROCESSOR }, currency: 'CHF', generatedAt: '2026-10-05T06:00:00.000Z', events: [event] },
    idempotencyKey: `imp-${system}`,
  }));
  const entryId = report.events[0].entryId;
  assert.ok(entryId, JSON.stringify(report.events[0]));
  return entryId;
}

const depsAs = (t, actor) => ({ store: t.store, clock: t.clock, ids: t.ids, actor });
const agentOf = (t) => makeContext(t.store, { workspaceId: t.workspaceId, actor: 'agent', clock: t.clock, ids: t.ids });

/** The bookings of this file carry their payer in the text, as every import wrote it before D319 (`omit` is the default now). */
const withPayerInText = (t) => must(settingsSet(t.ctx, { key: 'settlement.entry_text_payer', value: 'name', reason: 'test world', idempotencyKey: 'payer-in-text' }));

/** Bookings on the clearing account, the Kasse and the bank, one of them reversed, one flagged, one ahead of today. */
function book() {
  const t = settlementWorld();
  withPayerInText(t);
  // A43 §2c: four sources in one book, each with sales of its own.
  must(settingsSet(t.ctx, { key: 'settlement.same_event_again', value: 'book', reason: 'Testfall (erfunden): jede Quelle hat eigene Verkäufe', idempotencyKey: 'own-sales' }));
  must(settingsSet(t.ctx, { key: 'settlement.clearing_on_bank_account', value: 'allow', reason: 'Testfall (erfunden)', idempotencyKey: 'on-bank' }));
  const run = (verb, input) => must(getAction(verb).run(depsAs(t, 'user'), { workspaceId: t.workspaceId, ...input }), verb);
  must(settingsSet(t.ctx, { key: 'costing.account_rules', value: 'on', reason: 'test world', idempotencyKey: 'rules-on' }));
  run('account_axis_rule_set', { accountId: t.acc('3400'), rule: 'required' });
  const entries = {
    clearing: namedSale(t, { system: 'Kurswerk', clearing: '1095', day: '2026-07-03' }),
    cash: namedSale(t, { system: 'Kassenwerk', clearing: '1000', day: '2026-07-04' }),
    bank: namedSale(t, { system: 'Bankwerk', clearing: '1020', day: '2026-07-06' }),
    ahead: namedSale(t, { system: 'Morgenwerk', clearing: '1020', day: '2026-08-05' }),
  };
  entries.reversal = must(reverseEntry(t.ctx, { entryId: entries.clearing, date: '2026-07-08', reason: 'Storno (erfunden)', idempotencyKey: 'rev' })).reversalId;
  entries.manual = must(postEntry(t.ctx, {
    date: '2026-07-09', source: 'manual', description: 'Miete Atelier', idempotencyKey: 'manual',
    lines: [{ account: t.acc('6500'), debit: 5000 }, { account: t.acc('1020'), credit: 5000 }],
  })).entryId;
  run('flag_entry', { entryId: entries.cash, reason: 'Beleg fehlt', idempotencyKey: 'flag' });
  run('comment_entry', { entryId: entries.cash, text: `${PAYER} hat angerufen und will eine Rechnung`, idempotencyKey: 'note' });
  run('sync_publish_enable', { idempotencyKey: 'pub' });
  const { lines } = importLines(t, { statementId: 'ST-1', entries: [{ ref: 'L1', amountMinor: 10810, cd: 'CRDT', date: '2026-07-06', ustrd: 'Sammelgutschrift' }] });
  return { t, run, entries, bankTxnId: lines.L1 };
}

/** The inputs one read verb is asked with: its own properties, filled from what this book holds. */
function inputsOf(action, { t, entries, bankTxnId }) {
  const known = {
    from: YEAR.from, to: YEAR.to, fromDate: YEAR.from, toDate: YEAR.to, periodStart: '2026-07-01', periodEnd: '2026-09-30',
    period: '2026', year: 2026, asOf: YEAR.to, date: '2026-07-31', day: '2026-07-04', bankAccountId: t.bankAccountId, bankTxnId,
    currency: 'CHF', entityId: entries.cash, entityKind: 'journal_entry', horizonMonths: 12, horizonDays: 90, metric: 'revenue', limit: 100,
  };
  const required = action.inputSchema?.required ?? [];
  const has = (k) => Object.hasOwn(action.inputSchema?.properties ?? {}, k);
  const base = Object.fromEntries(required.filter((k) => k in known).map((k) => [k, known[k]]));
  const variants = [base];
  const each = (key, values) => { if (has(key)) for (const v of values) variants.push({ ...base, [key]: v }); };
  each('entryId', Object.values(entries));
  each('accountId', ['1095', '1000', '1020', '3400'].map((n) => t.acc(n)));
  each('code', ['200', '303', '302']);
  each('q', ['Quastenfux', 'zwirbelina@quastenfux.example', 'Kauf']);
  each('query', ['Quastenfux']);
  each('text', ['Quastenfux']);
  each('period', ['2026-07', '2026']);
  // The row facts of list_journal come only when asked for; the folds of journal_summary from a count of one's own.
  each('facts', [true]);
  each('foldFrom', [0, 2]);
  each('queueId', ['review_flag']);
  each('bankTxnId', [bankTxnId]);
  // turnover-2: a chart by customer names who paid (the board and its preference: `turnover-board.test.mjs`).
  if (action.name.startsWith('turnover_')) each('chart', [{ measure: 'turnover', groupBy: 'customer', type: 'table' }, { measure: 'turnover', groupBy: 'month', split: 'customer' }]);
  if (action.name === 'vat_period_checks') for (const v of variants) Object.assign(v, { periodStart: '2026-07-01', periodEnd: '2026-09-30' });
  if (action.name === 'insights_drill') variants.push(...['revenue', 'result', 'gross_margin', 'bank_balance'].map((measure) => ({ chart: { measure, groupBy: 'none', period: 'custom', from: YEAR.from, to: YEAR.to }, limit: 2000 })));
  if (action.name === 'export_statement') variants.push(...['csv', 'pdf'].map((format) => ({ kind: 'ledger', format, accountId: t.acc('1095'), periodStart: YEAR.from, periodEnd: YEAR.to })));
  return variants.map((v) => ({ workspaceId: t.workspaceId, ...v }));
}

/** An answer as text, with the bytes of any exported file read too. */
function textOf(answer) {
  const files = [];
  const plain = JSON.stringify(answer, (key, value) => {
    if (key === 'base64' && typeof value === 'string') files.push(Buffer.from(value, 'base64').toString('utf8'));
    return key === 'base64' ? undefined : value;
  });
  return [plain ?? '', ...files].join('\n');
}

/** One answer of one read verb: ok or not, and whether it carries the name. */
function ask(action, world, actor, input) {
  let answer;
  try {
    answer = action.run(depsAs(world.t, actor), input);
  } catch (e) {
    return { ok: false, named: false, why: String(e) };
  }
  if (answer?.ok !== true) return { ok: false, named: false, why: JSON.stringify(answer) };
  // What was asked is not an answer: an echo of the searched word says nothing.
  const { q: _q, query: _query, ...rest } = answer;
  // `payable_selection` repeats the rule it was asked with, the searched word in it: only that very word is left out.
  if (rest.rule?.q !== undefined && rest.rule.q === input.q) rest.rule = { ...rest.rule, q: undefined };
  return { ok: true, named: NAMED.test(textOf(rest)) };
}

/**
 * Every read verb, asked the same questions as the owner and as an agent: the verbs that name the payer to each, and
 * the questions the owner got an answer to and the agent did not. A failed call names nobody, so a sweep that did not
 * hold this would pass on a reader that merely throws.
 */
function sweep(world) {
  const naming = { owner: new Set(), agent: new Set() };
  const refusedOnlyToAgent = [];
  for (const action of ACTIONS.filter((a) => a.kind === 'read')) {
    for (const input of inputsOf(action, world)) {
      const own = ask(action, world, 'user', input);
      const seen = ask(action, world, 'agent', input);
      if (own.named) naming.owner.add(action.name);
      if (seen.named) naming.agent.add(action.name);
      if (own.named && !seen.ok) refusedOnlyToAgent.push(`${action.name}: ${seen.why}`);
    }
  }
  return { owner: [...naming.owner].sort(), agent: [...naming.agent].sort(), refusedOnlyToAgent };
}

/** The reads that send a settlement booking's text to a person. A verb leaving this list is a reader the sweep lost. */
const OWNER_READS = [
  'attention_list', 'attention_summary', 'axis_missing_list', 'cash_book', 'export_journal', 'export_statement', 'general_ledger', 'get_entry', 'insights_drill', 'journal_summary',
  'liquidity_forecast', 'list_bank_inbox', 'list_journal', 'review_checks', 'review_status', 'search_global', 'sync_stream_read', 'turnover_chart_data', 'turnover_entries', 'turnover_summary',
  'vat_bookings_export', 'vat_period_checks',
];

test('every read verb: the owner reads the payer in the booking, an agent reads it nowhere', () => {
  const world = book();
  const { owner, agent, refusedOnlyToAgent } = sweep(world);
  assert.deepEqual(OWNER_READS.filter((v) => !owner.includes(v)), [], 'the owner reads the full text in each of these');
  assert.deepEqual(refusedOnlyToAgent, [], 'an agent gets an answer wherever the owner does');
  assert.deepEqual(agent, [], 'no read verb names the payer to an agent');
});

test('settlement.agent_sees_email = shown: the agent reads what the owner reads', () => {
  const world = book();
  must(settingsSet(world.t.ctx, { key: 'settlement.agent_sees_email', value: 'shown', reason: 'erfunden', idempotencyKey: 'show' }));
  const { owner, agent } = sweep(world);
  assert.deepEqual(agent, owner);
});

/** A Kontoblatt saved as a report and run by `actor`, its file kept. */
function filedLedger(world, actor, { account = '1000', key = 'file-1' } = {}) {
  const { t, run } = world;
  const report = run('reports_save', {
    name: `Kontoblatt ${account} ${key}`, source: 'general_ledger', format: 'csv', idempotencyKey: `save-${key}`,
    statement: { period: { mode: 'fixed', from: YEAR.from, to: YEAR.to }, compare: 'none', accountId: t.acc(account) },
  }).report;
  const input = { workspaceId: t.workspaceId, reportId: report.id, retain: true, idempotencyKey: key };
  return { input, filed: must(getAction('reports_run').run(depsAs(t, actor), input)) };
}
const read = (t, actor, fileId) => getAction('files_get_content').run(depsAs(t, actor), { workspaceId: t.workspaceId, fileId });
const bytesOf = (answer) => Buffer.from(answer.contentBase64, 'base64').toString('utf8');

test('a Kontoblatt filed by a person: they read the payer in it, an agent gets neither the file nor the repeated run', () => {
  const world = book();
  const { t } = world;
  const { input, filed } = filedLedger(world, 'user');
  assert.match(bytesOf(must(read(t, 'user', filed.documentId))), NAMED);
  const refused = read(t, 'agent', filed.documentId);
  assert.deepEqual([refused.ok, refused.error, refused.reason, refused.setting], [false, 'permission_denied', 'names_payers', 'settlement.agent_sees_email']);
  // The key of the person's run hands back the person's file, so it is no way around the file.
  const again = getAction('reports_run').run(depsAs(t, 'agent'), input);
  assert.deepEqual([again.ok, again.reason], [false, 'names_payers']);
  assert.doesNotMatch(JSON.stringify([refused, again]), NAMED);
  assert.match(bytesOf(must(getAction('reports_run').run(depsAs(t, 'user'), input))), NAMED, 'the person repeats the run as before');
  must(settingsSet(t.ctx, { key: 'settlement.agent_sees_email', value: 'shown', reason: 'erfunden', idempotencyKey: 'show' }));
  assert.match(bytesOf(must(read(t, 'agent', filed.documentId))), NAMED, 'where the company shows the payer, the agent reads the file');
});

test('the filed Kontoblatt stays withheld wherever its bytes hang: filed twice, moved to another record, its report deleted after ten years', () => {
  const world = book();
  const { t, run } = world;
  const { input, filed } = filedLedger(world, 'user');
  const contact = run('create_contact', { partyRole: 'vendor', name: 'Lieferant Erfunden AG', idempotencyKey: 'c1' }).contact.id;
  const withheld = (when) => {
    const files = t.store.db.prepare('SELECT id FROM stored_file WHERE workspace_id = ? ORDER BY id').all(t.workspaceId);
    for (const { id } of files) assert.equal(read(t, 'agent', id).reason, 'names_payers', `${when}: ${id}`);
    return files.length;
  };
  for (const n of [1, 2]) {
    run('post_entry', {
      date: '2026-07-20', source: 'manual', description: `Beleg ${n}`, idempotencyKey: `att-${n}`, attach: [{ fileId: filed.documentId }], ...(n === 2 ? { bookAgain: true } : {}),
      lines: [{ account: t.acc('6500'), debit: 100 * n }, { account: t.acc('1020'), credit: 100 * n }],
    });
  }
  assert.equal(withheld('filed twice'), 3, 'the file belongs to its run (F01, OR 958f), so each booking got a filing of its own');
  run('files_link', { fileId: filed.documentId, entityKind: 'contact', entityId: contact, idempotencyKey: 'move' });
  withheld('moved');
  const del = (clock, idempotencyKey) => getAction('reports_delete').run({ ...depsAs(t, 'user'), clock }, { workspaceId: t.workspaceId, reportId: input.reportId, idempotencyKey });
  assert.equal(del(t.clock, 'del').error, 'retention_locked', 'a kept run is not deleted within its ten years');
  withheld('refused to delete');
  must(del(fixedClock('2037-06-01T00:00:00.000Z'), 'del-late'));
  withheld('report deleted');
  assert.equal(getAction('reports_run').run(depsAs(t, 'agent'), input).reason, 'names_payers', 'nor by the key of the run that is gone');
  assert.match(bytesOf(must(read(t, 'user', filed.documentId))), NAMED, 'the person keeps it');
});

test('a Kontoblatt without a settlement booking, and one an agent ran itself, stay readable for the agent and name nobody', () => {
  const world = book();
  const { t } = world;
  const plain = filedLedger(world, 'user', { account: '6500', key: 'plain' }).filed;
  assert.match(bytesOf(must(read(t, 'agent', plain.documentId))), /Miete Atelier/);
  const own = filedLedger(world, 'agent', { key: 'own' }).filed;
  const text = bytesOf(must(read(t, 'agent', own.documentId)));
  assert.match(text, /2026-07-04/);
  assert.doesNotMatch(text, NAMED);
});

test('get_entry and list_journal say that a text is withheld, for the booking and its storno, and only there', () => {
  const { t, entries } = book();
  const agent = agentOf(t);
  for (const id of [entries.clearing, entries.reversal]) {
    const seen = must(getEntry(agent, { entryId: id })).entry;
    assert.deepEqual([seen.description, seen.descriptionHidden], [null, true]);
    const own = must(getEntry(t.ctx, { entryId: id })).entry;
    assert.match(own.description, NAMED);
    assert.equal('descriptionHidden' in own, false, "the owner's answer has no new key");
  }
  const manual = must(getEntry(agent, { entryId: entries.manual })).entry;
  assert.deepEqual([manual.description, 'descriptionHidden' in manual], ['Miete Atelier', false], 'any other booking keeps its text');
  const list = must(listJournal(agent, YEAR)).entries;
  assert.equal(list.filter((e) => e.descriptionHidden === true).length, 5);
  assert.deepEqual(list.filter((e) => e.descriptionHidden !== true).map((e) => e.description), ['Miete Atelier']);
});

test('review_checks says that a text is withheld, for the booking and its storno, and only there', () => {
  const { t, entries } = book();
  const read = (actor) => new Map(must(getAction('review_checks').run(depsAs(t, actor), { workspaceId: t.workspaceId, period: '2026-07' })).entries.map((e) => [e.entryId, e]));
  const [owner, agent] = [read('user'), read('agent')];
  for (const id of [entries.clearing, entries.cash, entries.bank, entries.reversal]) {
    assert.match(owner.get(id).description, NAMED);
    assert.equal('descriptionHidden' in owner.get(id), false);
    assert.deepEqual([agent.get(id).description, agent.get(id).descriptionHidden], [null, true]);
    assert.equal(agent.get(id).seen, owner.get(id).seen, 'the token of what was seen does not depend on the reader');
  }
  assert.deepEqual([agent.get(entries.manual).description, 'descriptionHidden' in agent.get(entries.manual)], ['Miete Atelier', false]);
});

test('a storno of a storno, and a storno with words of its own, stay withheld', () => {
  const { t, entries } = book();
  const again = must(reverseEntry(t.ctx, { entryId: entries.reversal, date: '2026-07-10', description: `Doch richtig, ${PAYER}`, reason: 'erfunden', idempotencyKey: 'rev-rev' })).reversalId;
  assert.match(must(getEntry(t.ctx, { entryId: again })).entry.description, NAMED);
  assert.equal(must(getEntry(agentOf(t), { entryId: again })).entry.description, null);
});

test('a long list withholds exactly what single reads withhold, stornos at any depth included', () => {
  const { t, entries } = book();
  must(reverseEntry(t.ctx, { entryId: entries.reversal, date: '2026-07-10', reason: 'erfunden', idempotencyKey: 'rev-rev' }));
  // Enough bookings by hand, dated first and last, that the list switches from single questions to the whole set.
  for (let i = 0; i < 60; i += 1) {
    must(postEntry(t.ctx, { date: i % 2 === 0 ? '2026-07-01' : '2026-07-31', source: 'manual', description: `Von Hand ${i}`, idempotencyKey: `m-${i}`, lines: [{ account: t.acc('6500'), debit: 100 }, { account: t.acc('1020'), credit: 100 }] }));
  }
  const agent = agentOf(t);
  const list = must(listJournal(agent, YEAR)).entries;
  assert.equal(list.length, 67);
  assert.equal(list.filter((e) => e.descriptionHidden === true).length, 6);
  for (const e of list) assert.equal(e.description, must(getEntry(agent, { entryId: e.id })).entry.description, e.id);
});

test('the search is no oracle: a guessed name or address finds nothing for an agent', () => {
  const { t } = book();
  const hits = (actor, q) => must(getAction('search_global').run(depsAs(t, actor), { workspaceId: t.workspaceId, q })).results.filter((r) => ['journal_entry', 'settlement_event'].includes(r.entityKind));
  for (const q of ['Quastenfux', 'zwirbelina@quastenfux.example']) {
    assert.ok(hits('user', q).length > 0, `the owner finds ${q}`);
    assert.deepEqual(hits('agent', q), [], `an agent finds nothing for ${q}`);
  }
  assert.ok(hits('agent', 'order-Kurswerk').length > 0, 'the other references stay searchable');
  assert.ok(hits('agent', 'Miete Atelier').length > 0, 'a manual booking stays searchable');
});

test('the journal search, its heads, its order and its folds are no oracle either', () => {
  const { t, entries } = book();
  const agent = agentOf(t);
  const asked = [{ q: 'Quastenfux' }, { q: 'zwirbelina' }, { q: 'Kauf' }, { columns: { text: 'Quastenfux' } }, { columns: { text: 'Kauf*' } }, { columns: { text: '=Kauf' } }];
  for (const filter of asked) {
    if (filter.columns?.text !== '=Kauf') assert.ok(must(listJournal(t.ctx, filter)).entries.length > 0, `the owner finds ${JSON.stringify(filter)}`);
    assert.deepEqual(must(listJournal(agent, filter)).entries, [], `an agent finds nothing for ${JSON.stringify(filter)}`);
    const summary = must(journalSummary(agent, filter));
    assert.deepEqual([summary.count, summary.items, summary.days], [0, [], []]);
  }
  // `!name` may not single the withheld ones out by dropping them: to the agent they hold no such word.
  assert.equal(must(listJournal(agent, { columns: { text: '!Quastenfux' } })).entries.length, must(listJournal(agent)).entries.length);
  // Ordered by text, the withheld ones stand together at the end in the order of the list, whatever they say.
  const byText = must(listJournal(agent, { sort: { by: 'text' } })).entries;
  const plain = must(listJournal(agent, { facts: true })).entries;
  assert.deepEqual(byText.map((e) => e.id), [...plain.filter((e) => e.description !== null), ...plain.filter((e) => e.description === null)].map((e) => e.id));
  // The kind, the amount and the partner say nothing about who paid; a fold names no text to anybody.
  for (const e of plain) if (e.descriptionHidden) assert.equal(e.partner, null, e.id);
  assert.equal(must(listJournal(agent, { from: '2026-07-03', to: '2026-07-03' })).entries[0].id, entries.clearing);
  for (const ctx of [t.ctx, agent]) {
    const folds = must(journalSummary(ctx, { foldFrom: 2, limit: 500 })).items.filter((i) => 'fold' in i);
    assert.doesNotMatch(JSON.stringify(folds), NAMED);
    assert.doesNotMatch(JSON.stringify(folds), /Kauf|description/);
  }
});

test('the cash book filter is no oracle either', () => {
  const { t } = book();
  const rows = (actor, text) => must(getAction('cash_book').run(depsAs(t, actor), { workspaceId: t.workspaceId, ...YEAR, text })).rows.length;
  assert.equal(rows('user', 'Quastenfux'), 1);
  assert.equal(rows('agent', 'Quastenfux'), 0);
});

test('the journal export says how many texts it withheld, and a sign-off reads the same for both', () => {
  const { t } = book();
  const agent = agentOf(t);
  const own = must(exportJournal(t.ctx, { period: '2026-07' }));
  const seen = must(exportJournal(agent, { period: '2026-07' }));
  assert.equal('descriptionsHidden' in own, false);
  assert.equal(seen.descriptionsHidden, 4);
  assert.deepEqual([seen.baseDebitMinor, seen.baseCreditMinor, seen.lineCount], [own.baseDebitMinor, own.baseCreditMinor, own.lineCount]);
  // The checklist anchor hashes the books, not what this reader may see: a person's sign-off is not stale to an agent.
  const evidence = (ctx) => verbEvidenceOf(ctx, 'export_journal', JULY, readMemoOf(ctx, TEST_KINDS_TEMPLATE, JULY));
  assert.deepEqual(evidence(agent), evidence(t.ctx));
  assert.doesNotMatch(JSON.stringify(evidence(agent)), NAMED);
  // The verb cannot be talked into the stored texts.
  const forced = must(getAction('export_journal').run(depsAs(t, 'agent'), { workspaceId: t.workspaceId, period: '2026-07', asStored: true, internal: { asStored: true } }));
  assert.doesNotMatch(textOf(forced), NAMED);
});

test('a drop link read by an agent names no payer', () => {
  const { t, run, entries } = book();
  const { token } = run('files_drop_link', { target: { kind: 'journal_entry', id: entries.clearing }, idempotencyKey: 'drop' });
  assert.match(must(resolveDropLink(t.ctx, token)).link.target.text, NAMED);
  assert.equal(must(resolveDropLink(agentOf(t), token)).link.target.text, null);
});

test('an asset account that drifts because of a settlement booking names no payer to an agent', () => {
  const { t, run } = book();
  const category = run('asset_category_create', {
    code: 'MASCH', name: 'Maschinen', depreciationMethod: 'straight_line', usefulLifeMonths: 60, glAssetAccountId: t.acc('1500'), glAccumDeprAccountId: t.acc('1509'), glDeprExpenseAccountId: t.acc('6800'), idempotencyKey: 'cat',
  }).category.id;
  const asset = run('asset_create', { categoryId: category, name: 'Presse', acquisitionDate: '2026-02-10', acquisitionCostRappen: 100000, idempotencyKey: 'asset' }).asset.id;
  run('asset_acquire', { assetId: asset, date: '2026-02-10', acquisitionCostRappen: 100000, creditAccountId: t.acc('1020'), idempotencyKey: 'acq' });
  namedSale(t, { system: 'Anlagewerk', clearing: '1500', day: '2026-07-07' });
  const report = (actor) => textOf(must(getAction('asset_reconciliation_report').run(depsAs(t, actor), { workspaceId: t.workspaceId, asOf: YEAR.to })));
  assert.match(report('user'), NAMED);
  assert.doesNotMatch(report('agent'), NAMED);
});

test('the VAT difference of a period names no payer', () => {
  const { t } = book();
  // A fee the owner's template books straight onto 2200 with no code: the form does not carry it, so it is the difference.
  const system = 'Steuerwerk';
  must(setSettlementTemplate(t.ctx, { system, processor: PROCESSOR, clearingAccountId: t.acc('1095'), kinds: { ...templateKinds(t), service_fee: { action: 'book', accountId: t.acc('2200') } }, idempotencyKey: 'tpl-vat' }));
  const event = { id: 'st:1', kind: 'service_fee', day: '2026-07-11', currency: 'CHF', amount: '-5.00', net: '-5.00', vat: null, description: 'Kauf', counterparty: PAYER };
  must(importSettlement(t.ctx, { settlement: { schema: 'till-settlement/v1', source: { system, processor: PROCESSOR }, currency: 'CHF', generatedAt: '2026-10-05T06:00:00.000Z', events: [event] }, idempotencyKey: 'imp-vat' }));
  const rows = (actor) => must(getAction('vat_period_checks').run(depsAs(t, actor), { workspaceId: t.workspaceId, periodStart: '2026-07-01', periodEnd: '2026-09-30' })).difference.rows;
  assert.match(JSON.stringify(rows('user')), NAMED);
  assert.equal(rows('agent').length, rows('user').length);
  assert.doesNotMatch(JSON.stringify(rows('agent')), NAMED);
});

test('a settlement line on a project names no payer in the project drilldown', () => {
  const { t, run, entries } = book();
  const contact = run('create_contact', { partyRole: 'customer', name: 'Bauherrschaft Erfunden AG', idempotencyKey: 'pc' }).contact.id;
  const projectId = run('project_create', { name: 'Umbau', contactId: contact, idempotencyKey: 'pp' }).project.id;
  // No import puts a project on a line today, so the test world writes the column itself (its triggers dropped).
  for (const { name } of t.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'journal_line'").all()) t.store.db.exec(`DROP TRIGGER ${name}`);
  t.store.db.prepare('UPDATE journal_line SET project_id = ? WHERE entry_id = ? AND account_id = ?').run(projectId, entries.cash, t.acc('3400'));
  const drill = (actor) => textOf(must(getAction('costing_drilldown').run(depsAs(t, actor), { workspaceId: t.workspaceId, projectId, component: 'revenue' })));
  assert.match(drill('user'), NAMED);
  assert.match(drill('agent'), /"amountMinor":10000/);
  assert.doesNotMatch(drill('agent'), NAMED);
});

test('a settlement of one workspace hides nothing in another', () => {
  const { t } = book();
  const b = secondWorkspace(t);
  const entryId = must(postEntry(b.ctx, {
    date: '2026-07-09', source: 'manual', description: 'Eigene Miete', idempotencyKey: 'b-manual',
    lines: [{ account: b.acc('6500'), debit: 5000 }, { account: b.acc('1020'), credit: 5000 }],
  })).entryId;
  const agentB = makeContext(t.store, { workspaceId: b.workspaceId, actor: 'agent', clock: t.clock, ids: t.ids });
  assert.equal(must(getEntry(agentB, { entryId })).entry.description, 'Eigene Miete');
});

/** A payout that reached the bank, a payout of 0.00 and an open event no bank line carries, each with the payer in its words. */
function payouts() {
  const t = settlementWorld({ payoutBooking: 'breakdown' });
  setTemplate(t);
  const ev = (id, kind, day, amount, net, vat, refs, description) => ({
    id, kind, day, date: `${day}T09:00:00.000Z`, currency: 'CHF', amount, net, vat: vat === null ? null : { code: 'P', rate: 8.1, amount: vat }, refs,
    ...(description === undefined ? {} : { description }),
  });
  const bank = { payoutId: 'zf_po_81' };
  const zero = { payoutId: 'zf_po_80' };
  must(importSettlement(t.ctx, {
    settlement: {
      schema: 'till-settlement/v1', source: { system: SYSTEM, processor: PROCESSOR }, currency: 'CHF',
      events: [
        ev('kw:sale:79', 'sale', '2026-07-01', '54.05', '50.00', '4.05', {}, `Kurs für ${PAYER}`),
        ev('kw:sale:80', 'sale', '2026-07-02', '108.10', '100.00', '8.10', zero, `Kurs für ${PAYER}`),
        ev('zf_tr_80', 'third_party_payout', '2026-07-02', '-108.10', '-108.10', null, zero, `Weiterleitung, ${PAYER}`),
        ev('zf_po_80', 'bank_payout', '2026-07-03', '0.00', '0.00', null, zero),
        ev('kw:sale:81', 'sale', '2026-07-06', '216.20', '200.00', '16.20', { ...bank, invoiceNumber: 'V-81' }, `Kurs für ${PAYER}`),
        ev('zf_fee_81', 'processing_fee', '2026-07-06', '-6.20', '-6.20', null, bank),
        ev('zf_po_81', 'bank_payout', '2026-07-08', '-210.00', '-210.00', null, bank),
      ],
    },
    idempotencyKey: 'imp-payouts',
  }));
  const line = importLines(t, {
    statementId: 'ZF-2026-07', from: '2026-07-01', to: '2026-07-31',
    entries: [{ ref: 'PO81', amountMinor: 21000, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung zf_po_81', date: '2026-07-08' }],
  }).lines.PO81;
  return { t, line };
}

test('the parts of a payout name no payer to an agent, and the plan it could book is the same plan', () => {
  const { t, line } = payouts();
  const agent = agentOf(t);
  const read = (ctx) => {
    const open = must(settlementOpenPayouts(ctx));
    const match = must(settlementPayoutForBankLine(ctx, { bankTxnId: line }));
    return { open, match, parts: [...open.payouts, ...open.openEvents].flatMap((p) => p.plan.members).concat(match.matches.flatMap((m) => m.composition.events)) };
  };
  const own = read(t.ctx);
  const seen = read(agent);
  // Each of the three places that build a part is on the book, or the masking of one would go untested.
  assert.equal(own.open.payouts.length, 1);
  assert.equal(own.open.openEvents.length, 1);
  assert.equal(own.match.match, 'one');
  const named = (members) => members.filter((m) => NAMED.test(m.description ?? '')).map((m) => m.eventId).sort();
  const inPayout = (members, yes) => members.filter((m) => m.inPayout === yes);
  assert.deepEqual(named(inPayout(own.open.payouts[0].plan.members, true)), ['kw:sale:80', 'zf_tr_80'], 'the payout itself');
  assert.deepEqual(named(inPayout(own.open.payouts[0].plan.members, false)), ['kw:sale:79'], 'an open event that rides along');
  assert.ok(named(own.open.openEvents[0].plan.members).includes('kw:sale:79'), 'an open event no bank line carries');
  assert.deepEqual(named(own.match.matches[0].composition.events), ['kw:sale:81'], 'the payout of the bank line');
  assert.equal(NAMED.test(JSON.stringify(seen)), false, 'neither read names the payer to an agent');
  // It says what it withholds, and only where there are words; everything else reads as the owner reads it.
  const plain = ({ description: _d, descriptionHidden: _h, ...rest }) => rest;
  assert.deepEqual(seen.parts.map(plain), own.parts.map(plain));
  assert.deepEqual(seen.parts.map((m) => m.descriptionHidden === true), own.parts.map((m) => m.description !== null));
  assert.ok(own.parts.every((m) => m.descriptionHidden === undefined));
  const digests = (r) => [...r.open.payouts, ...r.open.openEvents].map((p) => p.plan.planSha256);
  assert.deepEqual(digests(seen), digests(own));
  // The bank inbox carries the plan's proposal: it names nobody either.
  assert.equal(NAMED.test(JSON.stringify(must(getAction('list_bank_inbox').run(depsAs(t, 'agent'), { workspaceId: t.workspaceId, status: 'all' })))), false);
  must(settingsSet(t.ctx, { key: 'settlement.agent_sees_email', value: 'shown', reason: 'test', idempotencyKey: 'shown-payouts' }));
  assert.deepEqual(read(agent).parts, own.parts, 'shown: the agent reads what the owner reads');
});

test('a note on a withheld booking keeps who and when and loses its words; what TILL prepared stays', () => {
  const { t, entries } = book();
  t.store.db.prepare("INSERT INTO entry_review (id, workspace_id, entry_id, kind, status, comment, reviewer, source, created_at) VALUES ('er_x', ?, ?, 'flag', 'flagged', 'missing_tax_code: account 3400', 'user', 'prepare', '2026-10-05T07:00:00.000Z')").run(t.workspaceId, entries.cash);
  const own = must(getEntry(t.ctx, { entryId: entries.cash })).notes;
  const seen = must(getEntry(agentOf(t), { entryId: entries.cash })).notes;
  assert.ok(own.some((n) => NAMED.test(n.text)), 'the owner reads it');
  assert.deepEqual(seen.map((n) => [n.id, n.by, n.at, n.kind]), own.map((n) => [n.id, n.by, n.at, n.kind]));
  assert.deepEqual(seen.map((n) => n.source === 'prepare' ? n.text : [n.text, n.textHidden]), own.map((n) => n.source === 'prepare' ? n.text : [null, true]));
  assert.equal(must(getEntry(agentOf(t), { entryId: entries.manual })).notes.length, 0);
});
