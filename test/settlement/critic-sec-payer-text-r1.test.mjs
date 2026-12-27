// Critic round 1 (non-author) on the first payer-text fix (security audit 12.2026, S20). Report:
// docs/planning/critics/sec-payer-text-critic-r1.md. The probes stand as the critic wrote them, run against the reader
// develop kept (`src/core/settlement/entryText.ts`, D319).
// SYNTHETIC BY CONSTRUCTION: the invented July file of `support.mjs` (platform Kurswerk, processor Zahlfix); every
// payer name, email and text below is invented here ("Lena Beispiel-Muster", "Łukasz Nowak" and the rest).
//
// ADAPTED: (1) `booked` pins `settlement.entry_text_payer` = `name`, because the import leaves the payer out by default
// now and every probe is about a book that carries it (the legacy rows). (2) The reader withholds the WHOLE text (null and
// `descriptionHidden`) where the first fix wrote a mask into it. (3) F3 asked for a file's bytes to be searched for a
// payer; r2 G3 and G4 showed that search is itself the hole, so a file is decided by its link. (4) F5 passed vacuously
// (r2, Tests); it asserts the refusal and its setting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { importSettlement } from '../../dist/core/settlement/index.js';
import { handleRest } from '../../dist/api/rest.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { settlementWorld, setTemplate, julyFile, must } from './support.mjs';

const SALE = 'kw:sale:1001';

/** The July file booked, with `mut` applied to it first; only the first sale keeps a counterparty unless `keepOthers`. */
function booked(mut, { keepOthers = true } = {}) {
  const t = settlementWorld();
  setTemplate(t);
  // The legacy shape (the payer in the entry text), which the import writes only under `name` now.
  must(settingsSet(t.ctx, { key: 'settlement.entry_text_payer', value: 'name', reason: 'legacy rows (critic probes)', idempotencyKey: 'crit-legacy' }));
  // The refusal of whole copies is the opt-in since the owner's answer (D319).
  must(settingsSet(t.ctx, { key: 'settlement.agent_whole_book_copy', value: 'refuse', reason: 'refuse mode (critic probes)', idempotencyKey: 'crit-copy' }));
  const f = julyFile();
  if (!keepOthers) for (const e of f.events) if (e.id !== SALE) delete e.counterparty;
  mut?.(f);
  const rep = must(importSettlement(t.ctx, { settlement: f, idempotencyKey: 'imp' }));
  const entryId = rep.events.find((e) => e.id === SALE).entryId;
  return { t, W: t.workspaceId, entryId, agent: { ...t.deps, actor: 'agent' }, person: { ...t.deps, actor: 'studio' } };
}
const sale = (f) => f.events.find((e) => e.id === SALE);
const seen = (r) => JSON.stringify(r.body);
const artifactText = (r, enc) => {
  const a = r.body?.artifact ?? r.body;
  return typeof a?.base64 === 'string' ? Buffer.from(a.base64, 'base64').toString(enc) : '';
};
const kontoblatt = (t, format) => ({ workspaceId: t.workspaceId, kind: 'ledger', format, periodStart: '2026-07-01', periodEnd: '2026-07-31', accountId: t.acc('1095') });

// --- What held (guards on the fix as it stands) ----------------------------------------------------------------------

test('held: call_tool reaches the same seam (the nested call withholds the text from the agent)', () => {
  const { W, entryId, agent } = booked();
  const r = handleRest('call_tool', { name: 'get_entry', args: { workspaceId: W, entryId } }, agent);
  assert.equal(r.status, 200, seen(r).slice(0, 200));
  assert.equal(seen(r).includes('Lena Beispiel'), false);
  assert.ok(seen(r).includes('"descriptionHidden":true'), 'and says so');
});

test('held: the agent cannot switch the setting to shown (person only, drafted)', () => {
  const { W, entryId, agent } = booked();
  const r = handleRest('settings_set', { workspaceId: W, key: 'settlement.agent_sees_email', value: 'shown', idempotencyKey: 'crit-show' }, agent);
  assert.equal(r.body.drafted, true, seen(r).slice(0, 200));
  assert.equal(seen(handleRest('get_entry', { workspaceId: W, entryId }, agent)).includes('Lena Beispiel'), false);
});

test('held: the CSV twin of a clipped Kontoblatt names no payer (the CSV never clips the text)', () => {
  const { t, agent } = booked((f) => Object.assign(sale(f), { description: 'Yoga Kurs Juli', counterparty: 'Lena Beispiel-Muster' }), { keepOthers: false });
  const csv = handleRest('export_statement', kontoblatt(t, 'csv'), agent);
  assert.equal(csv.status, 200);
  assert.equal(artifactText(csv, 'utf8').includes('Lena Beispiel'), false);
});

// --- F1: the PDF check compares the whole stored text with the rendered bytes --------------------------------------

for (const [label, description, counterparty, rendered] of [
  ['a text the Kontoblatt clips at 34 characters', 'Yoga Kurs Juli', 'Lena Beispiel-Muster', 'Lena Beispiel'],
  ['a name outside WinAnsi (folded to ?)', 'Kundenzahlung', 'Łukasz Nowak', 'ukasz Nowak'],
  ['a name with parentheses (PDF-escaped)', 'Kundenzahlung', 'Lena (Kurs) Beispiel', 'Lena \\(Kurs\\)'],
]) {
  test(`F1: a Kontoblatt PDF with ${label} is withheld from the agent`, () => {
    const { t, agent, person } = booked((f) => Object.assign(sale(f), { description, counterparty }), { keepOthers: false });
    const p = handleRest('export_statement', kontoblatt(t, 'pdf'), person);
    assert.ok(artifactText(p, 'latin1').includes(rendered), 'precondition: the person PDF carries the payer');
    const a = handleRest('export_statement', kontoblatt(t, 'pdf'), agent);
    assert.equal(artifactText(a, 'latin1').includes(rendered), false, `the agent PDF carries ${rendered}`);
  });
}

// --- F2: search_global matches the unmasked text: a payer oracle -----------------------------------------------------

test('F2: search_global never tells the agent which entry a payer name (or a part of it) belongs to', () => {
  const { W, agent } = booked((f) => {
    sale(f).refs.counterpartyEmail = 'lena.beispiel@example.invalid';
  });
  const ids = (q) => (handleRest('search_global', { workspaceId: W, q }, agent).body.results ?? []).map((x) => `${x.entityKind}:${x.entityId}`);
  // entry_1 (Lena Beispiel) and entry_7 (Ida Muster) carry the same text but for the payer: a word found on one alone
  // is a payer word. The full name was recovered this way in about 1'200 calls (two seconds).
  const lena = ids('ena Beis');
  const ida = ids('Ida Muster');
  assert.equal(lena.some((x) => x.startsWith('journal_entry:')), false, `"ena Beis" finds ${lena}`);
  assert.equal(ida.some((x) => x.startsWith('journal_entry:')), false, `"Ida Muster" finds ${ida}`);
  const mail = ids('lena.beispiel@');
  assert.deepEqual(mail, [], `the payer email finds ${mail}`);
});

// --- F3: a stored file comes back as contentBase64 -------------------------------------------------------------------
// ADAPTED: decided by the LINK alone (r2 G2 to G4): a file nobody linked to a settlement booking is served as stored,
// whatever it holds. What a person types into a file of their own is outside the setting's promise.

test('F3 (adapted): a stored file is decided by its link, never by its bytes: an unlinked text file reads back as stored', () => {
  const { W, agent, person } = booked();
  const content = 'Datum;Text;Betrag\n2026-07-03;Kundenzahlung - Lena Beispiel;216.20\n';
  const up = handleRest('files_upload', { workspaceId: W, filename: 'journal-notiz.csv', mime: 'text/csv', contentBase64: Buffer.from(content).toString('base64'), idempotencyKey: 'crit-up' }, person);
  assert.equal(up.status, 200, seen(up).slice(0, 200));
  const got = handleRest('files_get_content', { workspaceId: W, fileId: up.body.file.id }, agent);
  assert.equal(got.status, 200, seen(got).slice(0, 200));
  assert.equal(Buffer.from(got.body.contentBase64, 'base64').toString('utf8'), content, 'served as stored: no byte is read to decide');
});

// --- F4: a counterparty without a description is masked as a word in every string ------------------------------------

test('F4: a bare counterparty never rewrites ids or account names in the agent answer', () => {
  const one = booked((f) => {
    delete sale(f).description;
    sale(f).counterparty = '1';
  });
  const journal = handleRest('list_journal', { workspaceId: one.W }, one.agent);
  assert.equal(journal.body.entries?.[0]?.workspaceId, one.W, `workspaceId reads ${journal.body.entries?.[0]?.workspaceId}`);
  const fee = booked((f) => {
    const e = f.events.find((x) => x.id === 'zf_bt_0001:fee');
    delete e.description;
    e.counterparty = 'Zahlfix';
  });
  const accounts = seen(handleRest('list_accounts', { workspaceId: fee.W }, fee.agent));
  assert.ok(accounts.includes('Durchlaufkonto Zahlfix'), 'the clearing account keeps its name');
});

// --- F5: a whole-book copy on disk carries the payer in clear ----------------------------------------------------------

function filesWith(dir, needle) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...filesWith(p, needle).map((x) => join(name, x)));
    else if (readFileSync(p).toString('latin1').includes(needle)) out.push(name);
  }
  return out;
}

test('F5: export_workspace run by the agent writes no payer name or email to the bundle it is handed', () => {
  const { W, agent } = booked((f) => {
    sale(f).refs.counterpartyEmail = 'lena.beispiel@example.invalid';
  });
  const backupDir = mkdtempSync(join(tmpdir(), 'till-critic-payer-'));
  const r = handleRest('export_workspace', { workspaceId: W, idempotencyKey: 'crit-exp' }, { ...agent, backupDir });
  // ADAPTED: the copy is REFUSED, and the refusal names the setting that carries it (D172).
  assert.equal(r.body.error, 'setting_locked', seen(r).slice(0, 200));
  assert.equal(r.body.key, 'settlement.agent_whole_book_copy');
  assert.equal(r.body.value, 'refuse');
  assert.deepEqual(readdirSync(backupDir), [], 'nothing was written');
  assert.deepEqual(filesWith(backupDir, 'Lena Beispiel'), []);
  assert.deepEqual(filesWith(backupDir, 'lena.beispiel@'), []);
});
