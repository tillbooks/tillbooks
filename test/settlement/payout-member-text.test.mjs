// Payout member text (22.11.2026, after the UI pilot D218): the processor's own words for each event of a payout
// (the till-settlement/v1 `description`) are kept on the observed record, carried through the payout's
// composition and its plan, and read by the Studio to name a payout's part ("V-2291 Kurs Aquarell") instead of
// "Verkauf 16.11.". The text is DISPLAY ONLY: it never changes `planSha256`, a leg, a line or an entry text, so the
// same feed with and without descriptions books exactly the same.
//
// SYNTHETIC BY CONSTRUCTION: the platform ("Kurswerk"), the processor ("Zahlfix"), every id, day, amount and text
// below is invented for this file.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { importSettlement, planPayout, settlementOpenPayouts, settlementPayoutForBankLine, settlementFromTable, bookSettlementPayout } from '../../dist/core/settlement/index.js';
import { bookBankLine, listBankInbox } from '../../dist/core/banking/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { settlementWorld, setTemplate, SYSTEM, PROCESSOR, must } from './support.mjs';
import { importLines, assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';

afterEach(assertClaimInvariantHolds);

const SRC = { system: SYSTEM.toLowerCase(), processor: PROCESSOR.toLowerCase() };

const ev = (id, kind, day, amount, net, vat, refs, description) => ({
  id,
  kind,
  day,
  date: `${day}T09:00:00.000Z`,
  currency: 'CHF',
  amount,
  net,
  vat: vat === null ? null : { code: 'PRODUCER', rate: 8.1, amount: vat },
  refs,
  ...(description !== undefined ? { description } : {}),
});

/**
 * One invented payout zf_po_7702 of -30.38 on 02.10 (on the bank 03.10): a sale 216.20 (16.20 VAT), its card fee
 * -6.50, the coach's share -180.00, a taxed service fee -1.08 (0.08), a hold -5.00 and an untaxed fee -1.04 in
 * October (sum 30.38, with the hold on the clearing account). A payout of 0.00 on 14.09 with a sale 108.10 and its
 * transfer -108.10. `texts: false` drops every description: the same money, no words.
 */
function feed({ texts = true } = {}) {
  const p = { payoutId: 'zf_po_7702' };
  const z = { payoutId: 'zf_po_7701' };
  const d = (s) => (texts ? s : undefined);
  return {
    schema: 'till-settlement/v1',
    source: { system: SYSTEM, processor: PROCESSOR },
    currency: 'CHF',
    events: [
      ev('kw:sale:7701', 'sale', '2026-09-10', '108.10', '100.00', '8.10', { ...z, invoiceNumber: 'V-1100' }, d('Kurs Linolschnitt')),
      ev('zf_tr_7701', 'third_party_payout', '2026-09-11', '-108.10', '-108.10', null, z, d('Weiterleitung Kursleitung Erfunden')),
      ev('zf_po_7701', 'bank_payout', '2026-09-14', '0.00', '0.00', null, z, d('Auszahlung 0.00')),
      ev('kw:sale:7702', 'sale', '2026-09-29', '216.20', '200.00', '16.20', { ...p, invoiceNumber: 'V-2291' }, d('Kurs Aquarell')),
      ev('zf_fee_7702', 'processing_fee', '2026-09-29', '-6.50', '-6.50', null, p, d('Kartengebühr')),
      ev('zf_tr_7702', 'third_party_payout', '2026-09-30', '-180.00', '-180.00', null, p, d('Weiterleitung Kursleitung Erfunden')),
      ev('zf_sf_7702', 'service_fee', '2026-10-01', '-1.08', '-1.00', '-0.08', p, d('Plattformgebühr Oktober')),
      ev('zf_res_7702', 'reserve', '2026-10-01', '-5.00', '-5.00', null, p, d('Reserve')),
      ev('zf_sf_7703', 'service_fee', '2026-10-01', '-1.04', '-1.04', null, p),
      ev('zf_po_7702', 'bank_payout', '2026-10-02', '-30.38', '-30.38', null, p, d('Auszahlung Oktober')),
    ],
  };
}

function world({ texts = true, mode = 'breakdown' } = {}) {
  const t = settlementWorld({ payoutBooking: mode });
  setTemplate(t);
  must(importSettlement(t.ctx, { settlement: feed({ texts }), idempotencyKey: 'mt-import' }), 'import');
  const line = importLines(t, {
    statementId: 'ZF-2026-10',
    from: '2026-10-01',
    to: '2026-10-31',
    entries: [{ ref: 'PO7702', amountMinor: 3038, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung zf_po_7702', date: '2026-10-03' }],
  }).lines.PO7702;
  return { t, line };
}

const proposalOf = (t, line) => must(listBankInbox(t.ctx, { status: 'all' }), 'inbox').lines.find((l) => l.bankTxnId === line).proposal;
const descriptionOf = (t, eventId) =>
  t.store.db.prepare('SELECT description FROM settlement_feed_event WHERE workspace_id = ? AND event_id = ?').get(t.workspaceId, eventId).description;

test('the observed record keeps each event\'s description, NULL when the feed states none', () => {
  const { t } = world();
  assert.equal(descriptionOf(t, 'kw:sale:7702'), 'Kurs Aquarell');
  assert.equal(descriptionOf(t, 'zf_fee_7702'), 'Kartengebühr');
  assert.equal(descriptionOf(t, 'zf_sf_7703'), null, 'no description stated: NULL, never an empty text');
  const bare = world({ texts: false }).t;
  assert.equal(descriptionOf(bare, 'kw:sale:7702'), null);
});

test('the first sighting\'s words stay: a later import with another description changes nothing and books nothing', () => {
  const { t } = world();
  const before = t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(t.workspaceId).n;
  const changed = feed();
  changed.events = changed.events.map((e) => (e.id === 'kw:sale:7702' ? { ...e, description: 'Kurs Aquarell (umbenannt)' } : e));
  const again = must(importSettlement(t.ctx, { settlement: changed, idempotencyKey: 'mt-import-2' }));
  assert.equal(again.booked, 0);
  assert.ok(!again.events.some((e) => e.outcome === 'refused' && e.code === 'event_amended'), 'a new text is no amendment of the money');
  assert.equal(descriptionOf(t, 'kw:sale:7702'), 'Kurs Aquarell', 'the observed record is append-only');
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(t.workspaceId).n, before);
});

test('settlement_payout_for_bank_line carries each member\'s description beside its invoice number, on MCP and REST alike', () => {
  const { t, line } = world();
  const direct = must(settlementPayoutForBankLine(t.ctx, { bankTxnId: line }));
  assert.equal(direct.matches.length, 1);
  const events = direct.matches[0].composition.events;
  const sale = events.find((e) => e.eventId === 'kw:sale:7702');
  assert.equal(sale.invoiceNumber, 'V-2291');
  assert.equal(sale.description, 'Kurs Aquarell');
  assert.equal(events.find((e) => e.eventId === 'zf_sf_7703').description, null);
  const mcp = getAction('settlement_payout_for_bank_line').run(t.deps, { workspaceId: t.workspaceId, bankTxnId: line });
  assert.equal(mcp.ok, true, JSON.stringify(mcp));
  assert.deepEqual(mcp.matches, direct.matches);
  const rest = handleRest('settlement_payout_for_bank_line', { workspaceId: t.workspaceId, bankTxnId: line }, t.deps);
  assert.equal(rest.status, 200, JSON.stringify(rest.body));
  assert.deepEqual(rest.body.matches, direct.matches);
});

test('the plan\'s members carry the description, for the bank line\'s payout and for a payout of 0.00 (settlement_open_payouts)', () => {
  const { t, line } = world();
  const proposal = proposalOf(t, line);
  const plan = must(planPayout(t.ctx, { ...SRC, payoutEventId: 'zf_po_7702', line: { bankTxnId: line, ledgerAccountId: t.acc('1020'), date: '2026-10-03', amountMinor: 3038 } }));
  assert.equal(plan.planSha256, proposal.target.settlement.planSha256, 'the plan read here is the one the proposal names');
  assert.equal(plan.members.find((m) => m.eventId === 'kw:sale:7702').description, 'Kurs Aquarell');
  assert.equal(plan.members.find((m) => m.eventId === 'zf_sf_7703').description, null);
  const open = must(settlementOpenPayouts(t.ctx)).payouts.find((p) => p.payoutEventId === 'zf_po_7701');
  assert.ok(open !== undefined, 'the payout of 0.00 is a Pendenz');
  assert.deepEqual(open.plan.members.map((m) => [m.eventId, m.description]), [
    ['kw:sale:7701', 'Kurs Linolschnitt'],
    ['zf_tr_7701', 'Weiterleitung Kursleitung Erfunden'],
  ]);
  const viaMcp = getAction('settlement_open_payouts').run(t.deps, { workspaceId: t.workspaceId });
  assert.equal(viaMcp.ok, true, JSON.stringify(viaMcp));
  assert.equal(viaMcp.payouts.find((p) => p.payoutEventId === 'zf_po_7701').plan.members[0].description, 'Kurs Linolschnitt');
});

/** Every posted entry of the workspace, its head and its lines, in posting order: what the books carry. */
const journalOf = (t) =>
  t.store.db
    .prepare('SELECT id, date, description, status FROM journal_entry WHERE workspace_id = ? ORDER BY rowid')
    .all(t.workspaceId)
    .map((e) => ({
      head: { date: e.date, description: e.description, status: e.status },
      // Every column of every line, the row's own ids and stamps aside, the account by its number.
      lines: t.store.db
        .prepare('SELECT a.number AS account_number, l.* FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.rowid')
        .all(e.id)
        .map((l) => Object.fromEntries(Object.entries(l).filter(([k]) => k !== 'id' && !k.endsWith('_id') && !k.endsWith('_at')))),
    }));

for (const mode of ['breakdown', 'members_via_clearing']) {
  test(`[INVARIANT] the words never reach the money (${mode}): the same feed with and without descriptions has the same planSha256, legs and posted journal`, () => {
    const withText = world({ mode });
    const without = world({ texts: false, mode });
    const a = proposalOf(withText.t, withText.line);
    const b = proposalOf(without.t, without.line);
    assert.equal(a.target.settlement.planSha256, b.target.settlement.planSha256, 'planSha256 excludes the member text');
    assert.deepEqual(a.target, b.target, 'the proposal\'s target (the legs the booking compares) is the same');
    assert.ok(!JSON.stringify(a.target).includes('Aquarell'), 'no member text rides in the target a booking sends back');
    const zeroA = must(settlementOpenPayouts(withText.t.ctx)).payouts.find((p) => p.payoutEventId === 'zf_po_7701').plan;
    const zeroB = must(settlementOpenPayouts(without.t.ctx)).payouts.find((p) => p.payoutEventId === 'zf_po_7701').plan;
    assert.equal(zeroA.planSha256, zeroB.planSha256, 'a payout of 0.00 too');
    assert.deepEqual(zeroA.entries, zeroB.entries);

    // Book both payouts in both worlds (the 0.00 payout through book_settlement_payout, the other with its bank
    // line), then compare EVERYTHING posted: each entry's date, text and status, each line's account, amounts, code, memo.
    const bookAll = ({ t, line }, zero) => {
      must(bookSettlementPayout(t.ctx, { ...SRC, payoutEventId: 'zf_po_7701', planSha256: zero.planSha256, idempotencyKey: 'mt-zero' }), 'book 0.00');
      must(bookBankLine(t.ctx, { bankTxnId: line, target: proposalOf(t, line).target, idempotencyKey: 'mt-book' }), 'book line');
      return journalOf(t);
    };
    const postedA = bookAll(withText, zeroA);
    const postedB = bookAll(without, zeroB);
    if (mode === 'members_via_clearing') assert.ok(postedA.length >= 4, `member entries were posted (${postedA.length})`);
    assert.ok(postedA.length >= 2);
    assert.deepEqual(postedA, postedB, 'the posted journal is the same with and without the words');
    for (const needle of ['Aquarell', 'Linolschnitt', 'Kartengebühr', 'Plattformgebühr']) {
      assert.ok(!JSON.stringify(postedA).includes(needle), `no member text (${needle}) in any posted entry or line`);
    }
  });
}

// Follow-up (critic of the member text): the proposal names the event each member leg books, so the Studio names a
// part by its own event, never by another event of the same amount. Display only: the booking drops it.
test('[INVARIANT] the payout proposal names each member leg\'s event; the eventId never changes what books', () => {
  const proposed = world();
  const target = proposalOf(proposed.t, proposed.line).target;
  const plan = must(planPayout(proposed.t.ctx, { ...SRC, payoutEventId: 'zf_po_7702', line: { bankTxnId: proposed.line, ledgerAccountId: proposed.t.acc('1020'), date: '2026-10-03', amountMinor: 3038 } }));
  assert.deepEqual(target.legs.map((l) => l.eventId), plan.legs.map((l) => l.eventId), 'each leg names the event the plan books on it');
  const members = target.legs.filter((l) => l.accountId !== proposed.t.acc('1095'));
  assert.ok(members.length >= 2, `the line entry's members are legs (${members.length})`);
  assert.ok(members.every((l) => typeof l.eventId === 'string' && l.eventId.length > 0), 'every member leg names its event');
  assert.equal(target.legs.find((l) => l.accountId === proposed.t.acc('1095'))?.eventId, undefined, 'the clearing leg names none');

  // The same booking three ways: as proposed, the ids stripped (an older draft), every id wrong.
  const stripped = world();
  const wrong = world();
  const bookWith = ({ t, line }, edit) => {
    const legs = proposalOf(t, line).target.legs.map(edit);
    must(bookBankLine(t.ctx, { bankTxnId: line, target: { ...proposalOf(t, line).target, legs }, idempotencyKey: 'mt-ev' }), 'book');
    return journalOf(t);
  };
  const asProposed = bookWith(proposed, (l) => l);
  const withoutIds = bookWith(stripped, ({ eventId, ...rest }) => rest);
  const wrongIds = bookWith(wrong, (l) => (l.eventId === undefined ? l : { ...l, eventId: 'zz_not_an_event' }));
  assert.ok(asProposed.length >= 1);
  assert.deepEqual(withoutIds, asProposed, 'a target without the ids books the same');
  assert.deepEqual(wrongIds, asProposed, 'a target with wrong ids books the same: the booking never reads them');
});

test('an old-shape book (no description column) opens, gains the column, and reads its events with no words', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-membertext-'));
  const file = join(dir, 'till.db');
  try {
    const t = settlementWorld({ location: file, payoutBooking: 'breakdown' });
    setTemplate(t);
    must(importSettlement(t.ctx, { settlement: feed(), idempotencyKey: 'mt-old' }));
    t.store.close();
    const raw = new Database(file);
    raw.exec('ALTER TABLE settlement_feed_event DROP COLUMN description');
    const cols = () => raw.prepare("SELECT name FROM pragma_table_info('settlement_feed_event')").all().map((c) => c.name);
    assert.equal(cols().includes('description'), false, 'the fixture really is the old shape');
    raw.close();
    const store = new SqliteStore({ location: file, clock: fixedClock('2026-10-05T08:00:00.000Z') });
    try {
      const names = store.db.prepare("SELECT name FROM pragma_table_info('settlement_feed_event')").all().map((c) => c.name);
      assert.equal(names.includes('description'), true, 'the column exists after open (ADDITIVE_COLUMNS)');
      const ctx = makeContext(store, { workspaceId: t.workspaceId, actor: 'user_1', clock: fixedClock('2026-10-05T08:00:00.000Z'), ids: t.ids });
      const open = must(settlementOpenPayouts(ctx)).payouts[0];
      assert.deepEqual(open.plan.members.map((m) => m.description), [null, null], 'an event observed before reads no words');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the table door: a Stripe export\'s description column reaches the observed record (synthetic fixture)', () => {
  const t = settlementWorld();
  setTemplate(t);
  const csv = [
    'balance_transaction_id,created,available_on,currency,gross,fee,net,reporting_category,description',
    'txn_mt0000000001,2026-08-03 09:00:00,2026-08-05 00:00:00,chf,216.20,6.57,209.63,charge,Kurs Aquarell Erfunden',
  ].join('\n');
  const doc = must(settlementFromTable(t.ctx, { system: SYSTEM, processor: PROCESSOR, content: csv })).settlement;
  must(importSettlement(t.ctx, { settlement: doc, idempotencyKey: 'mt-table' }));
  assert.equal(descriptionOf(t, 'txn_mt0000000001'), 'Kurs Aquarell Erfunden');
  assert.equal(descriptionOf(t, 'txn_mt0000000001:fee'), 'fee: Kurs Aquarell Erfunden', 'the fee row is named by its sale');
});
