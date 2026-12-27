// @ts-nocheck
/**
 * Non-author money check of V1 as rebuilt from the paper (head fadc51c11): a customer's Skonto weighs what is left of
 * each line, stores its parts (`payment_skonto_part`) and is read back. Report: `docs/critics/skonto-parts-r1.md`.
 *
 * `CONFIRMED ...` tests pass and pin what was measured. `DEFECT ...` tests fail ON PURPOSE, one per proven finding, with
 * the hand-computed figures in a comment. Invented data only: Velowerk Sihl (Saldo, Reparatur 5,3 % on 3400, Handel
 * 2,1 % on 3200), Atelier Lindenhof GmbH (effektiv), Kundin Muster AG. 1'000.00 on each account at 8,1 % is 2'162.00.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { getAction } from '../../dist/api/registry.js';
import { velowerk, book, must, ACTIVITIES } from './velowerk-world.mjs';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const TWO = [['3400', 100_000], ['3200', 100_000]];
const parts = (w, ws = w.workspaceId) =>
  w.store.db
    .prepare(
      `SELECT p.id, a.number AS n, p.net_minor AS net, p.tax_minor AS tax, p.base_net_minor AS bnet, p.base_tax_minor AS btax, p.line_positions AS pos,
              p.given_reason AS reason, p.journal_line_id AS line, p.allocation_id AS alloc, p.payment_id AS pay, p.target_id AS target, p.account_id AS acc
         FROM payment_skonto_part p JOIN account a ON a.id = p.account_id WHERE p.workspace_id = ? ORDER BY p.rowid`,
    )
    .all(ws);
const short = (w) => parts(w).map((p) => `${p.n} ${p.net}/${p.tax}`);
const credit = (w, id, position, quantityMilli) => {
  const c = w.do('create_credit_note', { fromInvoiceId: id, mode: 'partial', lines: [{ position, quantityMilli }], reason: 'Retour' });
  w.do('issue_credit_note', { creditNoteId: c.document.id });
  return c.document.id;
};
const withoutPosition = (w, creditNoteId) => w.store.db.prepare('UPDATE document_line SET credited_line_position = NULL WHERE document_id = ?').run(creditNoteId);
const bal = (w, number, ws = w.workspaceId) =>
  w.store.db
    .prepare('SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS b FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.workspace_id = ? AND a.number = ?')
    .get(ws, number).b;
const suggest = (w, id, amountMinor, more = {}) => w.call('suggest_payment_matches', { documentIds: [id], amountMinor, rest: 'skonto', counterpartyId: w.customer, date: '2026-05-25', ...more });
const dueOf = (w, id, more = {}) => must(suggest(w, id, 1, { rest: 'open', ...more }), 'due').settlement.dueMinor;
const audits = (w) => w.store.db.prepare("SELECT actor, entity_id AS id FROM audit_log WHERE workspace_id = ? AND action = 'skonto_account_override' ORDER BY rowid").all(w.workspaceId);
const EUR_DAY = '2026-06-20';
const rate = (w, r, asOf = EUR_DAY) => w.do('record_exchange_rate', { baseCurrency: 'EUR', rate: r, asOf, source: 'manual', method: 'daily', provenance: 'invented' });
const payEur = (w, id, amountMinor, more = {}) =>
  w.try('record_payment', { direction: 'incoming', date: EUR_DAY, currency: 'EUR', amountMinor, bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.customer, intent: 'post_payment', allocations: [{ documentId: id, amountMinor, ...more }] });
const dueEur = (w, id) => dueOf(w, id, { date: EUR_DAY, currency: 'EUR' });

// --- Round 3's findings, measured again ------------------------------------------------------------------------------

test('CONFIRMED C1 (round 3): after a credit note on the whole Handel line the Skonto lowers Reparatur only, in both mappings', () => {
  for (const extra of [{}, { reparatur: ['3800'] }]) {
    const w = velowerk({}, extra);
    const id = w.invoice(TWO);
    credit(w, id, 2, 1000);
    // Open 1'081.00, all Reparatur. Skonto 30.00 net and 2.43; the customer pays 1'048.57.
    const paid = must(w.payIn(id, 108_100 - 3_243, { skontoMinor: 3_000 }), 'payment');
    assert.equal(paid.documents[0].status, 'settled');
    assert.deepEqual(short(w), ['3400 3000/243']);
    assert.deepEqual(w.acts(), [['Reparatur', 104_857], ['Handel', 0]]);
    // 1'048.57 at 5,3 % = 55.57.
    assert.equal(w.payable(), 5_557);
  }
});

test('CONFIRMED C2 and C3 (round 3): the proposal offers no Skonto the booking of that day refuses, and a date that is no day is invalid_input', () => {
  const w = velowerk();
  w.do('settings_set', { key: 'payments.skonto_account', value: 'discount_account' });
  const id = w.invoice([['3400', 200_000]]);
  const proposal = must(suggest(w, id, 216_200 - 6_486), 'suggest').settlement;
  assert.equal(proposal.restOptions.includes('skonto'), false);
  assert.equal(proposal.allocations.some((a) => (a.skontoMinor ?? 0) > 0), false);
  const refused = w.payIn(id, 216_200 - 6_486, { skontoMinor: 6_000 });
  assert.deepEqual([refused.ok, refused.error, refused.why], [false, 'skonto_account_needs_decision', ['account_not_in_activity']]);
  assert.deepEqual(short(w), []);
  for (const date of ['banana', '2026-13-45', '25.05.2026', '', '2026-05-25T10:00:00Z', '2026-02-30', ' 2026-05-25']) {
    const r = suggest(w, id, 216_200 - 6_486, { date });
    assert.deepEqual([r.ok, r.error, r.field], [false, 'invalid_input', 'date'], `date ${JSON.stringify(date)}`);
  }

  // The same under another approval between the sale and the payment (skonto_vat_needs_decision).
  const g = velowerk({ at: '2026-07-10T09:00:00.000Z' });
  const ig = g.invoice([['3400', 200_000]], '2026-05-17');
  g.do('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoGrant: { validFrom: '2026-07-01' }, saldoRates: [{ rateBp: 530 }, { rateBp: 210 }], saldoActivities: [{ ...ACTIVITIES[0], accounts: ['3600'] }, { ...ACTIVITIES[1], accounts: ['3200', '3400'] }] });
  const later = must(suggest(g, ig, 216_200 - 1_081, { date: '2026-07-05' }), 'suggest').settlement;
  assert.equal(later.restOptions.includes('skonto'), false);
  assert.equal(g.payIn(ig, 216_200 - 1_081, { skontoMinor: 1_000 }, '2026-07-05').error, 'skonto_vat_needs_decision');
});

test('CONFIRMED C4 (round 3): booked, then read. In EUR an election, the setting, an archived account or a new mapping after a part payment with Skonto leave 1100 at 0.00', () => {
  const after = {
    nothing: () => {},
    election: (w) => w.do('vat_saldo_declaration_basis', { taxPeriod: '2026', basis: 'highest_rate' }),
    setting: (w) => w.do('settings_set', { key: 'payments.skonto_account', value: 'discount_account' }),
    archived: (w) => w.do('archive_account', { accountId: w.acc('3200') }),
    mapping: (w) => w.do('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoCorrection: true, saldoRates: [{ rateBp: 530 }, { rateBp: 210 }], saldoActivities: [{ ...ACTIVITIES[0], accounts: ['3400', '3200'] }, { ...ACTIVITIES[1], accounts: ['3600'] }] }),
  };
  for (const [name, change] of Object.entries(after)) {
    // 0.07 and 0.13 are Skonti whose parts miss the one rounding (0.07: 4 + 3 carry no tax, one rounding is 0.01).
    for (const skonto of [7, 13, 3_000]) {
      const w = velowerk();
      rate(w, '0.9512');
      const id = w.invoice(TWO, '2026-05-17', { currency: 'EUR' });
      must(payEur(w, id, 50_000, { skontoMinor: skonto }), 'part payment');
      const stored = JSON.stringify(parts(w));
      change(w);
      const rest = must(payEur(w, id, dueEur(w, id)), 'rest');
      assert.equal(rest.documents[0].status, 'settled', `${name} ${skonto}`);
      assert.equal(bal(w, '1100'), 0, `${name}, Skonto ${skonto}: 1100 in CHF`);
      assert.equal(JSON.stringify(parts(w)), stored, 'the rows are as booked');
    }
  }
});

// --- A payment from before, the reader without an id ------------------------------------------------------------------

test('CONFIRMED: a Skonto with no rows (booked before this) is read as whole on 3800 with one rounding, to the same Rappen', () => {
  const figures = [];
  for (const rowsGone of [false, true]) {
    const w = book().sales();
    rate(w, '0.9377', '2026-06-18');
    const id = w.invoice(TWO, '2026-05-17', { currency: 'EUR' });
    rate(w, '0.9512');
    must(payEur(w, id, 40_000, { skontoMinor: 7 }), 'first');
    must(payEur(w, id, 30_000, { skontoMinor: 2_666 }), 'second');
    assert.deepEqual(parts(w).map((p) => `${p.n} ${p.net}/${p.tax} ${p.bnet}/${p.btax}`), ['3800 7/1 7/1', '3800 2666/216 2500/203']);
    if (rowsGone) {
      // What a book looks like whose Skonto was booked before the table existed. Only a test can take rows away.
      w.store.db.exec('DROP TRIGGER payment_skonto_part_no_delete');
      w.store.db.exec('DELETE FROM payment_skonto_part');
    }
    const open = must(w.call('list_open_items', {}), 'open items');
    const due = dueEur(w, id);
    const rest = must(payEur(w, id, due), 'rest');
    figures.push(JSON.stringify([due, open.items.map((i) => i.baseOpenMinor), open.reconciled, rest.documents[0].status, bal(w, '1100'), bal(w, '3806')]));
    assert.equal(bal(w, '1100'), 0);
  }
  assert.equal(figures[0], figures[1]);
});

test('CONFIRMED: one payment with two allocations on one invoice (its parked rest allocated later) is still read by its stored parts', () => {
  const w = velowerk();
  rate(w, '0.9512');
  const id = w.invoice(TWO, '2026-05-17', { currency: 'EUR' });
  // EUR 600.00 arrive, 500.00 on the invoice with a Skonto of 0.07 (its parts carry no tax), 100.00 parked.
  const first = must(w.try('record_payment', { direction: 'incoming', date: EUR_DAY, currency: 'EUR', amountMinor: 60_000, bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.customer, intent: 'post_payment', allocations: [{ documentId: id, amountMinor: 50_000, skontoMinor: 7 }] }), 'first');
  must(w.try('allocate_payment', { paymentId: first.paymentId, intent: 'allocate_payment', allocations: [{ documentId: id, amountMinor: 10_000 }] }), 'allocate');
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM payment_allocation WHERE workspace_id = ? AND payment_id = ? AND target_id = ?').get(w.workspaceId, first.paymentId, id).n, 2);
  const open = must(w.call('list_open_items', {}), 'open items');
  assert.equal(open.reconciled, true);
  assert.equal(open.baseTotalOpenMinor, bal(w, '1100'));
  must(payEur(w, id, dueEur(w, id)), 'rest');
  assert.equal(bal(w, '1100'), 0);
  // The verb that posts nothing takes no Skonto and no account for one.
  assert.equal(w.try('allocate_payment', { paymentId: first.paymentId, intent: 'allocate_payment', allocations: [{ documentId: id, amountMinor: 1, skontoAccountId: w.acc('3400'), skontoReason: 'nein' }] }).ok, false);
});

// --- The write-off's weights, shared ----------------------------------------------------------------------------------

test('CONFIRMED: the write-off spreads over what is left of each line as before (27.05 and 54.10 after a credit note on half of line 1)', () => {
  const w = velowerk();
  const id = w.invoice(TWO);
  credit(w, id, 1, 500);
  // Left gross: Reparatur 540.50, Handel 1'081.00, 1 : 2. A write-off of 81.15 is 27.05 and 54.10.
  must(w.payIn(id, 50_000, { writeOffMinor: 8_115 }), 'write-off');
  const pieces = w.store.db.prepare("SELECT line_position AS position, gross_minor AS gross FROM payment_vat_piece WHERE workspace_id = ? AND kind = 'write_off' ORDER BY line_position").all(w.workspaceId);
  assert.deepEqual(pieces.map((p) => [p.position, p.gross]), [[1, 2_705], [2, 5_410]]);
  assert.deepEqual(short(w), [], 'a write-off writes no Skonto part');
});

// --- The proposal against the booking ---------------------------------------------------------------------------------

test('CONFIRMED: every Skonto the proposal offers books and closes its invoice; where the booking would ask, none is offered', () => {
  const setups = {
    plain: (w) => w.invoice(TWO),
    'credit note on half of a line': (w) => ((id) => (credit(w, id, 2, 500), id))(w.invoice(TWO)),
    'a line credited in full': (w) => ((id) => (credit(w, id, 2, 1000), id))(w.invoice(TWO)),
    '0.05 left on Handel': (w) => ((id) => (credit(w, id, 2, 1000), id))(w.invoice([['3400', 100_000], ['3200', 99_995], ['3200', 5]])),
    'a write-off before': (w) => ((id) => (must(w.payIn(id, 50_000, { writeOffMinor: 8_115 }), 'write-off'), id))(w.invoice(TWO)),
    'a credit note and a write-off before': (w) => ((id) => (credit(w, id, 1, 500), must(w.payIn(id, 50_000, { writeOffMinor: 8_115 }), 'write-off'), id))(w.invoice(TWO)),
    'credit note without a line, one account': (w) => ((id) => (withoutPosition(w, credit(w, id, 2, 500)), id))(w.invoice([['3400', 100_000], ['3400', 100_000]])),
  };
  for (const [name, setup] of Object.entries(setups)) {
    const w = velowerk();
    let offered = 0;
    for (const deducted of [8, 41, 541, 1_081, 3_243, 6_486]) {
      const id = setup(w);
      const due = dueOf(w, id);
      const s = must(suggest(w, id, due - deducted), 'suggest').settlement;
      if (!s.restOptions.includes('skonto')) continue;
      offered += 1;
      const posted = w.try('record_payment', { direction: 'incoming', date: '2026-05-25', amountMinor: due - deducted, bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.customer, intent: 'post_payment', allocations: s.allocations.map((a) => ({ documentId: a.targetId, amountMinor: a.amountMinor, ...(a.skontoMinor ? { skontoMinor: a.skontoMinor } : {}) })) });
      assert.equal(posted.ok, true, `${name}, ${deducted}: ${JSON.stringify(posted).slice(0, 200)}`);
      assert.equal(posted.documents[0].status, 'settled', `${name}, ${deducted}`);
      for (const [activity, base] of w.acts()) assert.ok(base >= 0, `${name}, ${deducted}: ${activity} at ${base}`);
    }
    assert.ok(offered >= 5, `${name}: ${offered} of 6 offered`);
  }
  // Asked by the booking, so never offered: a credit note without a line over two accounts.
  const w = velowerk();
  const id = w.invoice(TWO);
  withoutPosition(w, credit(w, id, 2, 500));
  for (const deducted of [541, 3_243]) {
    assert.equal(must(suggest(w, id, dueOf(w, id) - deducted), 'suggest').settlement.restOptions.includes('skonto'), false);
    assert.deepEqual(((r) => [r.error, r.why])(w.payIn(id, 100_000, { skontoMinor: Math.round(deducted / 1.081) })), ['skonto_account_needs_decision', ['credit_unattributed']]);
  }
});

// --- The call's own account --------------------------------------------------------------------------------------------

test('CONFIRMED: skontoAccountId is checked, audited with its actor, writes nothing on a preview, nothing twice on a replay, and does not answer the VAT question', () => {
  const w = velowerk();
  const id = w.invoice([['3400', 200_000]]);
  const refusals = [
    [{ skontoAccountId: 5, skontoReason: 'x' }, 'allocations[0].skontoAccountId', undefined],
    [{ skontoAccountId: '', skontoReason: 'x' }, 'allocations[0].skontoAccountId', undefined],
    [{ skontoAccountId: 'acc_99999', skontoReason: 'x' }, 'allocations[0].skontoAccountId', 'account_not_found'],
    [{ skontoAccountId: w.acc('3400'), skontoReason: '   ' }, 'allocations[0].skontoReason', 'override_needs_reason'],
    [{ skontoAccountId: w.acc('3400') }, 'allocations[0].skontoReason', 'override_needs_reason'],
    [{ skontoAccountId: w.acc('3800'), skontoReason: 'x' }, 'allocations[0].skontoAccountId', 'account_not_in_activity'],
    [{ skontoAccountId: w.acc('1020'), skontoReason: 'x' }, 'allocations[0].skontoAccountId', 'write_off_account_not_class_3'],
  ];
  for (const [more, field, reason] of refusals) {
    const r = w.payIn(id, 10_000, { skontoMinor: 100, ...more });
    assert.deepEqual([r.ok, r.error, r.field, r.reason], [false, 'invalid_input', field, reason], JSON.stringify(more));
  }
  assert.deepEqual([short(w), audits(w)], [[], []]);

  // A preview shows the account and writes nothing.
  const preview = w.call('preview_payment', { direction: 'incoming', date: '2026-05-25', amountMinor: 10_000, bankAccountId: w.acc('1020'), allocations: [{ documentId: id, amountMinor: 10_000, skontoMinor: 3_000, skontoAccountId: w.acc('3400'), skontoReason: 'Vorschau' }] });
  assert.equal(preview.ok, true);
  assert.deepEqual(preview.legs.filter((l) => l.accountNumber === '3400' || l.accountNumber === '2200').map((l) => [l.accountNumber, l.debitMinor]), [['3400', 3_000], ['2200', 243]]);
  assert.deepEqual([short(w), audits(w)], [[], []]);

  // Booked by an agent seat exactly as the write-off's own account is (neither is a person's alone).
  const input = (more) => ({ direction: 'incoming', date: '2026-05-25', amountMinor: 10_000, bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.customer, intent: 'post_payment', allocations: [{ documentId: id, amountMinor: 10_000, ...more }] });
  const byAgent = must(w.call('record_payment', { idempotencyKey: 'agent-skonto', ...input({ skontoMinor: 1_000, skontoAccountId: w.acc('3400'), skontoReason: 'Skonto gehört zur Reparatur' }) }, 'agent:claude'), 'agent');
  must(w.call('record_payment', { idempotencyKey: 'agent-wo', ...input({ writeOffMinor: 50, writeOffNetAccountId: w.acc('3400'), writeOffReason: 'gehört zur Reparatur' }) }, 'agent:claude'), 'agent write-off');
  assert.deepEqual(parts(w).map((p) => [p.n, p.net, p.tax, p.reason]), [['3400', 1_000, 81, 'Skonto gehört zur Reparatur']]);
  assert.deepEqual(audits(w), [{ actor: 'agent:claude', id: byAgent.paymentId }]);

  // The same key again: the same payment, no second row, no second audit line, no second entry.
  const lines = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?').get(w.workspaceId).n;
  const before = [parts(w).length, audits(w).length, lines()];
  const again = must(w.call('record_payment', { idempotencyKey: 'agent-skonto', ...input({ skontoMinor: 1_000, skontoAccountId: w.acc('3400'), skontoReason: 'Skonto gehört zur Reparatur' }) }, 'agent:claude'), 'replay');
  assert.equal(again.paymentId, byAgent.paymentId);
  assert.deepEqual([parts(w).length, audits(w).length, lines()], before);
  // The same key with another account is a conflict, never a second booking.
  assert.equal(w.call('record_payment', { idempotencyKey: 'agent-skonto', ...input({ skontoMinor: 1_000, skontoAccountId: w.acc('3200'), skontoReason: 'Skonto gehört zur Reparatur' }) }, 'agent:claude').error, 'idempotency_key_conflict');
  assert.deepEqual([parts(w).length, audits(w).length, lines()], before);

  // The VAT question (another approval since the sale) keeps no answer of the call.
  const g = velowerk({ at: '2026-07-10T09:00:00.000Z' });
  const ig = g.invoice([['3400', 200_000]], '2026-05-17');
  g.do('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoGrant: { validFrom: '2026-07-01' }, saldoRates: [{ rateBp: 530 }, { rateBp: 210 }], saldoActivities: [{ ...ACTIVITIES[0], accounts: ['3600'] }, { ...ACTIVITIES[1], accounts: ['3200', '3400'] }] });
  const asked = g.payIn(ig, 10_000, { skontoMinor: 1_000, skontoAccountId: g.acc('3400'), skontoReason: 'will durch' }, '2026-07-05');
  assert.deepEqual([asked.ok, asked.error], [false, 'skonto_vat_needs_decision']);
  assert.deepEqual([short(g), audits(g)], [[], []]);
});

test('CONFIRMED (for the owner): the named account may lie in ANOTHER Tätigkeit than the sale, and then that activity goes below zero', () => {
  const w = velowerk();
  const id = w.invoice([['3400', 200_000]]);
  // A Reparatur invoice; the call names 3200 (Handel). Checked as the write-off's account is: class 3, in a Tätigkeit.
  must(w.payIn(id, 10_000, { skontoMinor: 100, skontoAccountId: w.acc('3200'), skontoReason: 'bewusst auf Handel' }), 'named');
  // Handel had no turnover: 1.00 and 0.08 of Skonto leave it at -1.08. Audited, with its reason on the part.
  assert.deepEqual(w.acts(), [['Reparatur', 216_200], ['Handel', -108]]);
  assert.equal(audits(w).length, 1);
});

// --- The money-path invariants ----------------------------------------------------------------------------------------

test('CONFIRMED invariants: the rows are the booking (EUR, two rates), cannot be rewritten, are not written twice, and a reversal leaves them and gives everything back', () => {
  const w = velowerk({}, { handel: ['3600'] });
  rate(w, '0.9377', '2026-06-18');
  const id = w.invoice([['3400', 100_000], ['3200', 50_000], ['3600', 77_700]], '2026-05-17', { currency: 'EUR' });
  rate(w, '0.9512');
  const activitiesBefore = JSON.stringify(w.acts());
  must(payEur(w, id, 20_000, { skontoMinor: 13 }), 'first');
  const second = must(payEur(w, id, 15_000, { skontoMinor: 2_666 }), 'second');
  const allocations = w.store.db.prepare('SELECT a.id, a.skonto_minor AS s, a.skonto_vat_minor AS v, p.journal_entry_id AS e FROM payment_allocation a JOIN payment p ON p.id = a.payment_id WHERE a.workspace_id = ? ORDER BY a.rowid').all(w.workspaceId);
  assert.equal(allocations.length, 2);
  for (const a of allocations) {
    const rows = parts(w).filter((p) => p.alloc === a.id);
    assert.ok(rows.length >= 2);
    // In the document's currency the rows are the allocation's own figures.
    assert.deepEqual([rows.reduce((n, r) => n + r.net, 0), rows.reduce((n, r) => n + r.tax, 0)], [a.s, a.v]);
    // In the currency of the books each row is its journal line, and the taxes are the entry's 2200 legs.
    for (const r of rows) {
      const line = w.store.db.prepare('SELECT account_id AS acc, base_debit_minor AS d FROM journal_line WHERE id = ?').get(r.line);
      assert.deepEqual([line.acc, line.d], [r.acc, r.bnet]);
    }
    const vat = w.store.db.prepare("SELECT COALESCE(SUM(l.base_debit_minor), 0) AS t FROM journal_line l JOIN account c ON c.id = l.account_id WHERE l.entry_id = ? AND c.number = '2200'").get(a.e).t;
    assert.equal(rows.reduce((n, r) => n + r.btax, 0), vat);
  }
  assert.throws(() => w.store.db.prepare('UPDATE payment_skonto_part SET base_tax_minor = base_tax_minor + 1').run(), /payment_skonto_part_immutable/);
  assert.throws(() => w.store.db.prepare('DELETE FROM payment_skonto_part').run(), /payment_skonto_part_immutable/);

  // Reverse the second payment: one new entry, the rows stay, and the rest still closes to the Rappen.
  const rowsBefore = JSON.stringify(parts(w));
  must(w.try('reverse_payment', { paymentId: second.paymentId, intent: 'reverse_payment', date: EUR_DAY }), 'reverse');
  assert.equal(JSON.stringify(parts(w)), rowsBefore);
  const first = allocations[0];
  must(w.try('reverse_payment', { paymentId: w.store.db.prepare('SELECT payment_id AS p FROM payment_allocation WHERE id = ?').get(first.id).p, intent: 'reverse_payment', date: EUR_DAY }), 'reverse first');
  assert.equal(JSON.stringify(w.acts()), activitiesBefore, 'both reversed: the activities are back');
  must(payEur(w, id, 20_000, { skontoMinor: 999 }), 'again');
  must(payEur(w, id, dueEur(w, id)), 'rest');
  assert.equal(bal(w, '1100'), 0);
});

test('CONFIRMED §H-TENANT: a row another book holds on this book\'s allocation is not read', () => {
  const a = velowerk();
  const b = velowerk({ name: 'Velowerk Limmat', store: a.store, ids: a.ids });
  rate(a, '0.9512');
  const id = a.invoice(TWO, '2026-05-17', { currency: 'EUR' });
  must(payEur(a, id, 40_000, { skontoMinor: 3_000 }), 'part payment');
  const row = parts(a)[0];
  // No verb can write this. It makes the read's own workspace filter the only thing between the two books.
  a.store.db
    .prepare('INSERT INTO payment_skonto_part (id, workspace_id, allocation_id, payment_id, target_id, account_id, net_minor, tax_minor, base_net_minor, base_tax_minor, line_positions, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, 99999, ?, ?)')
    .run('pskp_foreign', b.workspaceId, row.alloc, row.pay, row.target, row.acc, '[]', '2026-06-20T09:00:00.000Z');
  assert.equal(parts(b).length, 1);
  const rest = must(payEur(a, id, dueEur(a, id)), 'rest');
  assert.equal(rest.documents[0].status, 'settled');
  assert.equal(bal(a, '1100'), 0, 'the other book\'s 999.99 of tax did not reach this book\'s closing payment');
});

test('CONFIRMED: a backup restored as a new book carries the parts, pointing at the copy\'s own allocation, payment, account, line and invoice, and they are read there', () => {
  const w = velowerk();
  rate(w, '0.9512');
  const id = w.invoice(TWO, '2026-05-17', { currency: 'EUR' });
  must(payEur(w, id, 50_000, { skontoMinor: 7 }), 'first');
  must(payEur(w, id, 30_000, { skontoMinor: 3_000, skontoAccountId: w.acc('3200'), skontoReason: 'Skonto auf Handel vereinbart' }), 'second');
  const dir = mkdtempSync(join(tmpdir(), 'critic-v1p-backup-'));
  try {
    const deps = { ...w.deps(), backupDir: dir, embedder: true };
    const backup = must(getAction('create_backup').run(deps, { workspaceId: w.workspaceId, idempotencyKey: 'critic-backup' }), 'create_backup');
    const restored = must(getAction('restore_backup').run({ ...deps, actor: 'studio' }, { source: backup.artifactRef, newWorkspaceName: 'Velowerk Kopie', confirmed: true }), 'restore_backup');
    const copy = restored.workspaceId;
    assert.notEqual(copy, w.workspaceId);
    const figures = (rows) => rows.map((r) => [r.n, r.net, r.tax, r.bnet, r.btax, r.pos, r.reason].join(' '));
    assert.deepEqual(figures(parts(w, copy)), figures(parts(w)));
    assert.equal(parts(w, copy).length, 3);
    const ws = (table, rowId) => w.store.db.prepare(`SELECT workspace_id AS ws FROM ${table} WHERE id = ?`).get(rowId)?.ws;
    for (const r of parts(w, copy)) {
      assert.deepEqual([ws('payment_allocation', r.alloc), ws('payment', r.pay), ws('account', r.acc), ws('document', r.target)], [copy, copy, copy, copy]);
      const line = w.store.db.prepare('SELECT e.workspace_id AS ws, l.account_id AS acc, l.base_debit_minor AS d FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE l.id = ?').get(r.line);
      assert.deepEqual([line.ws, line.acc, line.d], [copy, r.acc, r.bnet]);
    }
    // Read in the copy: the election is made there, then the rest is paid. 1100 of the copy ends at 0.00.
    const call = (verb, input) => getAction(verb).run(w.deps(), { workspaceId: copy, ...input });
    const target = parts(w, copy)[0].target;
    const customer = w.store.db.prepare('SELECT contact_id AS c FROM document WHERE id = ?').get(target).c;
    must(call('vat_saldo_declaration_basis', { taxPeriod: '2026', basis: 'highest_rate', idempotencyKey: 'copy-elect' }), 'election');
    const due = must(call('suggest_payment_matches', { documentIds: [target], amountMinor: 1, rest: 'open', counterpartyId: customer, date: EUR_DAY, currency: 'EUR' }), 'due').settlement.dueMinor;
    const bank = w.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").get(copy).id;
    const rest = must(call('record_payment', { idempotencyKey: 'copy-rest', direction: 'incoming', date: EUR_DAY, currency: 'EUR', amountMinor: due, bankAccountId: bank, counterpartyKind: 'customer', counterpartyId: customer, intent: 'post_payment', allocations: [{ documentId: target, amountMinor: due }] }), 'rest');
    assert.equal(rest.documents[0].status, 'settled');
    assert.equal(bal(w, '1100', copy), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Defects: these fail on purpose -----------------------------------------------------------------------------------

test('DEFECT M1: the golden book and the golden backup of the payroll guard know the new table (test/payroll/inhouse-guard.test.mjs is red: 2 of 16)', () => {
  // The change adds the table `payment_skonto_part` to every book. `test/payroll/inhouse-guard.test.mjs` compares the
  // tables of a default book and of a backup with two goldens, and both were left as they were: green on the parent
  // 1348f9fac (16 of 16), red on fadc51c11 (US-Q00.G1 (i) and (f): «<schema>, payment_skonto_part»).
  // Expected: the goldens name the table. Actual: 0 mentions.
  const golden = readFileSync(join(ROOT, 'test/payroll/goldens/handoff-backup.json'), 'utf8');
  assert.ok(golden.includes('payment_skonto_part'), 'test/payroll/goldens/handoff-backup.json does not name payment_skonto_part');
});

test('DEFECT L1: skontoAccountId on a supplier bill is refused, or the answer says it was not used', () => {
  const w = book().sales();
  const supplier = w.do('create_contact', { partyRole: 'vendor', name: 'Lieferant Muster GmbH' }).contact.id;
  const bill = w.do('record_expense', { vendorId: supplier, billDate: '2026-05-10', dueDate: '2026-06-10', amountMinor: 108_100, amountIsGross: true, expenseAccountId: w.acc('4400'), description: 'Material', taxCode: 'VST-M' }).vendorBillId;
  // A bill of 1'081.00, paid 1'070.19 with a Skonto of 10.00 net (0.81 VAT). The call names 3400 for the Skonto.
  const paid = w.try('record_payment', { direction: 'outgoing', date: '2026-05-25', amountMinor: 107_019, bankAccountId: w.acc('1020'), counterpartyKind: 'supplier', counterpartyId: supplier, intent: 'post_payment', allocations: [{ vendorBillId: bill, amountMinor: 107_019, skontoMinor: 1_000, skontoAccountId: w.acc('3400'), skontoReason: 'gewährt' }] });
  // Actual: ok, the Skonto books on 4400 as always, no warning, no audit line: the field is dropped without a word.
  // Expected: invalid_input on allocations[0].skontoAccountId (it is the answer for a CUSTOMER's Skonto), or a warning.
  const said = paid.ok === false || JSON.stringify(paid.warnings ?? []).includes('skontoAccountId');
  assert.ok(said, `booked as if the field were not there: ${JSON.stringify(paid).slice(0, 200)}`);
});

// The author, after this check: L2 was a sentence of the story that said more than the build does. The paper bounds the
// MOVE of net between parts (G3), not the Skonto itself, and a Skonto above what credit notes left of the invoice is
// taken by a door older than this repair (the same on the merge base, there on 3800). The sentence is corrected, and
// this test pins what is true, so that the story cannot drift from it again. The next check judges this.
// Turned on 26.12.2026 by N40: the older door is closed (US-A14.32, `test/vat/skonto-after-credit.test.mjs`).
test('PINNED (was DEFECT L2): a Skonto above what credit notes left is refused since N40', () => {
  const w = velowerk();
  const id = w.invoice(TWO);
  credit(w, id, 1, 990);
  credit(w, id, 2, 990);
  assert.deepEqual(w.acts(), [['Reparatur', 1_081], ['Handel', 1_081]]);
  const r = w.payIn(id, 100, { skontoMinor: 3_000 });
  assert.deepEqual([r.error, r.openMinor], ['skonto_exceeds_open', 2_162]);
});

test('DEFECT L3: the Studio asks the proposal for the day its form holds (the paper\'s point 3)', () => {
  // `docs/planning/vat-origin-day-design.md`, «The design», point 3: «The Studio sends the day its form holds (no change
  // of layout).» The build did not touch `app/`. The form holds `date` (it is part of the question's key) and the
  // preview and the booking take it; the proposal is still today's. Expected: `date` in the call. Actual: absent.
  const source = readFileSync(join(ROOT, 'app/src/surfaces/OpenItems/PayLine.tsx'), 'utf8');
  const call = source.slice(source.indexOf("client.call('suggest_payment_matches', {", source.indexOf('const propose')));
  const body = call.slice(0, call.indexOf('});'));
  assert.match(body, /\bdate\b/, 'PayLine.tsx asks suggest_payment_matches without the date of its form');
});
