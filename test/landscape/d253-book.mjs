/**
 * D253 rebuild: THE SYNTHETIC BOOK the masked-copy suites copy, built through the verbs on a real file (ported from
 * the stopped branch `claude/d253-masked-copy-rebuild`, extended with the leak classes the rebuild names: a camt.053
 * statement whose payer names and amounts the engine folds into `content_hash` and `entry_key`, a bank rule keyed on a
 * counterparty name, free text in odd columns): an issued invoice with a payment part, a reminder with a booked fee, a supplier paid by
 * pain.001, two employees with AHV numbers, payroll profiles, a garnished payout, a net-pay run and a hand-off export,
 * a GwG counter sale with ID copies, a confirmed order with an address.
 * Synthetic by construction: invented names, SIX sample IBANs, made-up numbers with valid check digits.
 */

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen, systemIdGen } from '../../dist/core/ids.js';
import { fixedClock } from '../../dist/core/clock.js';
import { envCreate } from '../../dist/core/landscape/index.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';
import { camt } from '../banking/bank-inbox-support.mjs';
import { allowMaskedCopies } from './masked-copies-support.mjs';

export const AT = '2026-06-15T08:00:00.000Z';

/** A valid CH IBAN for an invented account on a published clearing number (mod-97). */
export function makeIban(iid, account) {
  const bban = `${iid}${account}`;
  const numeric = `${bban}CH00`.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rem = 0;
  for (const d of numeric) rem = (rem * 10 + Number(d)) % 97;
  return `CH${String(98 - rem).padStart(2, '0')}${bban}`;
}
/** ISO 13616: rearrange, numericise, mod 97 must be 1 (written here, so the check is not the code under test). */
export function ibanIsValid(iban) {
  const t = `${iban.slice(4)}${iban.slice(0, 4)}`.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rem = 0;
  for (const d of t) rem = (rem * 10 + Number(d)) % 97;
  return /^CH\d{19}$/.test(iban) && rem === 1;
}
/** The UID check digit (eCH-0097: weights 5 4 3 2 7 6 5 4, mod 11), written here for the same reason. */
function uidCheckDigit(eight) {
  const w = [5, 4, 3, 2, 7, 6, 5, 4];
  const r = (11 - ([...eight].reduce((a, d, i) => a + w[i] * Number(d), 0) % 11)) % 11;
  return r === 10 ? null : r;
}
export function validUid(eight) {
  const d = `${eight}${uidCheckDigit(eight)}`;
  return `CHE-${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}`;
}

export const REAL = {
  company: 'Qwerzwerk AG',
  uid: validUid('11628127'),
  creditorQrIban: 'CH4431999123000889012',
  bankIban: 'CH9300762011623852957',
  customer: 'Qwerzkundin Feldmann',
  street: 'Qwerzgasse',
  town: 'Qwerzwil',
  email: 'kasse@qwerz.example',
  vendor: 'Qwerzlieferant GmbH',
  vendorIban: makeIban('00762', '000000700007'),
  employee: ['Qwerzina', 'Muster'],
  employee2: ['Qwerzo', 'Beispiel'],
  ahv: '756.1234.5678.97',
  ahv2: '756.9217.0769.85',
  salaryIban: makeIban('00762', '000000100001'),
  garnishIban: makeIban('00762', '000000900009'),
  buyer: 'Qwerzhotel Bergsicht AG',
  buyerAddress: 'Qwerzdorfstrasse 1, 3818 Qwerzwald',
  municipality: 'Qwerzhausen',
  delivery: 'Qwerzlager\nQwerzweg 9\n6000 Qwerzern',
  idCopy: 'QWERZ-AUSWEIS-PDF',
  payer: 'Qwerzzahler Hugentobler',
  payerIban: makeIban('00762', '000000300003'),
  payer2: 'qwerzfrau',
};
/**
 * Amounts no other figure of the book has: the camt.053 lines (the engine folds them, with the payer names, into
 * `bank_statement.content_hash`). At `structure_synthetic` none of them may survive anywhere in the copy.
 */
export const DISTINCT_AMOUNTS = [9876543, 8765431, 7654319];
/** Every distinctive real value, as it may appear (also compacted, also in the AHV's digit form). */
export const NEEDLES = [
  'Qwerz', 'qwerz', REAL.uid, REAL.payerIban, 'Hugentobler', REAL.uid.replace(/\D/g, ''), REAL.creditorQrIban, REAL.bankIban, REAL.vendorIban, REAL.salaryIban, REAL.garnishIban,
  REAL.ahv, REAL.ahv.replace(/\D/g, ''), REAL.ahv2, REAL.ahv2.replace(/\D/g, ''), 'QWERZ',
];

export const must = (res, what) => {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
};

/** The synthetic source book, built through the verbs. Returns the store and the workspace id. */
export function buildBook(location) {
  const clock = fixedClock(AT);
  const store = new SqliteStore({ location, clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
  const ws = must(getAction('create_workspace').run(deps, { name: REAL.company, idempotencyKey: 'ws' }), 'ws').workspaceId;
  pinLegacyIssue(store.db, ws);
  const c = (verb, input = {}) => getAction(verb).run(deps, { workspaceId: ws, ...input });
  const m = (verb, input = {}) => must(c(verb, input), verb);
  const acc = (n) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ws, n).id;
  let k = 0;
  // D253 M4: every idempotency key a caller chose here names a person, the way a script may build one.
  const key = (t) => `${t}-Qwerz Feldmann-${(k += 1)}`;
  m('vat_seed_defaults');
  m('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  m('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: key('vat') });
  // D253 M1: an own account, a renamed seed account, an own tax code and a relabelled seed code.
  m('create_account', { number: '6599', name: 'Qwerz Beratungsaufwand', type: 'expense', idempotencyKey: key('acc') });
  m('update_account', { accountId: acc('1060'), name: 'Qwerz Wertschriften' });
  m('vat_code_upsert', { code: 'UST81Q', kind: 'output', rateBp: 810, formLine: '303', label: 'Qwerz Sondersatz', idempotencyKey: key('tc') });
  m('vat_code_upsert', { code: 'UST26', kind: 'output', rateBp: 260, formLine: '313', label: 'Qwerz reduziert', idempotencyKey: key('tc') });
  // D253 M3: free-text settings (a header text, a folder path, a list of reasons), an account number, item 7's QST.
  for (const [s, v] of [
    ['purchasing.header_text', 'Qwerz Einkaufsbedingungen'],
    ['files.belegeingang_folder', '/Users/qwerz/Belege'],
    ['deals.lost_reasons', 'Qwerz zu teuer; Preis'],
    ['invoices.default_revenue_account', '3400'],
    ['payroll.source_tax', 'on'],
    ['sales_orders.allow_hold', 'on'],
  ]) {
    m('settings_set', { key: s, value: v, idempotencyKey: key('set') });
  }
  m('update_company_profile', { uid: REAL.uid, mwstNo: `${REAL.uid} MWST` });
  m('set_creditor_profile', { creditorName: REAL.company, address: { street: REAL.street, buildingNo: '7', zip: '8471', town: REAL.town, country: 'CH' }, qrIban: REAL.creditorQrIban });
  const bankId = m('create_bank_account', { name: 'Qwerz Hauptkonto', iban: REAL.bankIban, ledgerAccountId: acc('1020'), idempotencyKey: key('bank') }).bankAccountId;
  for (const [s, v] of [['pos.enabled', 'on'], ['payroll.pay_net', 'on'], ['cash.gwg_warning', 'on'], ['hr.public_holidays', '08-15, good_friday'], ['cash.gwg_limit_minor', 100000]]) m('settings_set', { key: s, value: v, idempotencyKey: key('set') });

  // Sales: an issued invoice with a payment part, then a reminder with a booked fee.
  const customerId = m('create_contact', {
    partyRole: 'customer',
    name: REAL.customer,
    address: { street: REAL.street, houseNo: '12', zip: '8471', city: REAL.town, country: 'CH' },
    email: REAL.email,
    idempotencyKey: key('c'),
  }).contact.id;
  m('set_dunning_config', {
    levels: [
      { level: 1, daysOverdue: 10, feeMinor: 3000, bookFee: true, feeIncomeAccountId: acc('3600') },
      { level: 2, daysOverdue: 20, feeMinor: 0 },
      { level: 3, daysOverdue: 30, feeMinor: 0 },
    ],
    idempotencyKey: key('dun'),
  });
  const invoiceId = m('create_document', {
    type: 'invoice',
    contactId: customerId,
    currency: 'CHF',
    dueDate: '2026-05-01',
    notes: 'Qwerz Notiz zur Rechnung',
    lines: [{ description: 'Qwerz Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }],
    idempotencyKey: key('doc'),
  }).document.id;
  m('issue_invoice', { invoiceId, idempotencyKey: key('iss') });
  const runId = m('propose_dunning_run', { idempotencyKey: key('p') }).runId;
  m('issue_dunning_run', { runId, confirmed: true, idempotencyKey: key('ir') });

  // Purchasing: a supplier paid by a pain.001 file.
  const vendorId = m('create_contact', { partyRole: 'vendor', name: REAL.vendor, email: 'buchhaltung@qwerz.example', idempotencyKey: key('v') }).contact.id;
  m('set_creditor_bank_profile', { vendorId, iban: REAL.vendorIban, idempotencyKey: key('cbp') });
  const billId = m('create_vendor_bill', { vendorId, billDate: '2026-05-10', vendorReference: 'QWERZ-R-1', amountMinor: 20000, taxCode: 'none', expenseAccountId: acc('6500'), idempotencyKey: key('vb') }).vendorBillId;
  m('post_vendor_bill', { vendorBillId: billId, idempotencyKey: key('pvb') });
  const batchId = m('create_payment_batch', { bankAccountId: bankId, itemIds: [billId], executionDate: '2026-06-22', idempotencyKey: key('batch') }).batchId;
  m('generate_pain001', { batchId, idempotencyKey: key('pain') });

  // Payroll: two people, profiles, a garnished payout, a net-pay run, a hand-off export.
  const emp = (names, ahvNr) => m('hr_employee_upsert', { employee: { firstName: names[0], lastName: names[1], ahvNr, employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: key('emp') }).employee.id;
  const e1 = emp(REAL.employee, REAL.ahv);
  const e2 = emp(REAL.employee2, REAL.ahv2);
  for (const e of [e1, e2]) {
    // D253 item 7: the first person pays church tax (QST tariff B2Y), the second does not (A0N).
    const sourceTax = e === e1 ? { canton: 'ZH', tariffCode: 'B2Y' } : { canton: 'ZH', tariffCode: 'A0N' };
    // Code critic r1: the first person's permit (N, asylum) and nationality are what the profile rules must hide.
    const who = e === e1 ? { nationality: 'SY', permit: 'N', sex: 'm', workDays: 'mon,tue,wed-am' } : { nationality: 'DE', permit: 'B', sex: 'f' };
    m('payroll_profile_set', { employeeId: e, profile: { birthDate: '1984-03-17', ...who, residenceCanton: 'ZH', residenceMunicipality: REAL.municipality, workplace: REAL.town, sourceTax }, idempotencyKey: key('prof') });
  }
  m('payroll_payout_profile_set', { employeeId: e1, iban: REAL.salaryIban, garnishment: { iban: REAL.garnishIban, payeeName: 'Qwerz Betreibungsamt', reference: 'QWERZ-PF-1', amountMinor: 50000 }, idempotencyKey: key('pay') });
  m('payroll_payout_profile_set', { employeeId: e2, iban: REAL.salaryIban, idempotencyKey: key('pay') });
  m('payroll_net_pay', { runMonth: '2026-05', bankAccountId: bankId, lines: [{ employeeId: e1, netMinor: 400000 }, { employeeId: e2, netMinor: 300000 }], confirm: true, idempotencyKey: key('net') });
  m('payroll_handoff_export', { format: 'json', idempotencyKey: key('ho') });

  // The counter: a GwG sale with the buyer and the ID copies.
  const up = (name) => m('files_upload', { title: `Qwerz ${name}`, filename: `qwerz-${name}.pdf`, mime: 'application/pdf', contentBase64: Buffer.from(`%PDF-1.4 ${REAL.idCopy} ${REAL.buyer}`).toString('base64'), idempotencyKey: key('f') });
  const fid = (r) => r.file?.id ?? r.fileId ?? r.id;
  m('pos_sale_post', {
    date: '2026-06-10',
    lines: [{ description: 'Qwerz Ladeneinrichtung', unitPriceMinor: 150000 }],
    tenders: [{ tender: 'cash', amountMinor: 150000 }],
    buyerName: REAL.buyer,
    buyerAddress: REAL.buyerAddress,
    gwg: { dealRef: 'Qwerz Projekt', idCopyFileId: fid(up('ausweis')), beneficialOwnerFileId: fid(up('formular-a')) },
    idempotencyKey: key('pos'),
  });

  // An order with an address, confirmed, with stock to deliver.
  const itemId = m('create_item', { name: 'Holzregal', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', trackStock: true, idempotencyKey: key('it') }).item.id;
  // The item history (D00 US-D00.25) keeps what a field held before: a person's name typed into a note, and a price.
  m('update_item', { itemId, patch: { note: `Sonderanfertigung ${REAL.payer}`, defaultUnitPriceMinor: DISTINCT_AMOUNTS[0] } });
  m('update_item', { itemId, patch: { note: null, defaultUnitPriceMinor: 5000 } });
  const locationId = m('stock_location_upsert', { name: 'Hauptlager', idempotencyKey: key('loc') }).location.id;
  m('stock_move', { itemId, locationId, qty: 5, reason: 'receipt', unitCostMinor: 2000, movedAt: '2026-03-01', idempotencyKey: key('mv') });
  const orderId = m('sales_order_create', { contactId: customerId, deliveryAddress: REAL.delivery, customerReference: 'Qwerz Bestellung 7', lines: [{ itemId, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }], idempotencyKey: key('so') }).salesOrder.id;
  m('sales_order_confirm', { salesOrderId: orderId, idempotencyKey: key('sok') });
  // D253 M2: a hold and a release with reasons that name the customer (written into the audit verb).
  m('sales_order_hold', { salesOrderId: orderId, reason: 'Qwerzkundin zahlt nicht', idempotencyKey: key('hold') });
  m('sales_order_release', { salesOrderId: orderId, reason: 'Qwerzkundin hat bezahlt', idempotencyKey: key('rel') });
  // A house note on the supplier's bank key.
  m('hausbuch_note_set', { text: `Qwerz zahlt immer spät, IBAN ${REAL.vendorIban}`, scope: { kind: 'counterparty', ref: REAL.vendorIban }, idempotencyKey: key('hb') });
  // A camt.053 statement: payer names, an IBAN and distinctive amounts, folded by the engine into content_hash
  // (a plain join) and entry_key (the bank reference or the facts).
  const xml = camt({
    statementId: 'QWERZ-STMT-1',
    iban: REAL.bankIban,
    from: '2026-06-01',
    to: '2026-06-30',
    entries: [
      { ref: 'QWERZREF1', amountMinor: DISTINCT_AMOUNTS[0], cd: 'CRDT', date: '2026-06-05', name: REAL.payer, iban: REAL.payerIban, ustrd: `Rechnung ${REAL.payer} Juni`, e2e: 'QWERZ-E2E-1' },
      { ref: 'NONREF', amountMinor: DISTINCT_AMOUNTS[1], cd: 'CRDT', date: '2026-06-06', name: REAL.payer2, ustrd: 'qwerzfrau dankt' },
      { ref: 'QWERZREF3', amountMinor: DISTINCT_AMOUNTS[2], cd: 'DBIT', date: '2026-06-07', name: REAL.vendor, iban: REAL.vendorIban },
    ],
  });
  m('import_camt', { bankAccountId: bankId, xml, idempotencyKey: key('camt') });
  const lineId = store.db.prepare('SELECT id FROM bank_txn WHERE workspace_id = ? AND amount_minor = ?').get(ws, DISTINCT_AMOUNTS[0]).id;
  // A bank rule from the line: its counterparty key is `iban:<IBAN>` or `name:<name>`, its match text folded.
  m('set_bank_standard', { bankTxnId: lineId, accountId: acc('3200'), taxCode: null, label: `Qwerz Regel ${REAL.payer}`, matchText: 'Qwerz Juni', idempotencyKey: key('std') });
  const line2 = store.db.prepare('SELECT id FROM bank_txn WHERE workspace_id = ? AND amount_minor = ?').get(ws, DISTINCT_AMOUNTS[1]).id;
  m('set_bank_standard', { bankTxnId: line2, accountId: acc('3200'), taxCode: null, idempotencyKey: key('std') });
  // A07 §3.1b: a sale of the old rate undone under the new one, so `journal_entry.reversed_day` holds a day.
  const old = m('post_entry', { source: 'manual', date: '2023-12-20', lines: [{ account: acc('1100'), debit: 107700 }, { account: acc('3200'), credit: 100000, taxCode: 'UST81' }, { account: acc('2200'), credit: 7700 }], idempotencyKey: key('old') });
  m('reverse_entry', { entryId: old.entryId, date: '2024-02-01', idempotencyKey: key('undo') });
  return { store, workspaceId: ws, ids: { invoiceId, runId, batchId, orderId, locationId, vendorId, customerId, billId, e1, e2, bankId, lineId } };
}

/** A source and a target environment, the source holding the book. */
export function landscape() {
  const dir = mkdtempSync(join(tmpdir(), 'till-masked-'));
  let book;
  const seeders = {
    book: (p) => {
      book = buildBook(p);
      book.store.checkpoint();
      book.store.close();
      // D258: the owner of this synthetic book switched the masked copies on.
      allowMaskedCopies(p);
    },
    minimal: (p) => new SqliteStore({ location: p }).close(),
  };
  const deps = {
    supportDir: dir,
    environmentsRoot: join(dir, 'environments'),
    mainDbPath: join(dir, 'main', 'till.db'),
    actor: 'owner',
    now: () => AT,
    seeders,
    ids: systemIdGen,
    clock: { now: () => AT },
  };
  must(envCreate(deps, { name: 'src', policy: 'synthetic', seed: 'book', tierRank: 250, confirmed: true }), 'source');
  must(envCreate(deps, { name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true }), 'target');
  return { dir, deps, book, dstPath: join(dir, 'environments', 'dst', 'till.db'), srcPath: join(dir, 'environments', 'src', 'till.db') };
}

/** Every `table.column` of the db whose value (text, JSON or blob bytes) holds a needle. */
export function scan(db, needles) {
  const hits = [];
  for (const { name: t } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) {
    for (const c of db.pragma(`table_info("${t}")`)) {
      for (const n of needles) {
        const row = db.prepare(`SELECT 1 FROM "${t}" WHERE instr(CAST("${c.name}" AS TEXT), ?) > 0 OR instr(CAST("${c.name}" AS BLOB), CAST(? AS BLOB)) > 0 LIMIT 1`).get(n, n);
        if (row) {
          hits.push(`${t}.${c.name}: ${n}`);
          break;
        }
      }
    }
  }
  return hits;
}
