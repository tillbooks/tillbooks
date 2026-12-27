/**
 * Independent critic, the second slice of the invoice page, round 1: the file of a draft (`document_sheet` with include
 * pdf). Findings are `todo`; the rest held. Report: docs/critics/invoice-promises-r1.md. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace, setCreditorProfile } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const AT = '2026-12-22T09:00:00.000Z';
const QR_IBAN = 'CH4431999123000889012';
const IBAN = 'CH9300762011623852957';

function book({ iban = { qrIban: QR_IBAN }, address = true } = {}) {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids, actor: 'user_1' };
  const workspaceId = createWorkspace(deps, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  seedTaxCodes(ctx);
  store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1, mwst_no = 'CHE-123.456.788 MWST', posting_auto_issue = 1 WHERE id = ?").run(workspaceId);
  setCreditorProfile(ctx, { creditorName: 'Atelier Feldmann GmbH', ...(address ? { address: { street: 'Wiesenweg', buildingNo: '12', zip: '8400', town: 'Winterthur', country: 'CH' } } : {}), ...iban });
  let n = 0;
  const run = (verb, input) => getAction(verb).run(deps, { workspaceId, idempotencyKey: `k${++n}`, ...input });
  const must = (verb, input) => {
    const r = run(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  const contactId = must('create_contact', { partyRole: 'customer', name: 'Probe Halde AG', address: { street: 'Musterstrasse', houseNo: '5', zip: '8000', city: 'Musterstadt', country: 'CH' } }).contact.id;
  const make = (type, lines = 1, more = {}) =>
    must('create_document', { type, contactId, currency: 'CHF', lines: Array.from({ length: lines }, (_, i) => ({ description: `Montage ${i + 1}`, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' })), ...more }).document.id;
  return { store, deps, workspaceId, run, must, contactId, make, sheet: (documentId, include = ['pdf']) => run('document_sheet', { documentId, include }) };
}
const bytes = (r) => Buffer.from(r.pdf.base64, 'base64').toString('latin1');
/** The words of each page of the file, from its own streams (they are not packed). */
const pagesOf = (file) => [...file.matchAll(/stream\n([\s\S]*?)\nendstream/g)].map((m) => m[1]).filter((s) => / Tj/.test(s));
const texts = (stream) => [...stream.matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map((m) => m[1].replace(/\\(.)/g, '$1'));
const digits = (s) => s.replace(/\s/g, '');
/** What makes a paper payable or an issued one: a full account, a reference, a code, a number. */
function harmless(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 300)}`);
  assert.equal(r.pdf.draft, true, what);
  assert.equal(r.number, null, what);
  const file = bytes(r);
  assert.equal(r.pdf.byteLength, file.length);
  const pages = pagesOf(file);
  assert.equal(pages.length, r.pageCount, `${what}: pages`);
  for (const p of pages) assert.ok(texts(p).some((t) => t === 'Entwurf' || t === 'Draft' || t === 'Projet' || t === 'Brouillon' || t === 'Bozza'), `${what}: a page without the mark`);
  const all = digits(texts(file).join('\n'));
  for (const never of [QR_IBAN, IBAN, 'SPC']) assert.equal(all.includes(never) || digits(file).includes(never), false, `${what}: ${never}`);
  assert.doesNotMatch(all, /\d{26,27}|RF\d\d/, `${what}: reference`);
  assert.doesNotMatch(file, /\/Subtype \/Image/, what);
  return { file, pages };
}

test('held: a draft of every kind and state carries the mark on every page, and nothing payable', () => {
  const b = book();
  b.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
  const out = process.env.CRITIC_PDF_DIR;
  const keep = (name, file) => out !== undefined && writeFileSync(`${out}/${name}.pdf`, Buffer.from(file, 'latin1'));
  const cases = {
    invoice: b.make('invoice'),
    long: b.make('invoice', 70),
    quote: b.make('quote', 2),
    order: b.make('order'),
    eur: b.make('invoice', 1, { currency: 'EUR', fxRate: '0.95' }),
    usd: b.make('invoice', 1, { currency: 'USD', fxRate: '0.9' }),
    reference: b.make('invoice', 1, { reference: 'Ihr Zeichen 4711' }),
  };
  cases.open = b.must('create_document', { type: 'invoice', contactId: b.contactId, currency: 'CHF', lines: [{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }, { description: 'Offen', quantityMilli: 1000, priceOpen: true, taxCode: 'UST81' }] }).document.id;
  assert.ok(b.sheet(cases.open).warnings.some((w) => w.code === 'price_open'));
  const billed = b.make('invoice');
  b.must('issue_invoice', { invoiceId: billed });
  const credit = b.must('create_credit_note', { fromInvoiceId: billed });
  cases.credit = (credit.document ?? credit.creditNote).id;
  for (const [name, id] of Object.entries(cases)) keep(name, harmless(b.sheet(id), name).file);
});

for (const [name, iban] of Object.entries({ 'a plain IBAN (SCOR reference)': { iban: IBAN }, 'no account at all': {} }))
  test(`held: ${name}`, () => {
    const b = book({ iban });
    harmless(b.sheet(b.make('invoice')), name);
  });

test('held: issued or sent papers: an invoice and a Gutschrift have no second file, before and after payment and reversal', () => {
  const b = book();
  const id = b.make('invoice');
  b.must('issue_invoice', { invoiceId: id });
  const refused = (r, what) => {
    assert.equal(r.ok, true, what);
    assert.equal(r.pdf.ok, false, what);
    assert.equal(r.pdf.error, 'not_available', what);
    assert.equal(r.pdf.with, 'get_document', what);
    assert.equal(JSON.stringify(r).includes('base64'), false, what);
  };
  refused(b.sheet(id), 'issued');
  const c = b.must('create_credit_note', { fromInvoiceId: id });
  const credit = (c.document ?? c.creditNote).id;
  b.must('issue_credit_note', { creditNoteId: credit });
  refused(b.sheet(credit), 'credit note');
  refused(b.sheet(id), 'credited');
  // One issued before the sheet existed.
  b.store.db.exec('PRAGMA foreign_keys = OFF');
  const old = b.make('invoice');
  b.must('issue_invoice', { invoiceId: old });
  const row = b.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name LIKE '%snapshot%'").all();
  for (const { name } of row) b.store.db.exec(`DROP TRIGGER "${name}"`);
  const table = b.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'document%snapshot%'").get()?.name;
  b.store.db.prepare(`DELETE FROM "${table}" WHERE document_id = ?`).run(old);
  const r = b.sheet(old);
  assert.equal(r.source, 'stored_drawing');
  refused(r, 'legacy');
});

test('held: MCP and REST answer the same; another word, another company, a missing document are refused', () => {
  const b = book();
  const id = b.make('invoice');
  const rest = (input) => handleRest('document_sheet', { workspaceId: b.workspaceId, ...input }, b.deps);
  assert.deepEqual(rest({ documentId: id, include: ['pdf'] }).body, JSON.parse(JSON.stringify(b.sheet(id))));
  const mcp = callTool(b.deps, 'document_sheet', { workspaceId: b.workspaceId, documentId: id, include: ['pdf'] });
  assert.deepEqual(JSON.parse(mcp.content[0].text), rest({ documentId: id, include: ['pdf'] }).body);
  assert.deepEqual(rest({ documentId: id, include: [] }).body, rest({ documentId: id }).body);
  for (const include of ['pdf', ['qr'], ['pdf', 'qr'], { pdf: true }, [null], 1]) {
    const r = rest({ documentId: id, include });
    assert.equal(r.body.ok, false, JSON.stringify(include));
    assert.equal(r.status >= 400 && r.status < 500, true, `${r.status}`);
  }
  const other = createWorkspace(b.deps, { name: 'Fremd GmbH' }).workspaceId;
  assert.equal(handleRest('document_sheet', { workspaceId: other, documentId: id, include: ['pdf'] }, b.deps).body.ok, false);
});

test('held: the right to read is enough for the file, and without it there is none', () => {
  const asked = (capabilities, tag) => {
    const deps = freshDeps();
    deps.actor = 'studio';
    const { workspaceId } = mintWorkspace(deps, 'Muster Handel GmbH', `cp-${tag}`);
    const own = (verb, input) => {
      const r = getAction(verb).run(deps, { workspaceId, ...input });
      assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
      return r;
    };
    const contactId = own('create_contact', { partyRole: 'customer', name: 'Probe Halde AG', idempotencyKey: 'c' }).contact.id;
    const documentId = own('create_document', { type: 'invoice', contactId, currency: 'CHF', lines: [{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 5000 }], idempotencyKey: 'd' }).document.id;
    const role = own('define_role', { name: `Rolle ${tag}`, capabilities, idempotencyKey: 'r' });
    own('invite_member', { email: `${tag}@muster.example`, role: role.roleId, idempotencyKey: 'm' });
    own('set_role', { memberId: own('list_members', {}).members.find((m) => m.actorId === 'agent').memberId, role: role.roleId });
    return getAction('document_sheet').run({ ...deps, actor: 'agent' }, { workspaceId, documentId, include: ['pdf'] });
  };
  harmless(asked(['read_sales'], 'lesen'), 'reader');
  const no = asked(['read_master_data'], 'stamm');
  assert.deepEqual([no.error, 'pdf' in no], ['permission_denied', false]);
});
