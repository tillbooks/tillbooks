/**
 * A11 US-A11.12 (D232, slice S3a): Ziffer 221, Leistungen im Ausland. `AUSLAND0` is a `zero` code on form
 * line 221: its turnover is declared in 200 and deducted in 221, apart from the exports of 220, inside 289,
 * and out of the Saldo base. A credit note nets in 200 and 221 of its own period. Store generation 20 seeds
 * the code into books that already hold codes. Fixtures are synthetic (Atelier Feldmann GmbH, CHE-999).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { computeVatReturn } from '../../dist/core/vat/abrechnung.js';
import { exportVatReturnEch0217 } from '../../dist/core/vat/ech0217.js';
import { updateCompanyProfile } from '../../dist/core/setup/companyProfile.js';
import { DEFAULT_TAX_CODES } from '../../dist/core/vat/enums.js';
import { DATA_MIGRATIONS, AUSLAND_CODE } from '../../dist/core/store/migrations.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { makeContext } from '../../dist/core/context.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { setup } from './support.mjs';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const Q3 = { periodStart: '2026-07-01', periodEnd: '2026-09-30' };

function world(opts) {
  const w = setup(opts);
  pinLegacyIssue(w.store.db, w.workspaceId); // Verkauf S1a (D232): an existing book (U3), this suite is not about the preflight
  w.store.db
    .prepare(
      `INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at, address_country)
       VALUES ('ct_af', ?, 'customer', 'Atelier Feldmann GmbH', 'CHF', 30, ?, 'DE')`,
    )
    .run(w.workspaceId, w.AT);
  const run = (verb, input) => getAction(verb).run(w.ctx, { workspaceId: w.workspaceId, ...input });
  return { ...w, run };
}

function issueInvoice(w, lines, key) {
  const draft = w.run('create_document', { type: 'invoice', contactId: 'ct_af', lines });
  assert.equal(draft.ok, true, JSON.stringify(draft));
  const issued = w.run('issue_invoice', { invoiceId: draft.document.id, idempotencyKey: key });
  assert.equal(issued.ok, true, JSON.stringify(issued));
  return draft.document.id;
}

const zline = (taxCode, unitPriceMinor) => ({ description: 'Beratung', quantityMilli: 1000, unitPriceMinor, taxCode });
const base = (ret, code) => ret.lines.find((l) => l.code === code)?.baseMinor;

test('the code master carries AUSLAND0 as a zero-rated sales code on form line 221', () => {
  const c = DEFAULT_TAX_CODES.find((x) => x.code === 'AUSLAND0');
  assert.deepEqual({ kind: c.kind, rateBp: c.rateBp, formLine: c.formLine }, { kind: 'zero', rateBp: 0, formLine: '221' });
});

test('effektiv: AUSLAND0 lands in 200 and 221, EXPORT0 in 220 apart, 289 is their sum, 299 the rest', () => {
  const w = world({ method: 'effektiv' });
  issueInvoice(w, [zline('UST81', 100000), zline('AUSLAND0', 50000), zline('EXPORT0', 20000)], 'i-1');
  const ret = computeVatReturn(w.ctx, Q3);
  assert.equal(ret.ok, true, JSON.stringify(ret));
  assert.equal(base(ret, '200'), 170000);
  assert.equal(base(ret, '220'), 20000);
  assert.equal(base(ret, '221'), 50000);
  assert.equal(base(ret, '289'), 70000);
  assert.equal(base(ret, '299'), 100000);
  assert.equal(base(ret, '303'), 100000, 'the taxable supply at 8.1 % is unchanged');
});

test('effektiv: the eCH-0217 cross-foot (200 less the deductions equals the per-rate supplies) passes with 221', () => {
  const w = world({ method: 'effektiv' });
  const profile = updateCompanyProfile(w.ctx, { name: 'Atelier Feldmann GmbH', uid: 'CHE-999.999.996' });
  assert.equal(profile.ok, true, JSON.stringify(profile));
  issueInvoice(w, [zline('UST81', 100000), zline('AUSLAND0', 50000)], 'i-x');
  const out = exportVatReturnEch0217(w.ctx, Q3);
  assert.notEqual(out.error, 'turnover_cross_foot_failed', JSON.stringify(out));
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.match(JSON.stringify(out), /suppliesAbroad/);
});

test('effektiv: a credit note reduces 200 and 221 in its period', () => {
  const w = world({ method: 'effektiv' });
  const invoiceId = issueInvoice(w, [zline('UST81', 100000), zline('AUSLAND0', 50000)], 'i-2');
  const cn = w.run('create_credit_note', { fromInvoiceId: invoiceId, mode: 'partial', lines: [{ position: 2, quantityMilli: 400 }], idempotencyKey: 'cn-1' });
  assert.equal(cn.ok, true, JSON.stringify(cn));
  const cnId = cn.creditNote?.id ?? cn.document?.id ?? cn.creditNoteId;
  const issued = w.run('issue_credit_note', { creditNoteId: cnId, idempotencyKey: 'cn-1i' });
  assert.equal(issued.ok, true, JSON.stringify(issued));
  const ret = computeVatReturn(w.ctx, Q3);
  assert.equal(base(ret, '221'), 30000, '500.00 less the credited 200.00');
  assert.equal(base(ret, '200'), 130000);
  assert.equal(base(ret, '299'), 100000, 'the taxable turnover is untouched by a credit on the 221 line');
});

test('Saldo: the 221 turnover is not in the Saldo base, and a credit note nets it there too', () => {
  const w = world({ method: 'saldo' });
  const invoiceId = issueInvoice(w, [zline('UST81', 100000), zline('AUSLAND0', 50000)], 'i-s');
  let ret = computeVatReturn(w.ctx, Q3);
  assert.equal(ret.ok, true, JSON.stringify(ret));
  assert.equal(base(ret, '221'), 50000);
  // Saldo declares the gross: 1000.00 + 81.00 VAT on the taxable line, plus the 500.00 abroad.
  assert.equal(base(ret, '200'), 158100);
  const saldoLine = ret.lines.find((l) => /^32\d$/.test(l.code));
  assert.ok(saldoLine, JSON.stringify(ret.lines));
  assert.equal(saldoLine.baseMinor, 108100, 'the Saldo base is the taxable gross only');
  assert.equal(saldoLine.taxMinor, Math.round((108100 * 620) / 10000));

  const cn = w.run('create_credit_note', { fromInvoiceId: invoiceId, mode: 'partial', lines: [{ position: 2, quantityMilli: 1000 }], idempotencyKey: 'cn-s' });
  const cnId = cn.creditNote?.id ?? cn.document?.id ?? cn.creditNoteId;
  assert.equal(w.run('issue_credit_note', { creditNoteId: cnId, idempotencyKey: 'cn-si' }).ok, true);
  ret = computeVatReturn(w.ctx, Q3);
  assert.equal(base(ret, '221') ?? 0, 0, 'fully credited');
  assert.equal(ret.lines.find((l) => /^32\d$/.test(l.code)).baseMinor, 108100, 'the Saldo base did not move');
});

test('generation 20 seeds AUSLAND0 once into a book with codes, skips a book without, keeps an own row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-s3a-gen20-'));
  try {
    const file = join(dir, 'book.sqlite');
    const clock = fixedClock('2026-07-16T00:00:00.000Z');
    const ids = sequenceIdGen();
    const store = new SqliteStore({ location: file, clock });
    const mk = (name) => createWorkspace({ store, clock, ids }, { name }).workspaceId;
    const withCodes = mk('Atelier Feldmann GmbH');
    seedTaxCodes(makeContext(store, { workspaceId: withCodes, actor: 'user_1', clock, ids }));
    const ownRow = mk('Eigencode AG');
    seedTaxCodes(makeContext(store, { workspaceId: ownRow, actor: 'user_1', clock, ids }));
    const noCodes = mk('Ohne MWST GmbH');
    store.close();

    // Regress to generation 19: the code is absent where an older build left it absent, and one book had
    // already named its own AUSLAND0 (a different label), which must survive.
    const db = new Database(file);
    db.prepare("DELETE FROM tax_code WHERE code = 'AUSLAND0' AND workspace_id = ?").run(withCodes);
    db.prepare("UPDATE tax_code SET label = 'Mein Ausland' WHERE code = 'AUSLAND0' AND workspace_id = ?").run(ownRow);
    db.pragma('user_version = 19');
    db.close();

    const step = DATA_MIGRATIONS.find((m) => m.generation === 20);
    assert.ok(step, 'generation 20 is registered');
    assert.equal(AUSLAND_CODE, 'AUSLAND0');

    const reopened = new SqliteStore({ location: file, clock });
    const codes = (ws) => reopened.db.prepare("SELECT kind, esa_form_line, label FROM tax_code WHERE workspace_id = ? AND code = 'AUSLAND0'").all(ws);
    assert.deepEqual(codes(withCodes), [{ kind: 'zero', esa_form_line: '221', label: 'Leistungen im Ausland (Art. 7 und 8)' }]);
    assert.deepEqual(codes(ownRow), [{ kind: 'zero', esa_form_line: '221', label: 'Mein Ausland' }], 'an own row is kept');
    assert.deepEqual(codes(noCodes), [], 'a book without codes is left to configureVat');
    const total = reopened.db.prepare('SELECT COUNT(*) AS n FROM tax_code').get().n;
    reopened.close();

    // A replay writes nothing.
    const db2 = new Database(file);
    db2.pragma('user_version = 19');
    db2.close();
    const again = new SqliteStore({ location: file, clock });
    assert.equal(again.db.prepare('SELECT COUNT(*) AS n FROM tax_code').get().n, total, 'idempotent on rows');
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
