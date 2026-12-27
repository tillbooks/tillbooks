/** A05 US-A05.6 (`vat-text`): the own sentence for a code without tax, per language, on the paper and nowhere else. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { createHash } from 'node:crypto';
import { pinFor } from '../../dist/core/agent/vorschlagPin.js';
import { makeContext } from '../../dist/core/context.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

let n = 0;
function book() {
  const deps = freshDeps();
  deps.actor = 'studio';
  const world = mintWorkspace(deps, 'Muster Export AG', `pt-${(n += 1)}`);
  const run = (name, input, workspaceId = world.workspaceId) => getAction(name).run(deps, { workspaceId, idempotencyKey: `pt-key-${(n += 1)}`, ...input });
  const must = (name, input, workspaceId) => {
    const r = run(name, input, workspaceId);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  must('vat_seed_defaults', {});
  must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, vatNumber: 'CHE-123.456.788 MWST' });
  const contact = (lang) =>
    must('create_contact', { kind: 'company', name: `Kundin ${lang}`, partyRole: 'customer', lang, address: { street: 'Musterweg', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' } }).contact.id;
  const draft = (contactId, taxCode = 'AUSLAND0') => must('create_document', { type: 'invoice', contactId, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 10000, taxCode }] }).document.id;
  const paper = (documentId) =>
    must('document_sheet', { documentId })
      .pages.flatMap((p) => p.ops)
      .filter((o) => o.op === 'text' && o.ref?.kind === 'totals')
      .map((o) => o.text)
      .join(' ');
  const code = (name) => must('vat_codes', {}).taxCodes.find((c) => c.code === name);
  const say = (paperText, name = 'AUSLAND0') => {
    const c = code(name);
    return run('vat_code_upsert', { code: c.code, kind: c.kind, rateBp: c.rateBp, formLine: c.formLine, label: c.label, paperText });
  };
  return { deps, workspaceId: world.workspaceId, run, must, contact, draft, paper, code, say };
}

test('US-A05.6: without a sentence nothing changes, and vat_codes says what the paper prints', () => {
  const b = book();
  const c = b.code('AUSLAND0');
  assert.equal('paperText' in c, false);
  assert.equal(c.paperWords.de, 'Leistung im Ausland (Art. 7 und 8 MWSTG)');
  assert.match(b.paper(b.draft(b.contact('de-CH'))), /Leistung im Ausland \(Art\. 7 und 8 MWSTG\)/);
  assert.equal('paperWords' in b.code('UST81'), false, 'a code that charges tax states no reason');
});

test('US-A05.6: the sentence stands in its language, another language keeps the words of TILL', () => {
  const b = book();
  assert.equal(b.say({ de: '  Ort der Leistung im\nAusland. ' }).ok, true);
  assert.deepEqual(b.code('AUSLAND0').paperText, { de: 'Ort der Leistung im Ausland.' });
  const de = b.paper(b.draft(b.contact('de-CH')));
  assert.match(de, /Ort der Leistung im Ausland\./);
  assert.doesNotMatch(de, /Art\. 7 und 8/);
  const fr = b.paper(b.draft(b.contact('fr-CH')));
  assert.match(fr, /Prestation à l'étranger/);
  // A language named later joins, the first stays; an empty sentence gives that language back.
  assert.equal(b.say({ fr: 'Lieu de la prestation à l’étranger' }).ok, true);
  assert.deepEqual(Object.keys(b.code('AUSLAND0').paperText).sort(), ['de', 'fr']);
  assert.equal(b.say({ de: '' }).ok, true);
  assert.deepEqual(Object.keys(b.code('AUSLAND0').paperText), ['fr']);
  assert.equal(b.say(null).ok, true);
  assert.equal('paperText' in b.code('AUSLAND0'), false);
});

test('US-A05.6: an issued invoice keeps its words, its Gutschrift says what holds on its own issue in the invoice\'s language', () => {
  const b = book();
  const contactId = b.contact('de-CH');
  const before = b.draft(contactId);
  b.must('issue_invoice', { invoiceId: before });
  assert.equal(b.say({ de: 'Eigener Satz A', en: 'Own sentence A' }).ok, true, 'a code in use still takes a sentence');
  assert.match(b.paper(before), /Leistung im Ausland \(Art/, 'issued before: unchanged');
  const during = b.draft(contactId);
  b.must('issue_invoice', { invoiceId: during });
  assert.match(b.paper(during), /Eigener Satz A/);
  assert.equal(b.say({ de: 'Eigener Satz B' }).ok, true);
  assert.match(b.paper(during), /Eigener Satz A/, 'frozen with the issue');
  b.must('update_contact', { contactId, patch: { lang: 'en' } });
  const credit = b.must('create_credit_note', { fromInvoiceId: during, reason: 'Retour' });
  const creditId = (credit.document ?? credit.creditNote).id;
  assert.match(b.paper(creditId), /Eigener Satz B/, 'the draft');
  b.must('issue_credit_note', { creditNoteId: creditId });
  assert.match(b.paper(creditId), /Eigener Satz B/, 'the issued one, in the language of its invoice');
});

test('US-A05.6: no figure moves, and one sentence per code: two codes without tax stay two rows', () => {
  const b = book();
  const contactId = b.contact('de-CH');
  const issue = () => {
    const id = b.must('create_document', {
      type: 'invoice',
      contactId,
      lines: [
        { description: 'A', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'AUSLAND0' },
        { description: 'B', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'EXPORT0' },
        { description: 'C', quantityMilli: 1000, unitPriceMinor: 20000, taxCode: 'UST81' },
      ],
    }).document.id;
    const d = b.must('issue_invoice', { invoiceId: id }).document;
    return { id, figures: [d.subtotalMinor, d.taxMinor, d.totalMinor] };
  };
  const plain = issue();
  assert.equal(b.say({ de: 'Satz Ausland' }).ok, true);
  assert.equal(b.say({ de: 'Satz Export' }, 'EXPORT0').ok, true);
  const own = issue();
  assert.deepEqual(own.figures, plain.figures);
  assert.match(b.paper(own.id), /Satz Export auf 50\.00/);
  assert.match(b.paper(own.id), /Satz Ausland auf 100\.00/);
});

test('US-A05.6: what is refused, and that saving the code without the sentence keeps it', () => {
  const b = book();
  assert.equal(b.say({ de: 'x'.repeat(161) }).reason, 'too_long');
  assert.equal(b.say({ es: 'no' }).ok, false);
  assert.equal(b.say({ de: 5 }).ok, false);
  assert.equal(b.say({ de: 'Satz' }, 'UST81').reason, 'code_charges_tax');
  assert.equal('paperText' in b.code('UST81'), false, 'nothing written');
  assert.equal(b.say({ de: 'Satz' }).ok, true);
  assert.equal(b.say(undefined).ok, true);
  assert.deepEqual(b.code('AUSLAND0').paperText, { de: 'Satz' });
});

test('US-A05.6: the sentence of one company never stands on the paper of another', () => {
  const b = book();
  const other = mintWorkspace(b.deps, 'Zweite Muster AG', `pt-${(n += 1)}`).workspaceId;
  b.must('vat_seed_defaults', {}, other);
  b.must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, vatNumber: 'CHE-123.456.788 MWST' }, other);
  assert.equal(b.say({ de: 'Nur hier' }).ok, true);
  const theirs = b.must('vat_codes', {}, other).taxCodes.find((c) => c.code === 'AUSLAND0');
  assert.equal('paperText' in theirs, false);
  const contactId = b.must('create_contact', { kind: 'company', name: 'Kundin drüben', partyRole: 'customer', lang: 'de-CH' }, other).contact.id;
  const documentId = b.must('create_document', { type: 'invoice', contactId, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'AUSLAND0' }] }, other).document.id;
  const paper = JSON.stringify(b.must('document_sheet', { documentId }, other).pages);
  assert.match(paper, /Leistung im Ausland \(Art/);
  assert.doesNotMatch(paper, /Nur hier/);
});

test('US-A05.6: a sentence nobody can see is none, and it stands before the name of an own code', () => {
  const b = book();
  for (const invisible of ['\u200b', '\u0007', ' \u200e\u202e ', '\u00ad', '\u2800', '\u3164', '\u115f', '\u034f', '\ufe0f']) {
    assert.equal(b.say({ de: invisible }).ok, true);
    assert.equal('paperText' in b.code('AUSLAND0'), false, JSON.stringify(invisible));
  }
  assert.equal(b.say({ de: 'Leistung\u202e im\u200b Ausland\u0007' }).ok, true);
  assert.deepEqual(b.code('AUSLAND0').paperText, { de: 'Leistung im Ausland' });
  const own = { code: 'EIGEN0', kind: 'exempt', rateBp: 0, formLine: '230', label: 'Kurse eigener Name' };
  b.must('vat_code_upsert', own);
  const contactId = b.contact('de-CH');
  assert.match(b.paper(b.draft(contactId, 'EIGEN0')), /Kurse eigener Name/);
  b.must('vat_code_upsert', { ...own, paperText: { de: 'Ausbildung, von der Steuer ausgenommen' } });
  const paper = b.paper(b.draft(contactId, 'EIGEN0'));
  assert.match(paper, /Ausbildung, von der Steuer ausgenommen/);
  assert.doesNotMatch(paper, /Kurse eigener Name/);
});

test('US-A05.6: a code that starts to charge tax drops its sentence', () => {
  const b = book();
  const own = { code: 'EIGEN0', kind: 'zero', rateBp: 0, formLine: '221', label: 'Eigener Code' };
  b.must('vat_code_upsert', { ...own, paperText: { de: 'Satz', fr: 'Phrase' } });
  b.must('vat_code_upsert', { ...own, kind: 'output', rateBp: 810, formLine: '303', ifExists: 'replace' });
  assert.equal('paperText' in b.code('EIGEN0'), false);
  b.must('vat_code_upsert', { ...own, ifExists: 'replace' });
  assert.equal('paperText' in b.code('EIGEN0'), false, 'and it does not come back by itself');
});

test('US-A05.6: an approval that waits is asked again when the sentence on the invoice changed, and only then', () => {
  const b = book();
  const documentId = b.draft(b.contact('de-CH'));
  const pin = () => pinFor(makeContext(b.deps.store, { workspaceId: b.workspaceId, actor: 'studio', clock: b.deps.clock, ids: b.deps.ids }), 'issue_invoice', { workspaceId: b.workspaceId, invoiceId: documentId }).digest;
  const before = pin();
  assert.equal(b.say({ de: 'Satz Export' }, 'EXPORT0').ok, true);
  assert.equal(pin(), before, 'a code this invoice does not use');
  assert.equal(b.say({ de: 'Satz A' }).ok, true);
  assert.notEqual(pin(), before);
  assert.equal(b.say(null).ok, true);
  // What is hashed names no sentence where there is none: an approval frozen before the column existed stays valid.
  const { update } = createHash('sha256').constructor.prototype;
  const hashed = [];
  createHash('sha256').constructor.prototype.update = function capture(data, ...rest) {
    hashed.push(String(data));
    return update.call(this, data, ...rest);
  };
  try {
    assert.equal(pin(), before, 'a code without a sentence reads as it did before there were any');
  } finally {
    createHash('sha256').constructor.prototype.update = update;
  }
  assert.match(hashed.join(), /tax_code/);
  assert.doesNotMatch(hashed.join(), /paper_text/);
});
