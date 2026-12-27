// Critic round 2 (non-author) on the first payer-text fix (security audit 12.2026, S20). Report:
// docs/planning/critics/sec-payer-text-critic-r2.md. The probes stand as the critic wrote them, run against the reader
// develop kept (`src/core/settlement/entryText.ts`, D319) and what D319 adds to it.
// SYNTHETIC BY CONSTRUCTION: the invented July file of `support.mjs` (platform Kurswerk, processor Zahlfix); every
// payer name, address and text below is invented here ("Lena Beispiel", "Eva Steuer", "Musterweg 1").
//
// ADAPTED: `booked` pins `settlement.entry_text_payer` = `name` (the legacy rows these probes are about) and
// `settlement.agent_sees_belege` = `withheld` (the owner's default shows the Belege); the copy and the Beleg refusal name
// their own settings; the reader withholds the WHOLE text, so an answer carries null and a flag, never a mask.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync, inflateSync } from 'node:zlib';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { importSettlement } from '../../dist/core/settlement/index.js';
import { handleRest } from '../../dist/api/rest.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { settlementWorld, setTemplate, julyFile, must } from './support.mjs';

const SALE = 'kw:sale:1001';
const SETTING = 'settlement.agent_sees_email';
const COPY_SETTING = 'settlement.agent_whole_book_copy';
const BELEGE_SETTING = 'settlement.agent_sees_belege';

/** The July file booked, with `mut` applied to it first; only the first sale keeps a counterparty unless `keepOthers`. */
function booked(mut, { keepOthers = true, attachments } = {}) {
  const t = settlementWorld();
  setTemplate(t);
  // The legacy shape (the payer in the entry text), which the import writes only under `name` now.
  must(settingsSet(t.ctx, { key: 'settlement.entry_text_payer', value: 'name', reason: 'legacy rows (critic probes)', idempotencyKey: 'crit-legacy' }));
  // The refusal of whole copies is the opt-in since the owner's answer (D319).
  must(settingsSet(t.ctx, { key: 'settlement.agent_whole_book_copy', value: 'refuse', reason: 'refuse mode (critic probes)', idempotencyKey: 'crit-copy' }));
  // The owner's default shows the Belege (D319); G2 probes the withheld mode.
  must(settingsSet(t.ctx, { key: 'settlement.agent_sees_belege', value: 'withheld', reason: 'withheld mode (critic probes)', idempotencyKey: 'crit-belege' }));
  const f = julyFile();
  if (!keepOthers) for (const e of f.events) if (e.id !== SALE) delete e.counterparty;
  mut?.(f);
  const rep = must(importSettlement(t.ctx, { settlement: f, idempotencyKey: 'imp', ...(attachments ? { attachments } : {}) }));
  const entryId = rep.events.find((e) => e.id === SALE).entryId;
  return { t, W: t.workspaceId, entryId, agent: { ...t.deps, actor: 'agent' }, person: { ...t.deps, actor: 'studio' } };
}
const sale = (f) => f.events.find((e) => e.id === SALE);
const seen = (r) => JSON.stringify(r.body);
const csvOf = (r) => {
  const a = r.body?.artifact ?? r.body;
  return typeof a?.base64 === 'string' ? Buffer.from(a.base64, 'base64').toString('utf8') : '';
};
const showPayers = (t) => must(settingsSet(t.ctx, { key: SETTING, value: 'shown', reason: 'critic r2 control', idempotencyKey: 'crit-shown' }));

/** A one-page PDF whose content stream shows `text`, plain or FlateDecode-compressed (as most real PDFs are). */
function pdfWith(text, compress) {
  const content = Buffer.from(`BT /F1 12 Tf 72 720 Td (${text}) Tj ET`, 'latin1');
  const body = compress ? deflateSync(content) : content;
  const head =
    '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n' +
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >> endobj\n' +
    `4 0 obj << /Length ${body.length}${compress ? ' /Filter /FlateDecode' : ''} >> stream\n`;
  return Buffer.concat([Buffer.from(head, 'latin1'), body, Buffer.from('\nendstream endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n', 'latin1')]);
}
/** The text a reader gets out of `pdfWith` bytes (inflated when compressed). */
function pdfText(bytes) {
  const s = bytes.toString('latin1');
  const chunk = bytes.subarray(s.indexOf('stream\n') + 7, s.indexOf('\nendstream'));
  return (s.includes('/FlateDecode') ? inflateSync(chunk) : chunk).toString('latin1');
}

// --- What held (guards on the fix as it stands) ----------------------------------------------------------------------

test('held: export_workspace and create_backup are refused setting_locked for the agent, naming the setting; a person makes both', () => {
  const { W, agent, person } = booked();
  for (const verb of ['export_workspace', 'create_backup']) {
    const r = handleRest(verb, { workspaceId: W, idempotencyKey: `crit-${verb}` }, agent);
    assert.equal(r.body.error, 'setting_locked', `${verb}: ${seen(r).slice(0, 200)}`);
    assert.equal(r.body.key, COPY_SETTING);
  }
  // The person's copy is not refused (written to a scratch directory, never a real folder).
  const backupDir = mkdtempSync(join(tmpdir(), 'till-critic-r2-'));
  const p = handleRest('export_workspace', { workspaceId: W, idempotencyKey: 'crit-person-exp' }, { ...person, backupDir });
  assert.notEqual(p.body.error, 'setting_locked', seen(p).slice(0, 200));
});

test('held: a payer a later import adds is withheld too (no stale cache)', () => {
  const { t, W, agent } = booked(undefined, { keepOthers: false });
  assert.ok(seen(handleRest('list_journal', { workspaceId: W }, agent)).includes('"descriptionHidden":true'), 'precondition: the reader ran once');
  const f = julyFile();
  f.events = [Object.assign(sale(f), { id: 'kw:sale:3001', counterparty: 'Nora Erfunden', document: { type: 'client_invoice', number: 'KW-R-0301' } })];
  must(importSettlement(t.ctx, { settlement: f, idempotencyKey: 'imp-2' }));
  const after = seen(handleRest('list_journal', { workspaceId: W }, agent));
  assert.equal(after.includes('Nora Erfunden'), false, 'the second payer reaches the agent');
});

test('held: a person reads the bare payer in the journal CSV, and so does the agent under shown', () => {
  const { t, W, agent, person } = booked((f) => delete sale(f).description);
  assert.ok(csvOf(handleRest('export_journal', { workspaceId: W, period: '2026-07' }, person)).includes('Lena Beispiel'));
  showPayers(t);
  assert.ok(csvOf(handleRest('export_journal', { workspaceId: W, period: '2026-07' }, agent)).includes('Lena Beispiel'));
});

test('held: the Kontoblatt is rendered from texts already withheld', () => {
  const { t, agent } = booked((f) => Object.assign(sale(f), { description: 'Yoga Kurs Juli', counterparty: 'Lena Beispiel-Muster' }), { keepOthers: false });
  const r = handleRest('export_statement', { workspaceId: t.workspaceId, kind: 'ledger', format: 'csv', periodStart: '2026-07-01', periodEnd: '2026-07-31', accountId: t.acc('1095') }, agent);
  assert.ok(csvOf(r).split('\n').some((l) => l.includes('2026-07-03')), `the line is there: ${csvOf(r).slice(0, 400)}`);
  assert.equal(csvOf(r).includes('Lena Beispiel'), false);
});

// --- G1: a payer text that is the payer alone is masked only where a WHOLE string is it --------------------------------

test('G1: the journal CSV export never hands the agent a payer the import wrote as the whole booking text', () => {
  // No description: the import writes the counterparty alone (`importSettlement.ts`), the realistic case of a table
  // import with a customer column and no text column. The F4 fix matches such a key only where a whole string equals
  // it, so the CSV (one string) carries it in clear.
  const { W, agent } = booked((f) => delete sale(f).description);
  const csv = csvOf(handleRest('export_journal', { workspaceId: W, period: '2026-07' }, agent));
  assert.ok(csv.length > 0, 'precondition: the CSV is delivered');
  assert.equal(csv.includes('Lena Beispiel'), false, csv.split('\n').find((l) => l.includes('Lena')));
});

// --- G2: a compressed Beleg the import attached carries the payer past the byte check ---------------------------------

test('G2: the invoice Beleg the import attached to the payer entry does not reach the agent with the payer in it', () => {
  const bytes = pdfWith('Rechnung KW-R-0001 an Lena Beispiel, Musterweg 1, 8000 Zürich', true);
  const { t, W, agent, person } = booked(undefined, { attachments: [{ fileName: 'KW-R-0001.pdf', contentBase64: bytes.toString('base64'), documentNumber: 'KW-R-0001' }] });
  const fileId = t.store.db.prepare("SELECT id FROM stored_file WHERE workspace_id = ? AND entity_kind = 'journal_entry'").get(W).id;
  const p = handleRest('files_get_content', { workspaceId: W, fileId }, person);
  assert.ok(pdfText(Buffer.from(p.body.contentBase64, 'base64')).includes('Lena Beispiel'), 'precondition: the Beleg names the payer');
  const a = handleRest('files_get_content', { workspaceId: W, fileId }, agent);
  const leaked = typeof a.body.contentBase64 === 'string' && pdfText(Buffer.from(a.body.contentBase64, 'base64')).includes('Lena Beispiel');
  assert.equal(leaked, false, 'the agent inflates the Beleg and reads the payer');
  // ADAPTED: withheld by the link, naming its setting; no byte is served.
  assert.equal(a.body.error, 'setting_locked', seen(a).slice(0, 200));
  assert.equal(a.body.key, BELEGE_SETTING);
  assert.equal(a.body.contentBase64, undefined);
});

test('G2 control: the same Beleg uncompressed is withheld too (by its link, whatever its encoding)', () => {
  const bytes = pdfWith('Rechnung KW-R-0001 an Lena Beispiel, Musterweg 1, 8000 Zürich', false);
  const { t, W, agent } = booked(undefined, { attachments: [{ fileName: 'KW-R-0001.pdf', contentBase64: bytes.toString('base64'), documentNumber: 'KW-R-0001' }] });
  const fileId = t.store.db.prepare("SELECT id FROM stored_file WHERE workspace_id = ? AND entity_kind = 'journal_entry'").get(W).id;
  const a = handleRest('files_get_content', { workspaceId: W, fileId }, agent);
  assert.equal(a.body.error, 'setting_locked');
  assert.equal(a.body.key, BELEGE_SETTING);
  assert.equal(a.body.contentBase64, undefined, 'no byte is served');
});

// --- G3: the binary byte check is a payer-word oracle for the agent's own files ----------------------------------------

test('G3: whether the agent gets its own uploaded file back never depends on a payer word being in it', () => {
  const { W, agent } = booked();
  let n = 0;
  const withheld = (word) => {
    const up = handleRest('files_upload', { workspaceId: W, filename: `probe-${n}.pdf`, mime: 'application/pdf', contentBase64: Buffer.from(`%PDF-1.4\n% ${word}\n%%EOF\n`, 'latin1').toString('base64'), idempotencyKey: `crit-probe-${n++}` }, agent);
    assert.equal(up.status, 200, seen(up).slice(0, 200));
    return handleRest('files_get_content', { workspaceId: W, fileId: up.body.file.id }, agent).body.contentBase64 === undefined;
  };
  // "Lena" and "Ida" are payers in this book, "Sara" and "Nora" are not: four calls tell them apart. A name list
  // bisected the same way recovers every payer word in about log2(list) calls per word.
  const answers = { Lena: withheld('Lena'), Ida: withheld('Ida'), Sara: withheld('Sara'), Nora: withheld('Nora') };
  assert.equal(new Set(Object.values(answers)).size, 1, JSON.stringify(answers));
});

// --- G4: the byte check withholds files that carry no payer at all ---------------------------------------------------

test('G4: a Bilanz PDF is not withheld because a payer word is an account word', () => {
  // A buyer named "Eva Steuer" (invented) shares "steuer" with "Mehrwertsteuer": every Bilanz and Erfolgsrechnung PDF
  // was withheld from the agent although it carries no payer. The buyer types the name at checkout.
  const { t, agent } = booked((f) => Object.assign(sale(f), { counterparty: 'Eva Steuer' }), { keepOthers: false });
  for (const [kind, extra] of [['balance', { asOf: '2026-07-31' }], ['income', { periodStart: '2026-07-01', periodEnd: '2026-07-31' }]]) {
    const r = handleRest('export_statement', { workspaceId: t.workspaceId, kind, format: 'pdf', ...extra }, agent);
    assert.equal(r.status, 200, seen(r).slice(0, 200));
    assert.equal(typeof (r.body.artifact ?? r.body).base64, 'string', `${kind} PDF withheld`);
  }
});

// --- G5: the copy refusal ignores the copy's scope -------------------------------------------------------------------

test('G5: an export scoped to tables that hold no payer is not refused for the agent', () => {
  const { W, agent } = booked();
  const backupDir = mkdtempSync(join(tmpdir(), 'till-critic-r2-'));
  const r = handleRest('export_workspace', { workspaceId: W, scope: ['account'], idempotencyKey: 'crit-scoped' }, { ...agent, backupDir });
  assert.notEqual(r.body.error, 'setting_locked', seen(r).slice(0, 200));
});

// --- G6: the whole-string rule still runs over every string of every answer --------------------------------------------

test('G6: a contact whose name equals a bare payer is not masked in the agent contact list (no payer marker, no broken name)', () => {
  const { W, agent, person } = booked((f) => delete sale(f).description);
  for (const name of ['Lena Beispiel', 'Sara Beispiel']) {
    const c = handleRest('create_contact', { workspaceId: W, partyRole: 'customer', name, email: `${name.split(' ')[0].toLowerCase()}@example.invalid`, idempotencyKey: `crit-c-${name}` }, person);
    assert.equal(c.status, 200, seen(c).slice(0, 200));
  }
  const contacts = handleRest('list_contacts', { workspaceId: W }, agent).body.contacts ?? [];
  // The first fix rewrote the paying contact's name and not the other's, which told the agent which one had bought.
  assert.deepEqual(contacts.map((c) => c.name).filter((n) => n?.endsWith('Beispiel')).sort(), ['Lena Beispiel', 'Sara Beispiel']);
});
