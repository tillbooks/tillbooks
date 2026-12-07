// The camt reader decodes XML entities in every text it stores (a name written `Müller &amp; Co AG` is the
// bank saying "Müller & Co AG"), and keeps the file's own spelling in every IDENTITY read, so a statement
// imported before the decoding still re-imports as a byte-identical duplicate (D81, A20-C2).
//
// SYNTHETIC DATA ONLY: fixtures/camt053-xml-entities.xml and fixtures/camt053-xml-entities-batch.xml
// (invented parties and references) and the support module's camt() builder.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { parseCamt, importCamt, listBankInbox } from '../../dist/core/banking/index.js';
import { hashCamtStatement } from '../../dist/core/banking/camt.js';
import { decodeXmlEntities } from '../../dist/core/tabular/decode.js';
import { foldText, normalisedName, lineCounterpartyOf } from '../../dist/core/banking/bankProposals.js';
import { cardMerchantOf, cardKeyOf } from '../../dist/core/banking/derivedCounterparty.js';
import { setBankStandard } from '../../dist/core/banking/bankStandards.js';
import { world, camt, must } from './bank-inbox-support.mjs';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const XML = readFileSync(join(FIXTURES, 'camt053-xml-entities.xml'), 'utf8');
const BATCH_XML = readFileSync(join(FIXTURES, 'camt053-xml-entities-batch.xml'), 'utf8');

/**
 * What the parser computed for this fixture BEFORE camt texts were decoded (the pre-change build, run once
 * against this file when the test was written). An import made then stored exactly these keys and this
 * content hash, so matching them is what keeps its re-import `duplicate: true`.
 */
const LEGACY_KEYS = ['asr:XE-ASR-001', 'ck:2026-11-12|8000|CHF|CRDT|none||Alpenrose &#x26; Brunnen GmbH', 'asr:XE-ASR&amp;003', 'nr:XE&amp;004'];
const LEGACY_HASH =
  'h1:camt053|2026-11-01|2026-11-30|100000|202050|CHF|asr:XE-ASR&amp;003:40450:CHF:DBIT:2026-11-20:2026-11-20:0:none:::RUN&amp;7|asr:XE-ASR-001:125000:CHF:CRDT:2026-11-10:2026-11-10:0:none::Müller &amp; Co AG:|ck:2026-11-12|8000|CHF|CRDT|none||Alpenrose &#x26; Brunnen GmbH:8000:CHF:CRDT:2026-11-12:2026-11-12:0:none::Alpenrose &#x26; Brunnen GmbH:|nr:XE&amp;004:9500:CHF:CRDT:2026-11-25:2026-11-25:0:none::Brunnenhof Treuhand:';

/** The same, for the batch fixture (entities in Stmt/Id, ElctrncSeqNb, repeated TxDtls AcctSvcrRef, QRR and SCOR refs). */
const BATCH_LEGACY = {
  statementId: 'XE&amp;B-2026-11',
  seqNb: '1&#50;',
  keys: ['asr:B&amp;R', 'asr:B&amp;R#1', 'asr:B&amp;S', 'ck:2026-11-18|6000|CHF|CRDT|scor|&#32;|Riedmatt Hof'],
  hash:
    'h1:camt053|2026-11-01|2026-11-30|50000|116000|CHF|asr:B&amp;R#1:20000:CHF:CRDT:2026-11-15:2026-11-15:0:scor:RF18&amp;5390:Seematt &lt;Ost&gt;:|asr:B&amp;R:10000:CHF:CRDT:2026-11-15:2026-11-15:0:qrr:21000000000313947143000&amp;901:Lindenhof &amp; Partner:|asr:B&amp;S:30000:CHF:CRDT:2026-11-15:2026-11-15:0:none::Talgut Werkstatt:|ck:2026-11-18|6000|CHF|CRDT|scor|&#32;|Riedmatt Hof:6000:CHF:CRDT:2026-11-18:2026-11-18:0:scor:&#32;:Riedmatt Hof:',
};

test('decodeXmlEntities: the five named entities and numeric references, in one pass', () => {
  assert.equal(decodeXmlEntities('A &amp; B &lt;x&gt; &quot;q&quot; &apos;s&apos;'), 'A & B <x> "q" \'s\'');
  assert.equal(decodeXmlEntities('&#38;&#x26;&#246;&#xF6;'), '&&öö');
  assert.equal(decodeXmlEntities('&amp;lt;'), '&lt;', 'one pass: an escaped entity is not decoded twice');
  assert.equal(decodeXmlEntities('&nbsp; &bogus;'), '&nbsp; &bogus;', 'an entity XML does not define stays as written');
  // The out-of-Unicode reference is assembled at run time: the private-data scanner's own entity decoder
  // (scripts/lib/xlsx.mjs) throws on it as a literal in a pushed file.
  const outOfUnicode = '&#x' + '110000;';
  assert.equal(decodeXmlEntities(`a&#0;b&#x1F;c&#xD800;d&#xFFFE;e${outOfUnicode}f`), 'abcdef', 'a character XML forbids reads as nothing');
  assert.equal(decodeXmlEntities('&#9;&#xA;&#13;&#x1F600;'), '\t\n\r\u{1F600}', 'tab, newline, CR and astral characters are kept');
});

test('parseCamt: names, Ustrd, AddtlTxInf, AddtlNtryInf and references read decoded', () => {
  const [a, b, c, d] = must(parseCamt(XML)).statement.entries;

  assert.equal(a.payerName, 'Müller & Co AG');
  assert.equal(a.counterpartyName, 'Müller & Co AG');
  assert.equal(a.remittanceText, 'Rechnung 4711 & 4712 Dank & Gruss', 'every Ustrd line decoded');
  assert.equal(a.endToEndId, 'RE-77&A');
  assert.equal(a.facts.bankText, 'Rechnung 4711 & 4712 Dank & Gruss');
  assert.equal(a.facts.additionalInfo, 'Gutschrift <Inland>');
  assert.equal(a.facts.refs.endToEndId, 'RE-77&A');

  assert.equal(b.payerName, 'Alpenrose & Brunnen GmbH', 'a hex character reference');
  assert.equal(b.remittanceText, 'Kurs "Buchhaltung" & Skript', 'quot and a decimal character reference');
  assert.equal(b.facts.entryInfo, 'Sammelgutschrift');

  assert.equal(c.counterpartyName, 'Holzwerk Zimmerli & Söhne');
  assert.equal(c.entryRef, 'XE&003');
  assert.equal(c.batchPmtInfId, 'RUN&7');
  assert.equal(c.remittanceText, "Zahlung 'November'", 'AddtlNtryInf, apos');
  assert.equal(c.facts.entryInfo, "Zahlung 'November'");
  assert.equal(c.facts.refs.accountServicerRef, 'XE-ASR&003', 'the stored bank reference is decoded');

  assert.equal(d.entryRef, 'XE&004');
  assert.equal(d.payerName, 'Brunnenhof Treuhand');
});

test('identity: entry keys, statement id and content hash are byte-identical to the pre-decoding parser', () => {
  const { statement } = must(parseCamt(XML));
  assert.deepEqual(statement.entries.map((e) => e.entryKey), LEGACY_KEYS, 'asr:, nr: and the ck: content key keep the file spelling');
  assert.equal(statement.statementId, 'XE-2026-11');
  assert.equal(hashCamtStatement(statement), LEGACY_HASH);

  const [a, b, c, d] = statement.entries;
  assert.deepEqual(a.identitySpelling, { referenceKind: 'none', referenceValue: null, payerName: 'Müller &amp; Co AG', batchPmtInfId: null });
  assert.deepEqual(b.identitySpelling, { referenceKind: 'none', referenceValue: null, payerName: 'Alpenrose &#x26; Brunnen GmbH', batchPmtInfId: null });
  assert.deepEqual(c.identitySpelling, { referenceKind: 'none', referenceValue: null, payerName: null, batchPmtInfId: 'RUN&amp;7' });
  assert.equal('identitySpelling' in d, false, 'no entity in an identity text: the entry is the object it always was');
});

test('identity: entities in Stmt/Id, ElctrncSeqNb, a repeated batch AcctSvcrRef and QRR/SCOR refs keep the legacy keys and hash', () => {
  const { statement } = must(parseCamt(BATCH_XML));
  assert.equal(statement.statementId, BATCH_LEGACY.statementId, 'the statement identity keeps the file spelling');
  assert.equal(statement.electronicSeqNb, BATCH_LEGACY.seqNb);
  assert.deepEqual(statement.entries.map((e) => e.entryKey), BATCH_LEGACY.keys);
  assert.equal(hashCamtStatement(statement), BATCH_LEGACY.hash);

  const [r, r1, s, w] = statement.entries;
  assert.deepEqual([r.referenceKind, r.referenceValue, r.payerName], ['qrr', '21000000000313947143000&901', 'Lindenhof & Partner'], 'facts decoded');
  assert.deepEqual([r1.referenceKind, r1.referenceValue, r1.payerName], ['scor', 'RF18&5390', 'Seematt <Ost>']);
  assert.equal(r.facts.refs.accountServicerRef, 'B&R', 'the stored transaction reference is decoded');
  assert.equal('identitySpelling' in s, false);
  assert.deepEqual([w.referenceKind, w.referenceValue], ['none', null], 'a reference that decodes to whitespace is no reference');
  assert.deepEqual(w.identitySpelling, { referenceKind: 'scor', referenceValue: '&#32;', payerName: 'Riedmatt Hof', batchPmtInfId: null });
});

test('import: a re-import of the batch fixture is a duplicate, found by its spelled statement identity', () => {
  const t = world();
  const first = must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml: BATCH_XML, idempotencyKey: 'xeb-1' }), 'first import');
  assert.equal(first.txnCount, 4);
  const row = t.store.db.prepare('SELECT statement_id, electronic_seq_nb, content_hash FROM bank_statement WHERE workspace_id = ? AND id = ?').get(t.workspaceId, first.statementId);
  assert.deepEqual([row.statement_id, row.electronic_seq_nb, row.content_hash], [BATCH_LEGACY.statementId, BATCH_LEGACY.seqNb, BATCH_LEGACY.hash]);
  const keys = t.store.db.prepare('SELECT entry_key FROM bank_txn WHERE workspace_id = ? ORDER BY rowid').all(t.workspaceId).map((k) => k.entry_key);
  assert.deepEqual(keys, BATCH_LEGACY.keys);
  const again = must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml: BATCH_XML, idempotencyKey: 'xeb-2' }), 're-import');
  assert.equal(again.duplicate, true);
  assert.equal(again.statementId, first.statementId);
});

test('identity: a statement without any entity carries no identitySpelling and hashes as before', () => {
  const { statement } = must(
    parseCamt(camt({ statementId: 'XE-PLAIN', entries: [{ ref: 'P-1', amountMinor: 5000, cd: 'CRDT', name: 'Seeblick Werkstatt', ustrd: 'Miete' }] })),
  );
  assert.equal(statement.entries.some((e) => 'identitySpelling' in e), false);
  assert.match(hashCamtStatement(statement), /:Seeblick Werkstatt:/);
});

test('import: stored and listed texts read "&", the stored keys and hash are the legacy ones, a re-import is a duplicate', () => {
  const t = world();
  const first = must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml: XML, idempotencyKey: 'xe-1' }), 'first import');
  assert.equal(first.duplicate ?? false, false);
  assert.equal(first.txnCount, 4);

  const stmtRow = t.store.db.prepare('SELECT statement_id, content_hash FROM bank_statement WHERE workspace_id = ? AND id = ?').get(t.workspaceId, first.statementId);
  assert.equal(stmtRow.statement_id, 'XE-2026-11');
  assert.equal(stmtRow.content_hash, LEGACY_HASH, 'the hash an import made before the decoding stored');

  const rows = t.store.db
    .prepare(
      `SELECT t.entry_key, t.entry_ref, t.payer_name, t.batch_pmt_inf_id, d.counterparty_name, d.remittance_text, d.end_to_end_id,
              f.remittance_text AS bank_text, f.description, f.remark, f.acct_svcr_ref
         FROM bank_txn t
         LEFT JOIN bank_txn_detail d ON d.bank_txn_id = t.id AND d.workspace_id = t.workspace_id
         LEFT JOIN bank_txn_fact f ON f.bank_txn_id = t.id AND f.workspace_id = t.workspace_id
        WHERE t.workspace_id = ? AND t.statement_id = ? ORDER BY t.rowid`,
    )
    .all(t.workspaceId, first.statementId);
  assert.deepEqual(rows.map((r) => r.entry_key), LEGACY_KEYS);
  const [a, b, c, d] = rows;
  assert.equal(a.payer_name, 'Müller & Co AG');
  assert.equal(a.counterparty_name, 'Müller & Co AG');
  assert.equal(a.remittance_text, 'Rechnung 4711 & 4712 Dank & Gruss');
  assert.equal(a.end_to_end_id, 'RE-77&A');
  assert.equal(a.bank_text, 'Rechnung 4711 & 4712 Dank & Gruss');
  assert.equal(a.description, 'Gutschrift <Inland>');
  assert.equal(b.counterparty_name, 'Alpenrose & Brunnen GmbH');
  assert.equal(b.remittance_text, 'Kurs "Buchhaltung" & Skript');
  assert.equal(c.entry_ref, 'XE&003');
  assert.equal(c.batch_pmt_inf_id, 'RUN&7');
  assert.equal(c.counterparty_name, 'Holzwerk Zimmerli & Söhne');
  assert.equal(c.remark, "Zahlung 'November'");
  assert.equal(c.acct_svcr_ref, 'XE-ASR&003');
  assert.equal(d.entry_ref, 'XE&004');
  for (const r of rows) {
    for (const v of Object.entries(r).filter(([k]) => k !== 'entry_key').map(([, v]) => v)) {
      if (typeof v === 'string') assert.doesNotMatch(v, /&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/i, `no escape stored: ${v}`);
    }
  }

  const inbox = must(listBankInbox(t.ctx, {}), 'inbox');
  const names = inbox.lines.map((l) => l.counterparty.name).sort();
  assert.deepEqual(names, ['Alpenrose & Brunnen GmbH', 'Brunnenhof Treuhand', 'Holzwerk Zimmerli & Söhne', 'Müller & Co AG']);
  const texts = inbox.lines.map((l) => l.remittance.text);
  assert.ok(texts.includes('Rechnung 4711 & 4712 Dank & Gruss'), 'the listed remittance text reads "&"');
  assert.ok(texts.includes('Kurs "Buchhaltung" & Skript'));
  assert.ok(inbox.lines.some((l) => l.entryRef === 'XE&003'));

  const again = must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml: XML, idempotencyKey: 'xe-2' }), 're-import');
  assert.equal(again.duplicate, true, 'the same file again is a duplicate, never statement_amended');
  assert.equal(again.statementId, first.statementId);
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM bank_txn WHERE workspace_id = ?').get(t.workspaceId).n, 4);
});

// --- The counterparty key reads a line stored before the decoding like one stored after it -----------------

test('counterparty key: a name or card text stored escaped folds like the decoded one, a plain name is untouched', () => {
  assert.equal(normalisedName('Müller &amp; Co AG'), 'muller');
  assert.equal(normalisedName('Müller & Co AG'), 'muller');
  assert.equal(foldText('Kurs &quot;Buchhaltung&quot; &#38; Skript'), 'kurs "buchhaltung" & skript');
  assert.equal(normalisedName('Brunnenhof Treuhand'), 'brunnenhof treuhand', 'no escape, no change');
  assert.equal(normalisedName('Müller &amp;amp; Co AG'), 'muller', 'a twice-escaped old row (file had &amp;amp;amp;) folds the same');
  assert.equal(normalisedName('R&amp;lt;D AG'), normalisedName('R<D AG'));
  const CARD = 'Online purchase Beispielbank Visa Debit card no. xxxx 4711';
  assert.equal(cardMerchantOf(`${CARD}, H&amp;M Bahnhofstrasse`), 'H&M Bahnhofstrasse');
  assert.equal(cardKeyOf(cardMerchantOf(`${CARD}, H&amp;M Bahnhofstrasse`)), cardKeyOf(cardMerchantOf(`${CARD}, H&M Bahnhofstrasse`)));
});

test('counterparty key: a rule saved on a line stored the old way (&amp;) proposes on a new decoded line, and back', () => {
  const t = world();
  const lineId = (statementId) =>
    t.store.db.prepare('SELECT t.id FROM bank_txn t JOIN bank_statement s ON s.id = t.statement_id WHERE t.workspace_id = ? AND s.statement_id = ?').get(t.workspaceId, statementId).id;
  // `&amp;amp;` in the file is stored as `&amp;`: exactly what an import made before the decoding stored for `&amp;`.
  must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml: camt({ statementId: 'XE-OLD', entries: [{ ref: 'O-1', amountMinor: 4500, cd: 'DBIT', name: 'Seeblick &amp;amp; Partner' }] }), idempotencyKey: 'xe-old' }));
  must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml: camt({ statementId: 'XE-NEW', seqNb: '2', entries: [{ ref: 'N-1', amountMinor: 4500, cd: 'DBIT', name: 'Seeblick &amp; Partner' }] }), idempotencyKey: 'xe-new' }));
  const oldId = lineId('XE-OLD');
  const newId = lineId('XE-NEW');
  const detail = (id) => t.store.db.prepare('SELECT * FROM bank_txn_detail WHERE bank_txn_id = ?').get(id);
  const row = (id) => t.store.db.prepare('SELECT * FROM bank_txn WHERE id = ?').get(id);
  assert.equal(detail(oldId).counterparty_name, 'Seeblick &amp; Partner', 'the old-row shape is reproduced');
  assert.equal(detail(newId).counterparty_name, 'Seeblick & Partner');
  assert.equal(lineCounterpartyOf(t.ctx, row(oldId), detail(oldId)).key, 'name:seeblick partner');
  assert.equal(lineCounterpartyOf(t.ctx, row(newId), detail(newId)).key, 'name:seeblick partner');

  const rule = must(setBankStandard(t.ctx, { bankTxnId: oldId, accountId: t.acc('6800'), taxCode: null, idempotencyKey: 'xe-rule' })).standard;
  const proposal = (id) => must(listBankInbox(t.ctx, { status: 'all' }), 'inbox').lines.find((l) => l.bankTxnId === id).proposal;
  assert.equal(proposal(newId).reasonCode, 'standard', 'the rule saved on the old line fires on the new one');
  assert.equal(t.store.db.prepare('SELECT counterparty_key FROM bank_standard WHERE id = ?').get(rule.id).counterparty_key, 'name:seeblick partner');
});
