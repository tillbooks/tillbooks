// @ts-nocheck
// D243 R01 the Kassenbuch: book_cash_entry, the Gründe, the cash book read, the negative-cash rule, the party
// rule, the own series, the Eigenbeleg, the private account by legal form, the transit account, the import.
// SYNTHETIC DATA ONLY: every name is invented for this suite.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { makeContext } from '../../dist/core/context.js';
import { cashBalanceAt, wouldGoNegative, listRegisters } from '../../dist/core/cash/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world(name = 'Beispiel Laden GmbH', key = 'ws') {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId, accId } = mintWorkspace(deps, name, key);
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  assert.equal(call('vat_seed_defaults', {}).ok, true);
  assert.equal(call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }).ok, true);
  const ctx = () => makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  const count = (table) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId).n;
  const legs = (entryId) =>
    deps.store.db
      .prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c, l.tax_code AS tax FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.rowid')
      .all(entryId)
      .map((l) => [l.number, l.d, l.c]);
  return { deps, workspaceId, accId, call, ctx, count, legs };
}

const income = (over = {}) => ({ direction: 'in', amountMinor: 50000, date: '2026-03-02', reasonId: 'bankbezug', party: 'Beispielbank AG', idempotencyKey: 'in-1', ...over });

test('an Einnahme posts ONE balanced entry on the Kasse, and a replay books nothing twice', () => {
  const t = world();
  const first = t.call('book_cash_entry', income());
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(t.legs(first.entryId), [['1000', 50000, 0], ['1020', 0, 50000]]);
  const again = t.call('book_cash_entry', income());
  assert.equal(again.entryId, first.entryId);
  assert.equal(t.count('cash_book_entry'), 1);
  assert.equal(t.deps.store.db.prepare("SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND status = 'posted'").get(t.workspaceId).n, 1);
  assert.equal(t.count('cash_register'), 1, 'the implicit Kasse is stored by the first write');
  assert.equal(t.count('cash_reason') > 0, true, 'the seeded Gründe are stored by the first write');
});

test('an Ausgabe with a Grund takes its counter account and its input VAT code (Büromaterial on 6500, VST-I)', () => {
  const t = world();
  t.call('book_cash_entry', income({ amountMinor: 100000 }));
  const res = t.call('book_cash_entry', { direction: 'out', amountMinor: 10810, date: '2026-03-03', reasonId: 'office_supplies', party: 'Papeterie Lindengrund', purpose: 'Druckerpapier', idempotencyKey: 'out-1' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.warnings, []);
  const legs = t.legs(res.entryId);
  assert.deepEqual(legs.find((l) => l[0] === '1000'), ['1000', 0, 10810]);
  assert.deepEqual(legs.find((l) => l[0] === '6500'), ['6500', 10000, 0]);
  assert.deepEqual(legs.find((l) => l[0] === '1171'), ['1171', 810, 0]);
});

test('the VAT code must fit the direction, and the Grund its direction', () => {
  const t = world();
  const wrongVat = t.call('book_cash_entry', income({ vatCode: 'VST-M', idempotencyKey: 'v-1' }));
  assert.equal(wrongVat.error, 'vat_code_direction_mismatch');
  const wrongReason = t.call('book_cash_entry', income({ reasonId: 'porto', idempotencyKey: 'v-2' }));
  assert.equal(wrongReason.error, 'reason_direction_mismatch');
  assert.equal(t.count('cash_book_entry'), 0);
  assert.equal(t.count('cash_reason'), 0, 'a refusal stores nothing, the seeded Gründe included');
});

test('the party rule warns by default and refuses under cash.require_party=refuse', () => {
  const t = world();
  const warned = t.call('book_cash_entry', income({ party: undefined, idempotencyKey: 'p-1' }));
  assert.equal(warned.ok, true);
  assert.deepEqual(warned.warnings, ['cash_party_missing']);
  assert.equal(t.call('settings_set', { key: 'cash.require_party', value: 'refuse', idempotencyKey: 's-1' }).ok, true);
  const refused = t.call('book_cash_entry', income({ party: undefined, idempotencyKey: 'p-2' }));
  assert.equal(refused.error, 'needs_party');
  assert.deepEqual(refused.missing, ['party']);
});

test('negative cash: an Ausgabe that turns a LATER day negative warns by default, refuses under refuse', () => {
  const t = world();
  t.call('book_cash_entry', income({ amountMinor: 30000, date: '2026-03-01', idempotencyKey: 'n-0' }));
  t.call('book_cash_entry', { direction: 'out', amountMinor: 25000, date: '2026-03-10', reasonId: 'porto', party: 'Post', purpose: 'Pakete', idempotencyKey: 'n-1' });
  // 03-05: 300.00 - 100.00 = 200.00 on that day, but 03-10 then closes at -50.00.
  const late = { direction: 'out', amountMinor: 10000, date: '2026-03-05', reasonId: 'porto', party: 'Post', purpose: 'Marken', idempotencyKey: 'n-2' };
  const reg = listRegisters(t.ctx())[0];
  assert.deepEqual(wouldGoNegative(t.ctx(), reg, '2026-03-05', -10000), { negative: true, firstDate: '2026-03-10', balanceMinor: -5000 });
  assert.equal(t.call('settings_set', { key: 'cash.negative_balance', value: 'refuse', idempotencyKey: 's-n' }).ok, true);
  const refused = t.call('book_cash_entry', late);
  assert.equal(refused.error, 'cash_would_go_negative');
  assert.equal(refused.date, '2026-03-10');
  assert.equal(t.call('settings_reset', { key: 'cash.negative_balance', idempotencyKey: 's-n2' }).ok, true);
  const warned = t.call('book_cash_entry', late);
  assert.equal(warned.ok, true);
  assert.deepEqual(warned.warnings, ['cash_negative']);
  assert.equal(cashBalanceAt(t.ctx(), reg, '2026-03-10'), -5000);
  const days = t.call('cash_negative_days', { from: '2026-03-01', to: '2026-03-12' });
  assert.deepEqual(days.days.map((d) => d.date), ['2026-03-10', '2026-03-11', '2026-03-12']);
});

test('cash_book: Datum, Beleg, Text, Einnahme, Ausgabe and the running Saldo from the opening balance; filters keep the real Saldo', () => {
  const t = world();
  t.call('book_cash_entry', income({ amountMinor: 20000, date: '2026-02-20', idempotencyKey: 'b-0' }));
  t.call('book_cash_entry', income({ amountMinor: 30000, date: '2026-03-02', idempotencyKey: 'b-1' }));
  t.call('book_cash_entry', { direction: 'out', amountMinor: 1200, date: '2026-03-04', reasonId: 'porto', party: 'Post', purpose: 'Marken', idempotencyKey: 'b-2' });
  const book = t.call('cash_book', { from: '2026-03-01', to: '2026-03-31' });
  assert.equal(book.ok, true, JSON.stringify(book));
  assert.equal(book.openingMinor, 20000);
  assert.deepEqual(book.rows.map((r) => [r.date, r.inMinor, r.outMinor, r.balanceMinor]), [['2026-03-02', 30000, 0, 50000], ['2026-03-04', 0, 1200, 48800]]);
  assert.equal(book.closingMinor, 48800);
  assert.equal(book.rows[1].reasonCode, 'porto');
  assert.equal(book.rows[1].party, 'Post');
  assert.ok(book.rows[0].belegNumber !== null, 'the A02 Belegnummer');
  const outOnly = t.call('cash_book', { from: '2026-03-01', to: '2026-03-31', direction: 'out' });
  assert.deepEqual(outOnly.rows.map((r) => r.balanceMinor), [48800]);
  const byText = t.call('cash_book', { from: '2026-03-01', to: '2026-03-31', text: 'marken' });
  assert.equal(byText.rows.length, 1);
  // A reversal shows in the cash book because the cash book reads the journal.
  assert.equal(t.call('reverse_entry', { entryId: book.rows[1].entryId, date: '2026-03-05', idempotencyKey: 'rev-1' }).ok, true);
  assert.equal(t.call('cash_book', { from: '2026-03-01', to: '2026-03-31' }).closingMinor, 50000);
});

test('a saved view supplies the cash book filters (G00 seam)', () => {
  const t = world();
  t.call('book_cash_entry', income({ idempotencyKey: 'sv-0' }));
  t.call('book_cash_entry', { direction: 'out', amountMinor: 1200, date: '2026-03-04', reasonId: 'porto', party: 'Post', purpose: 'Marken', idempotencyKey: 'sv-1' });
  const view = t.call('create_saved_view', { entityKind: 'journal_entry', name: 'Kasse Ausgaben', filters: { direction: 'out', from: '2026-03-01', to: '2026-03-31' }, idempotencyKey: 'sv-v' });
  assert.equal(view.ok, true, JSON.stringify(view));
  const res = t.call('cash_book', { savedViewId: view.savedView.viewId });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.rows.map((r) => r.outMinor), [1200]);
});

test('ledger.belegnummer_cash_series numbers each Kasse K1, K2 without gaps', () => {
  const t = world();
  assert.equal(t.call('settings_set', { key: 'ledger.belegnummer_cash_series', value: true, idempotencyKey: 's-k' }).ok, true);
  const a = t.call('book_cash_entry', income({ idempotencyKey: 'k-1' }));
  const b = t.call('book_cash_entry', income({ idempotencyKey: 'k-2', date: '2026-03-03' }));
  assert.equal(a.entry.cashNumber, 'K1');
  assert.equal(b.entry.cashNumber, 'K2');
  assert.deepEqual(t.call('cash_book', { from: '2026-03-01', to: '2026-03-31' }).rows.map((r) => r.belegNumber), ['K1', 'K2']);
});

test('cash.require_beleg: without a Beleg the entry needs a text and is marked Eigenbeleg', () => {
  const t = world();
  assert.equal(t.call('settings_set', { key: 'cash.require_beleg', value: true, idempotencyKey: 's-b' }).ok, true);
  assert.equal(t.call('book_cash_entry', income({ idempotencyKey: 'e-1' })).error, 'needs_eigenbeleg_text');
  const ok = t.call('book_cash_entry', income({ text: 'Quittung verloren, Bezug laut Kontoauszug', idempotencyKey: 'e-2' }));
  assert.equal(ok.entry.eigenbeleg, true);
});

test('Privatbezug books on the private account of the legal form (2850 by default, a setting per form)', () => {
  const t = world();
  t.call('book_cash_entry', income({ amountMinor: 100000, idempotencyKey: 'pv-0' }));
  const res = t.call('book_cash_entry', { direction: 'out', amountMinor: 20000, date: '2026-03-03', reasonId: 'privatbezug', party: 'Inhaberin', purpose: 'Privatbezug März', idempotencyKey: 'pv-1' });
  assert.deepEqual(t.legs(res.entryId), [['2850', 20000, 0], ['1000', 0, 20000]]);
  assert.equal(t.call('update_company_profile', { legalForm: 'gmbh' }).ok, true);
  assert.equal(t.call('settings_set', { key: 'cash.private_account.gmbh', value: '2800', idempotencyKey: 's-pg' }).ok, true);
  const gmbh = t.call('book_cash_entry', { direction: 'out', amountMinor: 5000, date: '2026-03-04', reasonId: 'privatbezug', party: 'Gesellschafter', purpose: 'Bezug', idempotencyKey: 'pv-2' });
  assert.deepEqual(t.legs(gmbh.entryId)[0], ['2800', 5000, 0]);
});

test('a Verein has no owner: Privatbezug books nothing until an account is set for it', () => {
  const t = world();
  t.call('book_cash_entry', income({ amountMinor: 100000, idempotencyKey: 'vn-0' }));
  const draw = (idempotencyKey) => t.call('book_cash_entry', { direction: 'out', amountMinor: 5000, date: '2026-03-04', reasonId: 'privatbezug', party: 'Kassier', purpose: 'Bezug', idempotencyKey });
  for (const legalForm of ['verein', 'genossenschaft', 'stiftung']) {
    assert.equal(t.call('update_company_profile', { legalForm }).ok, true);
    assert.equal(draw(`vn-${legalForm}`).error, 'needs_account', legalForm);
  }
  assert.equal(t.call('settings_set', { key: 'cash.private_account.without_owner', value: '2800', idempotencyKey: 's-vn' }).ok, true);
  assert.deepEqual(t.legs(draw('vn-2').entryId)[0], ['2800', 5000, 0]);
});

test('cash.deposit_via_transit: Bareinzahlung Bank books the Kasse to 1090 Geldtransfer, created on first use', () => {
  const t = world();
  t.call('book_cash_entry', income({ amountMinor: 100000, idempotencyKey: 'tr-0' }));
  const direct = t.call('book_cash_entry', { direction: 'out', amountMinor: 10000, date: '2026-03-03', reasonId: 'bareinzahlung_bank', party: 'Beispielbank AG', purpose: 'Einzahlung', idempotencyKey: 'tr-1' });
  assert.deepEqual(t.legs(direct.entryId), [['1020', 10000, 0], ['1000', 0, 10000]]);
  assert.equal(t.call('settings_set', { key: 'cash.deposit_via_transit', value: true, idempotencyKey: 's-tr' }).ok, true);
  const viaTransit = t.call('book_cash_entry', { direction: 'out', amountMinor: 20000, date: '2026-03-04', reasonId: 'bareinzahlung_bank', party: 'Beispielbank AG', purpose: 'Einzahlung', idempotencyKey: 'tr-2' });
  assert.equal(viaTransit.ok, true, JSON.stringify(viaTransit));
  assert.deepEqual(t.legs(viaTransit.entryId), [['1090', 20000, 0], ['1000', 0, 20000]]);
});

test('the Gründe: seeded on read, set and archived by code', () => {
  const t = world();
  const seeded = t.call('list_cash_reasons');
  assert.equal(seeded.reasons.every((r) => r.stored === false), true);
  assert.equal(t.count('cash_reason'), 0, 'a read never writes');
  const set = t.call('set_cash_reason', { code: 'reinigung', name: 'Reinigung', direction: 'out', counterAccountNumber: '6700', vatCode: 'VST-I', idempotencyKey: 'r-1' });
  assert.equal(set.ok, true, JSON.stringify(set));
  assert.equal(t.call('set_cash_reason', { code: 'falsch', name: 'Falsch', direction: 'out', counterAccountNumber: '6700', vatCode: 'UST81', idempotencyKey: 'r-2' }).error, 'vat_code_direction_mismatch');
  assert.equal(t.call('archive_cash_reason', { code: 'reinigung', idempotencyKey: 'r-3' }).ok, true);
  assert.equal(t.call('list_cash_reasons').reasons.some((r) => r.code === 'reinigung'), false);
  assert.equal(t.call('book_cash_entry', { direction: 'out', amountMinor: 100, date: '2026-03-02', reasonId: 'reinigung', party: 'X', purpose: 'Y', idempotencyKey: 'r-4' }).error, 'reason_archived');
});

test('the sidecar is append-only: an UPDATE or DELETE aborts', () => {
  const t = world();
  t.call('book_cash_entry', income());
  assert.throws(() => t.deps.store.db.prepare("UPDATE cash_book_entry SET party = 'x'").run(), /append-only/);
  assert.throws(() => t.deps.store.db.prepare('DELETE FROM cash_book_entry').run(), /append-only/);
});

test('§H-TENANT: another workspace sees neither the entries nor the Kasse, and the REST twin answers the same', () => {
  const t = world();
  t.call('book_cash_entry', income());
  const { workspaceId: other } = mintWorkspace(t.deps, 'Andere Firma AG', 'ws-2');
  const otherBook = getAction('cash_book').run(t.deps, { workspaceId: other, from: '2026-01-01', to: '2026-12-31' });
  assert.equal(otherBook.ok, true);
  assert.deepEqual(otherBook.rows, []);
  const mine = listRegisters(t.ctx())[0];
  const foreign = getAction('book_cash_entry').run(t.deps, { workspaceId: other, ...income({ registerId: mine.id, idempotencyKey: 'x-1' }) });
  assert.equal(foreign.error, 'register_not_found');
  const rest = handleRest('cash_book', { workspaceId: t.workspaceId, from: '2026-01-01', to: '2026-12-31' }, t.deps);
  assert.equal(rest.status, 200);
  assert.equal(rest.body.closingMinor, 50000);
});

test('import: parse_cash_book_file previews, import_cash_book books each row once', () => {
  const t = world();
  const csv = 'Datum;Text;Einnahme;Ausgabe;Grund;Partei\n02.03.2026;Bargeld ab Bank;500.00;;Bargeldbezug Bank;Beispielbank AG\n03.03.2026;Briefmarken;;12.00;Porto;Post\n04.03.2026;Unlesbar;abc;;Porto;Post\n';
  const content = Buffer.from(csv, 'utf8').toString('base64');
  const preview = t.call('parse_cash_book_file', { content, filename: 'kasse.csv' });
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(preview.validCount, 2);
  assert.equal(preview.errorCount, 1);
  assert.equal(t.count('cash_book_entry'), 0, 'the preview books nothing');
  const first = t.call('import_cash_book', { content, filename: 'kasse.csv', idempotencyKey: 'imp-1' });
  assert.equal(first.bookedCount, 2, JSON.stringify(first));
  assert.equal(first.skippedCount, 1);
  t.call('import_cash_book', { content, filename: 'kasse.csv', idempotencyKey: 'imp-1' });
  assert.equal(t.count('cash_book_entry'), 2, 'a replay books nothing twice');
  assert.equal(t.call('cash_book', { from: '2026-03-01', to: '2026-03-31' }).closingMinor, 48800);
});

test('cash_entry_from_beleg is off by default and never posts', () => {
  const t = world();
  assert.equal(t.call('cash_entry_from_beleg', { fileId: 'file-x' }).error, 'beleg_to_draft_off');
  assert.equal(t.call('settings_set', { key: 'cash.beleg_to_draft', value: true, idempotencyKey: 's-d' }).ok, true);
  assert.equal(t.call('cash_entry_from_beleg', { fileId: 'file-x' }).error, 'file_not_found');
});

test('an unregistered shop books a Grund gross: its seeded VAT code is not applied, an explicit code still is checked', () => {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps, 'Beispiel Velowerkstatt', 'unreg');
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  assert.equal(call('book_cash_entry', income()).ok, true);
  const res = call('book_cash_entry', { direction: 'out', amountMinor: 10810, date: '2026-03-03', reasonId: 'office_supplies', party: 'Papeterie Lindengrund', purpose: 'Druckerpapier', idempotencyKey: 'out-1' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.entry.vatCode, null);
  const legs = deps.store.db
    .prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.rowid')
    .all(res.entryId)
    .map((l) => [l.number, l.d, l.c]);
  assert.deepEqual(legs, [['6500', 10810, 0], ['1000', 0, 10810]], 'gross on the expense, no input-tax leg');
  const named = call('book_cash_entry', { direction: 'out', amountMinor: 500, date: '2026-03-03', reasonId: 'porto', party: 'Post', vatCode: 'VST-I', idempotencyKey: 'out-2' });
  assert.equal(named.ok, false);
  assert.equal(named.error, 'unknown_tax_code');
});
