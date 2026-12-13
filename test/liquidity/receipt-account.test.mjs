// @ts-nocheck
// A40 x D250: A CUSTOMER RECEIPT LANDS ON THE ACCOUNT ITS INVOICE IS PAID INTO.
//
// The defect: on a forecast solved on chosen accounts, `gatherFlows` credited EVERY customer receipt to the
// account holding `workspace.creditor_iban`. Since D232 (`invoices.bank_account_by_currency`) and D250 (the
// currency account of `invoices.currency_account_fallback`) an issued invoice can name another account, frozen
// in its `document_snapshot`, so a EUR invoice paid into the EUR account, or a CHF invoice paid into a mapped
// account, was counted on (or excluded from) the wrong account.
//
// SYNTHETIC BY CONSTRUCTION: every name is invented; the IBANs are the SIX sample QR-IBAN, the SIX sample plain
// IBAN and invented ones with valid check digits (CH7000999000000123456, CH1700999000000654321, CH9300762011623852957,
// DE84123456780000654321).
//
// D251 item 4 (`liquidity.unpinned_receipt_account`): a receipt whose landing account the books cannot pin down (a
// frozen account later archived, an invoice with no frozen account, a resolve that refuses, a resolved IBAN that
// cannot carry the bill) is counted on the chosen accounts and tagged `account_unknown` under the default `unknown`;
// `current` places the first two on today's resolved account. A refusing resolve and an IBAN that cannot carry the
// bill are `account_unknown` under both values.
//
// D254 items 1 and 2 (owner, 27.11.2026): a frozen account whose IBAN was edited since and an invoice issued without
// a payment part are unpinned receipts too: tagged under `unknown`, on today's resolved account under `current`.
// D254 item 3 (`liquidity.dunned_receipt_account`) has its own suite, `dunned-receipt-account.test.mjs`.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { documentSnapshotOf } from '../../dist/core/sales/index.js';
import { isMoneyPathSetting, settingDef } from '../../dist/core/settings/index.js';
import { createPlan, importOpenItems } from '../../dist/core/migration/index.js';
import { mintWorkspace } from '../api/support.mjs';

const QR_IBAN = 'CH4431999123000889012'; // SIX sample QR-IBAN
const PLAIN_IBAN = 'CH5800791123000889012'; // SIX sample plain IBAN
const CHF_PLAIN = 'CH7000999000000123456'; // invented
const DE_IBAN = 'DE84123456780000654321'; // invented, outside CH/LI: cannot be a payment part's account
const CHF_THIRD = 'CH1700999000000654321'; // invented
const CH_OTHER = 'CH9300762011623852957'; // invented
const AT = '2026-11-20T09:00:00.000Z'; // after the SIX IG v2.4 cutover (14.11.2026)

const ok = (r, what) => {
  assert.notEqual(r?.ok, false, `${what}: ${JSON.stringify(r)}`);
  return r;
};

/**
 * One book (existing-book pin: an invoice that cannot carry a payment part still issues). Accounts, each on its
 * own ledger account: A (CHF, the profile QR-IBAN), B (CHF, plain), E1 (EUR, plain CH: the one EUR account a
 * payment part can name), E2 (EUR, a DE IBAN).
 */
function world({ deps: shared, key = 'ws', profileIban = QR_IBAN, withA = true, at = AT } = {}) {
  const deps = shared ?? { store: new SqliteStore({ clock: fixedClock(at) }), clock: fixedClock(at), ids: sequenceIdGen(), actor: 'studio' };
  const st = deps.store;
  const { workspaceId, accId } = mintWorkspace(deps, `Muster Werkstatt ${key} GmbH`, key);
  const call = (action, input = {}) => getAction(action).run(deps, { workspaceId, ...input });
  ok(call('vat_seed_defaults', {}), 'vat');
  ok(call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }), 'vat method');
  ok(
    call('set_creditor_profile', {
      creditorName: 'Muster Werkstatt GmbH',
      address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' },
      qrIban: profileIban,
    }),
    'creditor',
  );
  ok(call('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9412', asOf: at.slice(0, 10), source: 'manual', method: 'daily', idempotencyKey: 'fx' }), 'fx');
  const ledger = (number, name) => {
    ok(call('create_account', { number, name, type: 'asset', idempotencyKey: `acc-${number}` }), `account ${number}`);
    return accId(number);
  };
  const bank = (name, iban, currency, ledgerId, k) =>
    ok(call('create_bank_account', { name, iban, currency, ledgerAccountId: ledgerId, idempotencyKey: k }), k).bankAccountId;
  const ids = {};
  if (withA) ids.A = bank('CHF QR-Konto', QR_IBAN, 'CHF', accId('1020'), 'b-a');
  ids.B = bank('CHF Zweitkonto', CHF_PLAIN, 'CHF', ledger('1021', 'Bank CHF 2'), 'b-b');
  ids.E1 = bank('EUR Konto', PLAIN_IBAN, 'EUR', ledger('1022', 'Bank EUR'), 'b-e1');
  ids.E2 = bank('EUR Deutschland', DE_IBAN, 'EUR', ledger('1023', 'Bank EUR DE'), 'b-e2');
  const customer = (k, address = true) =>
    ok(
      call('create_contact', {
        partyRole: 'customer',
        name: `Beispiel Kunde ${k} AG`,
        ...(address ? { address: { street: 'Hauptstrasse', houseNo: '7', zip: '3000', city: 'Bern', country: 'CH' } } : {}),
        idempotencyKey: `c-${k}`,
      }),
      'contact',
    ).contact.id;
  const ctx = makeContext(st, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  return { deps, workspaceId, call, ids, customer, ctx, ledger, bank };
}

/** Make an issued invoice a legacy one (a book issued before S1a): its snapshot row removed, on this test's own DB. */
function dropSnapshot(w, id) {
  w.deps.store.db.exec('DROP TRIGGER IF EXISTS document_snapshot_no_delete');
  w.deps.store.db.prepare('DELETE FROM document_snapshot WHERE workspace_id = ? AND document_id = ?').run(w.workspaceId, id);
}

/** Issue one invoice of CHF/EUR 1'000 + 8.1 % VAT, due 15.12.2026. */
function invoice(w, k, currency, { address = true } = {}) {
  const id = ok(
    w.call('create_document', {
      type: 'invoice',
      contactId: w.customer(k, address),
      currency,
      dueDate: '2026-12-15',
      lines: [{ description: 'Restauration', unitPriceMinor: 100000, taxCode: 'UST81' }],
      idempotencyKey: `d-${k}`,
    }),
    'create_document',
  ).document.id;
  ok(w.call('issue_invoice', { invoiceId: id, idempotencyKey: `i-${k}` }), 'issue');
  return id;
}

const setting = (w, key, value, k) => ok(w.call('settings_set', { key, value, reason: 'Testfall', idempotencyKey: k }), key);
const forecast = (w, currency, bankAccountIds) => ok(w.call('liquidity_forecast', { currency, bankAccountIds }), `forecast ${currency}`);
/** Where one document's receipt went: counted (with or without the unknown tag), excluded (with reason), or absent. */
function placeOf(f, ref) {
  const flow = f.flows.find((x) => x.ref === ref);
  if (flow !== undefined) return flow.provenance.includes('account_unknown') ? 'unknown' : 'here';
  const ex = f.excluded.find((x) => x.ref === ref);
  return ex === undefined ? 'absent' : `excluded:${ex.reason}`;
}

test('a CHF invoice on the profile QR-IBAN lands on that account, and nowhere else', () => {
  const w = world();
  const id = invoice(w, 'chf', 'CHF');
  const snap = documentSnapshotOf(w.ctx, id);
  assert.equal(snap.bank.iban, QR_IBAN);
  assert.equal(snap.bank.source, 'workspace');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.A]), id), 'here');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.B]), id), 'excluded:other_account');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.A, w.ids.B]), id), 'here', 'pooled: counted once');
});

test('a EUR invoice frozen to the EUR account lands on the EUR account only', () => {
  const w = world();
  const id = invoice(w, 'eur', 'EUR');
  const snap = documentSnapshotOf(w.ctx, id);
  assert.equal(snap.bank.bankAccountId, w.ids.E1);
  assert.equal(snap.bank.source, 'currency_account');
  // On the CHF account it is never counted: it is a EUR flow (no FX), named as such.
  const chf = forecast(w, 'CHF', [w.ids.A]);
  assert.equal(placeOf(chf, id), 'excluded:other_currency');
  assert.ok(!chf.flows.some((x) => x.ref === id));
  // On the EUR account it was frozen to: counted plainly (the defect excluded it as other_account).
  const e1 = forecast(w, 'EUR', [w.ids.E1]);
  assert.equal(placeOf(e1, id), 'here');
  assert.equal(e1.flows.find((x) => x.ref === id).amountMinor, 108100);
  assert.equal(e1.assumptions.accountUnknown.count, 0);
  // On the other EUR account: named, not counted.
  assert.equal(placeOf(forecast(w, 'EUR', [w.ids.E2]), id), 'excluded:other_account');
});

test('a mapped account: the invoice lands on the account the mapping froze, and a later change moves nothing', () => {
  const w = world();
  setting(w, 'invoices.bank_account_by_currency', `CHF=${w.ids.B}`, 'map');
  const id = invoice(w, 'map', 'CHF');
  assert.equal(documentSnapshotOf(w.ctx, id).bank.bankAccountId, w.ids.B);
  // The defect counted it on the profile account A.
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.A]), id), 'excluded:other_account');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.B]), id), 'here');
  // The mapping moves to A after issue: the issued invoice still asks to be paid into B.
  setting(w, 'invoices.bank_account_by_currency', `CHF=${w.ids.A}`, 'remap');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.B]), id), 'here');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.A]), id), 'excluded:other_account');
});

const UNPINNED = 'liquidity.unpinned_receipt_account';

test('D251: the setting exists, money path, human only, default unknown', () => {
  const w = world();
  const row = ok(w.call('settings_list', {}), 'settings_list').settings.find((x) => x.key === UNPINNED);
  assert.ok(row, 'registered');
  assert.equal(row.default, 'unknown');
  assert.equal(row.value, 'unknown');
  const def = settingDef(UNPINNED);
  assert.equal(isMoneyPathSetting(def), true);
  assert.equal(def.humanOnly, true);
  assert.deepEqual(def.schema.values, ['unknown', 'current']);
});

test('D254 item 2: an invoice issued without a payment part is unpinned: unknown by default, today\'s resolved account under current', () => {
  // Its paper names no account, so the books cannot say where the customer pays: under `unknown` (default) it is
  // counted on the chosen accounts and tagged; under `current` it lands where an invoice issued today would be paid
  // (a refusal or an IBAN that cannot carry the bill stays account_unknown, the two critic findings below).
  const w = world();
  const id = invoice(w, 'nopp', 'CHF', { address: false });
  assert.equal(documentSnapshotOf(w.ctx, id).bank, null, 'issued without a payment part');
  for (const acc of [w.ids.A, w.ids.B]) assert.equal(placeOf(forecast(w, 'CHF', [acc]), id), 'unknown', `unknown on ${acc}`);
  setting(w, UNPINNED, 'current', 'cur');
  // Today: no mapping, the profile QR-IBAN's account A.
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.A]), id), 'here');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.B]), id), 'excluded:other_account');
  // Today's account moves with the mapping (no account was promised to the customer).
  setting(w, 'invoices.bank_account_by_currency', `CHF=${w.ids.B}`, 'map');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.B]), id), 'here');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.A]), id), 'excluded:other_account');
  // Back to `unknown`: tagged again, whatever the mapping says.
  setting(w, UNPINNED, 'unknown', 'unk');
  for (const acc of [w.ids.A, w.ids.B]) assert.equal(placeOf(forecast(w, 'CHF', [acc]), id), 'unknown', `unknown again on ${acc}`);
});

test('a legacy invoice without a snapshot: unknown by default, where today resolves under current, tagged when nothing does', () => {
  const w = world();
  const id = invoice(w, 'legacy', 'CHF');
  dropSnapshot(w, id);
  assert.equal(documentSnapshotOf(w.ctx, id), undefined, 'a book issued before S1a');
  setting(w, 'invoices.bank_account_by_currency', `CHF=${w.ids.B}`, 'map');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.B]), id), 'unknown');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.A]), id), 'unknown');
  setting(w, UNPINNED, 'current', 'cur');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.B]), id), 'here');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.A]), id), 'excluded:other_account');

  // No mapping and no profile IBAN: no account can be named, so the receipt is counted and said.
  const v = world({ key: 'ws2' });
  const lid = invoice(v, 'legacy2', 'CHF');
  dropSnapshot(v, lid);
  v.deps.store.db.prepare('UPDATE workspace SET creditor_iban = NULL WHERE id = ?').run(v.workspaceId);
  const f = forecast(v, 'CHF', [v.ids.B]);
  assert.equal(placeOf(f, lid), 'unknown');
  assert.deepEqual(f.assumptions.accountUnknown.kinds, ['receivable']);
});

test('a G21 migrated open item froze no account: unknown by default, where today resolves under current', () => {
  const w = world();
  const plan = ok(createPlan(w.ctx, { sourceSystem: 'csv', cutoverDate: '2026-10-31', idempotencyKey: 'plan' }), 'plan');
  const contactId = w.customer('migrated');
  const imp = ok(
    importOpenItems(w.ctx, {
      planId: plan.planId,
      side: 'ar',
      rows: [{ contactId, number: 'ALT-001', issueDate: '2026-10-15', dueDate: '2026-12-10', currency: 'CHF', declaredTotalMinor: 108100, lines: [{ description: 'Übernommene Rechnung', netMinor: 100000, taxMinor: 8100, taxCode: 'UST81', supplyDate: '2026-10-15' }] }],
      idempotencyKey: 'imp',
    }),
    'import',
  );
  assert.equal(imp.importedCount, 1);
  const id = w.deps.store.db.prepare("SELECT id FROM document WHERE workspace_id = ? AND origin = 'migrated'").get(w.workspaceId).id;
  assert.equal(documentSnapshotOf(w.ctx, id), undefined, 'a migrated item has no snapshot');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.A]), id), 'unknown');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.B]), id), 'unknown');
  setting(w, UNPINNED, 'current', 'cur');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.A]), id), 'here');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.B]), id), 'excluded:other_account');
});

test('a Serie not yet issued lands where its run day will name: the EUR account for a EUR Serie', () => {
  const w = world();
  const s = ok(
    w.call('create_recurring_schedule', {
      contactId: w.customer('rec'),
      currency: 'EUR',
      interval: 'monthly',
      anchorDate: '2026-12-01',
      dueDays: 10,
      lines: [{ description: 'Wartung', unitPriceMinor: 50000, taxCode: 'UST81' }],
      idempotencyKey: 'rec',
    }),
    'schedule',
  );
  const sid = s.schedule?.id ?? s.scheduleId;
  const recOn = (f) => f.flows.filter((x) => x.kind === 'recurring' && x.ref.startsWith(`${sid}@`));
  const onE1 = forecast(w, 'EUR', [w.ids.E1]);
  assert.ok(recOn(onE1).length > 0, 'counted on the EUR account');
  assert.ok(recOn(onE1).every((x) => !x.provenance.includes('account_unknown')));
  const onE2 = forecast(w, 'EUR', [w.ids.E2]);
  assert.deepEqual(recOn(onE2), []);
  assert.ok(onE2.excluded.some((x) => x.kind === 'recurring' && x.reason === 'other_account' && x.ref.startsWith(`${sid}@`)));
});

test('§H-TENANT: another workspace\'s account carrying the same IBAN is never used', () => {
  const deps = { store: new SqliteStore({ clock: fixedClock(AT) }), clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio' };
  // The OTHER book first, so its row would win any unscoped "first by id" match.
  const other = world({ deps, key: 'other' });
  assert.ok(other.ids.A);
  // This book's profile names the same QR-IBAN, but it holds no account carrying it.
  const w = world({ deps, key: 'mine', withA: false });
  // A second CHF account of its own (a plain IBAN), so a forecast on B alone is a partial one.
  ok(w.call('create_account', { number: '1024', name: 'Bank CHF 3', type: 'asset', idempotencyKey: 'acc-1024' }), 'ledger');
  const ledger1024 = w.deps.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1024'").get(w.workspaceId).id;
  ok(w.call('create_bank_account', { name: 'CHF Drittkonto', iban: 'CH1700999000000654321', currency: 'CHF', ledgerAccountId: ledger1024, idempotencyKey: 'b-c' }), 'bank C');
  const id = invoice(w, 'tenant', 'CHF');
  assert.equal(documentSnapshotOf(w.ctx, id).bank.iban, QR_IBAN);
  const f = forecast(w, 'CHF', [w.ids.B]);
  // Not "elsewhere" (the other book's ledger) and not silently on B: counted on the chosen account and said.
  assert.equal(placeOf(f, id), 'unknown');
  assert.equal(f.assumptions.accountUnknown.count, 1);
  assert.ok(!f.excluded.some((x) => x.reason === 'other_account'));
});

test('a forecast over every account is unchanged: nothing is placed, nothing is tagged, under either value', () => {
  const w = world();
  setting(w, 'invoices.bank_account_by_currency', `CHF=${w.ids.B}`, 'map');
  const a = invoice(w, 'p1', 'CHF');
  const b = invoice(w, 'p2', 'CHF', { address: false });
  const f = forecast(w, 'CHF', undefined);
  assert.equal(placeOf(f, a), 'here');
  assert.equal(placeOf(f, b), 'here');
  assert.equal(f.assumptions.accountUnknown.count, 0);
  assert.ok(!f.excluded.some((x) => x.reason === 'other_account'));
  setting(w, UNPINNED, 'current', 'cur');
  assert.deepEqual(forecast(w, 'CHF', undefined), f, 'the setting never touches a full forecast');
  // Naming every account is the full forecast too.
  setting(w, UNPINNED, 'unknown', 'unk');
  assert.deepEqual(forecast(w, 'CHF', [w.ids.A, w.ids.B]).flows, f.flows);
});

/** A monthly Serie of 500 + 8.1 % VAT, due 10 days after each run. */
function serie(w, k, currency, anchorDate = '2026-12-01') {
  const s = ok(
    w.call('create_recurring_schedule', {
      contactId: w.customer(k),
      currency,
      interval: 'monthly',
      anchorDate,
      dueDays: 10,
      lines: [{ description: 'Wartung', unitPriceMinor: 50000, taxCode: 'UST81' }],
      idempotencyKey: `rec-${k}`,
    }),
    'schedule',
  );
  return s.schedule?.id ?? s.scheduleId;
}
const serieOn = (f, sid) => {
  const flows = f.flows.filter((x) => x.kind === 'recurring' && x.ref.startsWith(`${sid}@`));
  const ex = f.excluded.filter((x) => x.kind === 'recurring' && x.ref?.startsWith(`${sid}@`));
  return { flows, ex, places: [...flows.map((x) => (x.provenance.includes('account_unknown') ? 'unknown' : 'here')), ...ex.map((x) => `excluded:${x.reason}`)] };
};

test('critic finding 1: a mapping that no longer resolves makes every receipt it decides account_unknown, under both values', () => {
  const w = world();
  // A third CHF account C, so a forecast on A stays partial once B is archived.
  w.ids.C = w.bank('CHF Drittkonto', CHF_THIRD, 'CHF', w.ledger('1024', 'Bank CHF 3'), 'b-c');
  setting(w, 'invoices.bank_account_by_currency', `CHF=${w.ids.B}`, 'map');
  const id = invoice(w, 'refuse', 'CHF', { address: false });
  assert.equal(documentSnapshotOf(w.ctx, id).bank, null);
  const sid = serie(w, 'refuse-rec', 'CHF');
  ok(w.call('archive_bank_account', { bankAccountId: w.ids.B, idempotencyKey: 'arch-b' }), 'archive B');
  // The issue writer refuses in this state: nothing can say where a new invoice would be paid.
  const probe = ok(
    w.call('create_document', { type: 'invoice', contactId: w.customer('probe'), currency: 'CHF', dueDate: '2026-12-15', lines: [{ description: 'x', unitPriceMinor: 1000, taxCode: 'UST81' }], idempotencyKey: 'd-probe' }),
    'probe',
  ).document.id;
  assert.equal(w.call('issue_invoice', { invoiceId: probe, idempotencyKey: 'i-probe' }).error, 'bank_account_not_found');
  for (const mode of ['unknown', 'current']) {
    if (mode !== 'unknown') setting(w, UNPINNED, mode, `m-${mode}`); // the default needs no write
    const f = forecast(w, 'CHF', [w.ids.A]);
    assert.equal(placeOf(f, id), 'unknown', `${mode}: the invoice`);
    const s = serieOn(f, sid);
    assert.ok(s.places.length > 0, 'the Serie is in the horizon');
    assert.deepEqual([...new Set(s.places)], ['unknown'], `${mode}: the Serie occurrences (the defect counted them untagged on A)`);
  }
});

test('critic finding 2: a resolved IBAN that cannot carry the bill is account_unknown (two EUR accounts), under both values', () => {
  const w = world();
  // A second EUR account with a plain CH IBAN: D250 does not guess between two, so the resolve names the profile
  // QR-IBAN, which cannot carry a EUR bill from 14.11.2026.
  const E3 = w.bank('EUR Zweitkonto', CH_OTHER, 'EUR', w.ledger('1025', 'Bank EUR 2'), 'b-e3');
  const id = invoice(w, 'two-eur', 'EUR');
  assert.equal(documentSnapshotOf(w.ctx, id).bank, null, 'no conformant payment part');
  const sid = serie(w, 'two-eur', 'EUR');
  for (const mode of ['unknown', 'current']) {
    if (mode !== 'unknown') setting(w, UNPINNED, mode, `m2-${mode}`); // the default needs no write
    for (const chosen of [w.ids.E1, E3]) {
      const f = forecast(w, 'EUR', [chosen]);
      assert.equal(placeOf(f, id), 'unknown', `${mode}: the invoice on ${chosen}`);
      assert.deepEqual([...new Set(serieOn(f, sid).places)], ['unknown'], `${mode}: the Serie on ${chosen}`);
      assert.ok(f.assumptions.accountUnknown.count > 0);
      assert.ok(!f.excluded.some((x) => x.reason === 'other_account'), 'never excluded as another account');
    }
  }
  // The full EUR forecast counts both, untagged.
  const full = forecast(w, 'EUR', undefined);
  assert.equal(placeOf(full, id), 'here');
  assert.deepEqual([...new Set(serieOn(full, sid).places)], ['here']);
});

test('critic finding 2: the fallback off, one EUR account: a EUR Serie and Mandat are account_unknown, not on the CHF account', () => {
  const w = world();
  setting(w, 'invoices.currency_account_fallback', 'off', 'fb-off');
  const sid = serie(w, 'off', 'EUR');
  ok(w.call('retainer_create', { contactId: w.customer('mandat-off'), period: 'monthly', feeRappen: 150000, includedHours: 10, startsOn: '2026-12-01', currency: 'EUR', dueDays: 10 }), 'mandat');
  for (const chosen of [w.ids.E1, w.ids.E2]) {
    const f = forecast(w, 'EUR', [chosen]);
    assert.deepEqual([...new Set(serieOn(f, sid).places)], ['unknown'], `the Serie on ${chosen}`);
    const fees = f.flows.filter((x) => x.ref.startsWith('retainer:'));
    assert.ok(fees.length > 0);
    assert.ok(fees.every((x) => x.provenance.includes('account_unknown')), `the Mandat fees on ${chosen}`);
  }
});

test('a Mandat fee lands where its billing day will name: the EUR account for a EUR Mandat', () => {
  const w = world();
  ok(w.call('retainer_create', { contactId: w.customer('mandat'), period: 'monthly', feeRappen: 150000, includedHours: 10, startsOn: '2026-12-01', currency: 'EUR', dueDays: 10 }), 'mandat');
  const fees = (f) => f.flows.filter((x) => x.ref.startsWith('retainer:'));
  const onE1 = forecast(w, 'EUR', [w.ids.E1]);
  assert.ok(fees(onE1).length > 0, 'counted on the EUR account');
  assert.ok(fees(onE1).every((x) => !x.provenance.includes('account_unknown')));
  const onE2 = forecast(w, 'EUR', [w.ids.E2]);
  assert.deepEqual(fees(onE2), []);
  assert.ok(onE2.excluded.some((x) => x.reason === 'other_account' && x.ref.startsWith('retainer:')));
});

test('an occurrence issued before the cutover is paid into the profile QR-IBAN; one after it into the EUR account', () => {
  // Today is 02.11.2026: the Serie runs on 10.11 (v2.3, the QR-IBAN may still carry EUR) and 10.12 (v2.4).
  const w = world({ at: '2026-11-02T09:00:00.000Z' });
  const sid = serie(w, 'cut', 'EUR', '2026-11-10');
  const f = forecast(w, 'EUR', [w.ids.E1]);
  const s = serieOn(f, sid);
  assert.deepEqual(s.ex.map((x) => x.ref), [`${sid}@2026-11-10`], 'the run before the cutover lands on the CHF QR account');
  assert.equal(s.ex[0].reason, 'other_account');
  assert.ok(s.flows.some((x) => x.ref === `${sid}@2026-12-10` && !x.provenance.includes('account_unknown')), 'the run after it lands on E1');
});

test('a frozen account later archived: unknown by default, today\'s resolved account under current', () => {
  const w = world();
  w.ids.C = w.bank('CHF Drittkonto', CHF_THIRD, 'CHF', w.ledger('1024', 'Bank CHF 3'), 'b-c');
  setting(w, 'invoices.bank_account_by_currency', `CHF=${w.ids.B}`, 'map');
  const id = invoice(w, 'arch', 'CHF');
  assert.equal(documentSnapshotOf(w.ctx, id).bank.bankAccountId, w.ids.B);
  setting(w, 'invoices.bank_account_by_currency', `CHF=${w.ids.A}`, 'remap');
  ok(w.call('archive_bank_account', { bankAccountId: w.ids.B, idempotencyKey: 'arch-b' }), 'archive B');
  const f = forecast(w, 'CHF', [w.ids.A]);
  assert.equal(placeOf(f, id), 'unknown');
  assert.equal(f.assumptions.accountUnknown.count, 1);
  setting(w, UNPINNED, 'current', 'cur');
  // D251 item 4: `current` is today's resolved account (the mapping now names A), never the archived B, which no
  // forecast can choose (D251 round 2 critic major).
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.A]), id), 'here');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.C]), id), 'excluded:other_account');
});

test('a frozen account archived while still mapped: today\'s resolve refuses, so unknown under current too', () => {
  const w = world();
  w.ids.C = w.bank('CHF Drittkonto', CHF_THIRD, 'CHF', w.ledger('1024', 'Bank CHF 3'), 'b-c');
  setting(w, 'invoices.bank_account_by_currency', `CHF=${w.ids.B}`, 'map');
  const id = invoice(w, 'arch-m', 'CHF');
  ok(w.call('archive_bank_account', { bankAccountId: w.ids.B, idempotencyKey: 'arch-bm' }), 'archive B');
  for (const value of ['unknown', 'current']) {
    setting(w, UNPINNED, value, `v-${value}`);
    for (const acc of [w.ids.A, w.ids.C]) assert.equal(placeOf(forecast(w, 'CHF', [acc]), id), 'unknown', `${value} on ${acc}`);
  }
});

test('a snapshot whose payload has no bank key at all counts as unpinned, never as issued without a payment part', () => {
  const w = world();
  const id = invoice(w, 'shape', 'CHF');
  const db = w.ctx.store.db;
  const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'document_snapshot'").all();
  for (const t of triggers) db.exec(`DROP TRIGGER ${t.name}`);
  db.prepare("UPDATE document_snapshot SET payload_json = json_remove(payload_json, '$.bank') WHERE document_id = ?").run(id);
  for (const t of triggers) db.exec(t.sql);
  const back = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'document_snapshot' ORDER BY name").all().map((t) => t.name);
  assert.deepEqual(back, triggers.map((t) => t.name).sort(), 'the immutability triggers are back');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.A]), id), 'unknown');
  setting(w, UNPINNED, 'current', 'shape-cur');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.A]), id), 'here');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.B]), id), 'excluded:other_account');
});

test('D254 item 1: a frozen account whose IBAN was edited since: unknown by default, today\'s resolved account under current', () => {
  const w = world();
  setting(w, 'invoices.bank_account_by_currency', `CHF=${w.ids.B}`, 'map');
  const id = invoice(w, 'edit', 'CHF');
  assert.equal(documentSnapshotOf(w.ctx, id).bank.iban, CHF_PLAIN);
  ok(w.call('update_bank_account', { bankAccountId: w.ids.B, iban: CHF_THIRD, idempotencyKey: 'edit-b' }), 'edit IBAN');
  // No row of this book carries the frozen IBAN any more: the default counts and tags it on every chosen account.
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.B]), id), 'unknown', 'unknown on B');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.A]), id), 'unknown', 'unknown on A');
  // `current`: today's resolved account, as for an archived one (the mapping still names B, now with the edited IBAN).
  setting(w, UNPINNED, 'current', 'e-current');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.B]), id), 'here', 'current on B');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.A]), id), 'excluded:other_account', 'current on A');
  // Today's resolve moves with the mapping.
  setting(w, 'invoices.bank_account_by_currency', `CHF=${w.ids.A}`, 'remap');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.A]), id), 'here', 'current on A after the remap');
  assert.equal(placeOf(forecast(w, 'CHF', [w.ids.B]), id), 'excluded:other_account', 'current on B after the remap');
});

test('D254 item 1: an edited frozen IBAN under current stays account_unknown when today\'s resolve refuses or cannot carry the bill', () => {
  // Refuses: the mapping names an archived account.
  const w = world();
  w.ids.C = w.bank('CHF Drittkonto', CHF_THIRD, 'CHF', w.ledger('1024', 'Bank CHF 3'), 'b-c');
  setting(w, 'invoices.bank_account_by_currency', `CHF=${w.ids.B}`, 'map');
  const id = invoice(w, 'edit-r', 'CHF');
  ok(w.call('update_bank_account', { bankAccountId: w.ids.B, iban: CH_OTHER, idempotencyKey: 'edit-br' }), 'edit IBAN');
  ok(w.call('archive_bank_account', { bankAccountId: w.ids.B, idempotencyKey: 'arch-br' }), 'archive B');
  setting(w, UNPINNED, 'current', 'r-current');
  for (const acc of [w.ids.A, w.ids.C]) assert.equal(placeOf(forecast(w, 'CHF', [acc]), id), 'unknown', `refusing resolve on ${acc}`);

  // Cannot carry: a EUR invoice frozen to E1, E1's IBAN edited, then a second plain EUR account so D250 does not
  // guess between two and the resolve names the profile QR-IBAN, which cannot carry a EUR bill from 14.11.2026.
  const v = world({ key: 'ws-carry' });
  const eid = invoice(v, 'edit-c', 'EUR');
  assert.equal(documentSnapshotOf(v.ctx, eid).bank.bankAccountId, v.ids.E1);
  ok(v.call('update_bank_account', { bankAccountId: v.ids.E1, iban: CHF_THIRD, idempotencyKey: 'edit-e1' }), 'edit IBAN');
  v.bank('EUR Zweitkonto', CH_OTHER, 'EUR', v.ledger('1025', 'Bank EUR 2'), 'b-e3');
  setting(v, UNPINNED, 'current', 'c-current');
  for (const acc of [v.ids.E1, v.ids.E2]) assert.equal(placeOf(forecast(v, 'EUR', [acc]), eid), 'unknown', `uncarried resolve on ${acc}`);
});
