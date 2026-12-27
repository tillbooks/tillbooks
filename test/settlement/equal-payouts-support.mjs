// Test support for A42 section 19, equal payouts of one source (`src/core/settlement/payoutPairs.ts`).
//
// SYNTHETIC BY CONSTRUCTION: the platform ("Kurswerk"), the processor ("Zahlfix"), the payer ("Zahlfix Payments"), the
// customer ("Ida Muster"), every id, day and amount below is invented for these tests. Nothing is derived from any real
// feed, statement or book.

import assert from 'node:assert/strict';

import { importSettlement } from '../../dist/core/settlement/index.js';
import { bookBankLine, listBankInbox } from '../../dist/core/banking/index.js';
import { resolvePossibleDuplicate } from '../../dist/core/banking/duplicateDecision.js';
import { payoutAnswerOf } from '../../dist/core/settlement/payoutPairs.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { settlementWorld, setTemplate, SYSTEM, PROCESSOR, must } from './support.mjs';
import { importLines } from '../banking/bank-inbox-support.mjs';

export const SRC = { system: SYSTEM.toLowerCase(), processor: PROCESSOR.toLowerCase() };
export const PROVIDER = 'Zahlfix Payments';
export const AMOUNT = 10000;

/** `05.` is 5 October 2026; `28.09.` and `2026-12-24` are taken as written. */
export function dayOf(d) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  const m = /^(\d{2})\.(?:(\d{2})\.)?$/.exec(d);
  assert.ok(m, `a day like 05. or 28.09.: ${d}`);
  return `2026-${m[2] ?? '10'}-${m[1]}`;
}

const money = (minor) => (minor / 100).toFixed(2);

/**
 * The feed of a book: one payout per entry of `payouts` (a day, or { day, id, amountMinor, test, noSale }), each with
 * ONE sale the day before it that explains it to the Rappen (8.1 % VAT inside), so booking a payout books that sale.
 */
export function feedOf(payouts) {
  const events = [];
  payouts.forEach((p, i) => {
    const spec = typeof p === 'string' ? { day: p } : p;
    const day = dayOf(spec.day);
    const id = spec.id ?? `po_${i}`;
    const amount = spec.amountMinor ?? AMOUNT;
    const vat = Math.round((amount * 81) / 1081);
    const saleDay = new Date(Date.parse(`${day}T00:00:00.000Z`) - 86_400_000).toISOString().slice(0, 10);
    const refs = { payoutId: id, ...(spec.test === true ? { test: true } : {}) };
    if (spec.noSale !== true) {
      events.push({ id: `sale_${id}`, kind: 'sale', day: saleDay, date: `${saleDay}T09:00:00.000Z`, currency: 'CHF', amount: money(amount), net: money(amount - vat), vat: { code: 'PRODUCER', rate: 8.1, amount: money(vat) }, refs });
    }
    events.push({ id, kind: 'bank_payout', day, date: `${day}T09:00:00.000Z`, currency: 'CHF', amount: money(0 - amount), net: money(0 - amount), vat: null, refs });
  });
  return { schema: 'till-settlement/v1', source: { system: SYSTEM, processor: PROCESSOR }, currency: 'CHF', events };
}

/**
 * A book: the payouts in the feed, the bank lines in the inbox. `lines` entries are a day, or { day, name, iban, ref,
 * amountMinor }; the payer is the provider unless named. `readTo` is the day up to which the bank is read (the
 * statement's last day; by default the day of the last line). `payers: false` leaves the provider unknown.
 */
export function bookOf({ payouts = [], lines = [], readTo, mode = 'breakdown', payers = true, settings = {} } = {}) {
  const t = settlementWorld({ payoutBooking: mode, payers: payers ? PROVIDER : null });
  setTemplate(t);
  for (const [key, value] of Object.entries(settings)) setSetting(t, key, value);
  if (payouts.length > 0) must(importSettlement(t.ctx, { settlement: feedOf(payouts), idempotencyKey: 'eq-feed' }), 'feed');
  const ids = addLines(t, lines, { readTo });
  return { t, lines: ids };
}

let settingSeq = 0;
export function setSetting(t, key, value) {
  settingSeq += 1;
  return must(settingsSet(t.ctx, { key, value, reason: 'equal payouts test', idempotencyKey: `eq-set-${settingSeq}` }), `set ${key}`);
}

let statementSeq = 0;
/** Import bank lines as one statement. Answers their ids in the order given. */
export function addLines(t, lines, { readTo, statementId } = {}) {
  if (lines.length === 0) return [];
  const specs = lines.map((l, i) => {
    const spec = typeof l === 'string' ? { day: l } : l;
    return { ref: spec.ref ?? `L${statementSeq}_${i}`, amountMinor: spec.amountMinor ?? AMOUNT, cd: spec.cd ?? 'CRDT', ...(spec.name === null ? {} : { name: spec.name ?? PROVIDER }), ...(spec.iban !== undefined ? { iban: spec.iban } : {}), ustrd: spec.ustrd ?? 'Auszahlung', date: dayOf(spec.day) };
  });
  statementSeq += 1;
  const days = specs.map((s) => s.date).sort();
  const imported = importLines(t, { statementId: statementId ?? `EQ-${statementSeq}`, from: days[0], to: readTo !== undefined ? dayOf(readTo) : days[days.length - 1], entries: specs });
  const ids = specs.map((s) => imported.lines[s.ref]);
  // A line that arrives for days the book already holds a statement for waits for "Kein Duplikat": the person says so.
  const flagged = new Set(t.store.db.prepare('SELECT bank_txn_id AS id FROM bank_txn_possible_duplicate WHERE workspace_id = ?').all(t.workspaceId).map((r) => r.id));
  for (const id of ids) {
    if (!flagged.has(id)) continue;
    const res = resolvePossibleDuplicate(t.ctx, { bankTxnId: id, decision: 'distinct', idempotencyKey: `eq-distinct-${id}` });
    assert.ok(res.ok || res.error === 'not_flagged' || res.error === 'already_resolved', JSON.stringify(res));
  }
  return ids;
}

export const answerOf = (t, line) => payoutAnswerOf(t.ctx, line);
/** `p2` for the rule's answer, `fixed p2`, `pick` with its reason, `none`, `no_payout`. */
export function said(t, line) {
  const a = answerOf(t, line);
  if (a.kind === 'one') return a.match.row.event_id.replace('po_', 'p');
  if (a.kind === 'fixed') return `fixed ${a.match.row.event_id.replace('po_', 'p')}`;
  if (a.kind === 'pick') return `pick ${a.why}`;
  return a.kind;
}
export const offered = (t, line) => {
  const a = answerOf(t, line);
  return a.kind === 'pick' || a.kind === 'one' ? a.candidates.map((c) => c.row.event_id.replace('po_', 'p')) : [];
};

export const proposalOf = (t, line) => must(listBankInbox(t.ctx, { status: 'all' }), 'inbox').lines.find((l) => l.bankTxnId === line).proposal;

let bookSeq = 0;
/** Book the line with the payout the inbox proposes. */
export function bookProposed(t, line) {
  const p = proposalOf(t, line);
  assert.equal(p.reasonCode, 'payout_breakdown', JSON.stringify(p));
  assert.ok(p.target !== null, `a payout is proposed: ${JSON.stringify(p.reasonParams)}`);
  bookSeq += 1;
  return must(bookBankLine(t.ctx, { bankTxnId: line, target: p.target, idempotencyKey: `eq-book-${bookSeq}` }), 'book');
}

import { planPayout } from '../../dist/core/settlement/index.js';

/** The bookable target of one payout on one line, as the proposal builds it from the plan (a person's pick). */
export function targetFor(t, line, payoutEventId) {
  const row = t.store.db.prepare('SELECT amount_minor AS amountMinor, booking_date AS day FROM bank_txn WHERE id = ?').get(line);
  const planned = planPayout(t.ctx, { ...SRC, payoutEventId, line: { bankTxnId: line, ledgerAccountId: t.acc('1020'), date: row.day, amountMinor: row.amountMinor } });
  if (!planned.ok) return planned;
  return {
    ok: true,
    target: {
      kind: 'accounts',
      legs: planned.legs.map((l) => ({ accountId: l.accountId, amountMinor: l.amountMinor, ...(l.taxCode !== undefined ? { taxCode: l.taxCode } : {}), ...(l.taxAmountMinor !== undefined ? { taxAmountMinor: l.taxAmountMinor } : {}) })),
      settlement: { ...SRC, payoutEventId, planSha256: planned.planSha256 },
    },
  };
}

/** Book the line with the payout a person names (`p3` or its event id). Answers the booking's result, refusals too. */
export function bookWith(t, line, payout, key) {
  const payoutEventId = payout.replace(/^p(\d+)$/, 'po_$1');
  const planned = targetFor(t, line, payoutEventId);
  if (!planned.ok) return planned;
  bookSeq += 1;
  return bookBankLine(t.ctx, { bankTxnId: line, target: planned.target, idempotencyKey: key ?? `eq-pick-${bookSeq}` });
}

/** Book the line as a plain transfer onto the clearing account (what a Buchungsregel does). */
export function bookPlain(t, line, accountNumber = '1095') {
  const row = t.store.db.prepare('SELECT amount_minor AS amountMinor FROM bank_txn WHERE id = ?').get(line);
  bookSeq += 1;
  return must(bookBankLine(t.ctx, { bankTxnId: line, target: { kind: 'accounts', legs: [{ accountId: t.acc(accountNumber), amountMinor: row.amountMinor }] }, idempotencyKey: `eq-plain-${bookSeq}` }), 'book plain');
}

/** Net (debit - credit) on an account number over every posted entry. */
export function netOn(t, number) {
  return t.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n
         FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND a.number = ? AND e.status = 'posted'`,
    )
    .get(t.workspaceId, number).n;
}
