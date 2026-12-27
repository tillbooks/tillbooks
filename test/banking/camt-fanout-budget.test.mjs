// Security audit 12.2026 (finding camt-split, S8), the fix of critic round 4 (docs/planning/critics/sec-camt-critic-r4.md):
// the fan-out budget counts the VALUES a batch hands to its rows beyond their ISO 20022 maximum, never markup; a cut is
// named; every camt door takes the same 25 MiB; an import compiles its SQL once; the `~dup` numbers stay the same.
// SYNTHETIC: invented statements on the SIX sample IBAN; every name, amount and reference invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { camt053, chain, container, mockBank } from './ebics-support.mjs';
import { setup, PLAIN_IBAN } from './support.mjs';
import { parseCamt, hashCamtStatement, CAMT_INPUT_MAX_BYTES } from '../../dist/core/banking/camt.js';
import { createBankAccount, importCamt, importCamtFiles } from '../../dist/core/banking/index.js';
import { importBankStatement, STATEMENT_IMPORT_MAX_BYTES } from '../../dist/core/banking/statementImport.js';
import { connectBankChannel, syncBankChannel } from '../../dist/core/banking/ebics/index.js';
import { MAX_FILE_BYTES } from '../../dist/core/files/index.js';
import { MAX_BODY_BYTES } from '../../dist/api/local-http.js';
import { makeContext } from '../../dist/core/context.js';

const iban = PLAIN_IBAN.replace(/\s+/g, '');
const KEPT = 'batch_kept_as_one_line';
const must = (res, label) => {
  assert.equal(res.ok, true, `${label}: ${JSON.stringify(res).slice(0, 300)}`);
  return res;
};
const day = (entries, minor) => camt053({ iban, seq: 1, date: '2026-07-01', opening: 100000, closing: 100000 + minor }).replace('</Stmt>', `${entries}</Stmt>`);
const rowsOf = (xml) => must(parseCamt(xml), 'parse').statement;

function world() {
  const t = setup();
  const bankAccountId = must(createBankAccount(t.ctx, { name: 'Konto', iban: PLAIN_IBAN, ledgerAccountId: t.acc('1020'), idempotencyKey: 'ba' }), 'account').bankAccountId;
  return { ...t, bankAccountId };
}

// --- The spellings of one batch -------------------------------------------------------------------------------------

/** Every character of a text as the longest entity XML has for it. */
const asEntities = (text) => [...text].map((c) => `&#x${c.codePointAt(0).toString(16).toUpperCase().padStart(6, '0')};`).join('');
const spaces = (width) => (depth) => `\n${' '.repeat(width * depth)}`;
const SPELLINGS = {
  compact: {},
  'indented by 2': { nl: spaces(2) },
  'indented by 8': { nl: spaces(8) },
  'indented by tabs': { nl: (d) => `\r\n${'\t'.repeat(d)}` },
  'one NtryDtls per payment': { perDetail: true },
  'one NtryDtls per payment, indented by 4': { perDetail: true, nl: spaces(4) },
  'a comment before every payment': { before: `<!-- ${'Zahlung '.repeat(30)}-->` },
  'texts as entities': { text: asEntities },
  'a namespace prefix on every tag': { prefix: 'ns2:' },
};

/** The inherited texts of a batch at their ISO 20022 maximum (camt.053.001.08). */
const LONGEST = {
  ntryRef: 'N'.repeat(35),
  pmtInf: 'P'.repeat(35),
  remark: 'Sammelgutschrift '.repeat(30).slice(0, 499) + '.',
  code: ['PMNT', 'RCDT', 'AUTT', 'B'.repeat(35), 'I'.repeat(35)],
};
const USUAL = { ntryRef: iban, pmtInf: 'LAUF-2026-07', remark: 'Sammelgutschrift QR', code: ['PMNT', 'RCDT', 'AUTT', 'QR', 'BANK'] };

/** One collective credit of `n` payments of 0.01. `small`: a detail holds nothing but its amount. */
function batch(n, texts, { nl = () => '', perDetail = false, before = '', text = (s) => s, prefix = '', small = false } = {}) {
  const tx = (i) =>
    small
      ? '<TxDtls><Amt Ccy="CHF">1</Amt></TxDtls>'
      : `${before}${nl(5)}<TxDtls>${nl(6)}<Refs>${nl(7)}<AcctSvcrRef>SYN-${i}</AcctSvcrRef>${nl(6)}</Refs>${nl(6)}<Amt Ccy="CHF">0.01</Amt>` +
        `${nl(6)}<RmtInf>${nl(7)}<Strd>${nl(8)}<CdtrRefInf>${nl(9)}<Tp><CdOrPrtry><Prtry>QRR</Prtry></CdOrPrtry></Tp>${nl(9)}<Ref>${210000000000000000000000000n + BigInt(i)}</Ref>${nl(8)}</CdtrRefInf>${nl(7)}</Strd>${nl(6)}</RmtInf>${nl(5)}</TxDtls>`;
  const btch = `<Btch><PmtInfId>${text(texts.pmtInf)}</PmtInfId></Btch>`;
  const details = Array.from({ length: n }, (_, i) => tx(i));
  const [d, f, s, p, issr] = texts.code;
  const ntry =
    `${nl(3)}<Ntry>${nl(4)}<NtryRef>${text(texts.ntryRef)}</NtryRef>${nl(4)}<Amt Ccy="CHF">${small ? n : (n / 100).toFixed(2)}</Amt>${nl(4)}<CdtDbtInd>CRDT</CdtDbtInd>${nl(4)}<Sts><Cd>BOOK</Cd></Sts>` +
    `${nl(4)}<BookgDt><Dt>2026-07-01</Dt></BookgDt>${nl(4)}<ValDt><Dt>2026-07-01</Dt></ValDt>${nl(4)}<AcctSvcrRef>SYN</AcctSvcrRef>` +
    `${nl(4)}<BkTxCd><Domn><Cd>${d}</Cd><Fmly><Cd>${f}</Cd><SubFmlyCd>${s}</SubFmlyCd></Fmly></Domn><Prtry><Cd>${p}</Cd><Issr>${issr}</Issr></Prtry></BkTxCd>` +
    (perDetail ? details.map((x, i) => `${nl(4)}<NtryDtls>${i === 0 ? btch : ''}${x}${nl(4)}</NtryDtls>`).join('') : `${nl(4)}<NtryDtls>${btch}${details.join('')}${nl(4)}</NtryDtls>`) +
    `${nl(4)}<AddtlNtryInf>${text(texts.remark)}</AddtlNtryInf>${nl(3)}</Ntry>`;
  const xml = day(ntry, n);
  return prefix === '' ? xml : xml.replace(/<(\/?)(?=[A-Z])/g, `<$1${prefix}`);
}

test('a batch whose inherited texts keep the ISO 20022 lengths is never cut, whatever its size or spelling', () => {
  for (const [name, spelling] of Object.entries(SPELLINGS)) {
    for (const n of [2, 3, 10, 57, 200, 900, 2000]) {
      for (const texts of [USUAL, LONGEST]) {
        const s = rowsOf(batch(n, texts, spelling));
        const label = `${name}, ${n} payments, ${texts === LONGEST ? 'longest' : 'usual'} texts`;
        assert.equal(s.batchesKeptWhole, undefined, label);
        assert.equal(s.entries.length, n, label);
        s.entries.forEach((e, i) => {
          assert.equal(e.referenceValue, String(210000000000000000000000000n + BigInt(i)), label);
          assert.equal(e.entryKey, `asr:SYN-${i}`, label);
        });
        const last = s.entries[n - 1];
        assert.deepEqual(
          [last.entryRef, last.batchPmtInfId, last.remittanceText, last.facts.entryInfo, last.btcDomain, last.facts.bankCode.proprietary, last.valueDate, last.amountMinor],
          [texts.ntryRef, texts.pmtInf, texts.remark, texts.remark, 'PMNT', texts.code[3], '2026-07-01', 1],
          label,
        );
      }
    }
  }
});

test('not even a detail of nothing but its amount lets the longest ISO texts, all spelled as entities, cut a batch', () => {
  for (const n of [2, 50, 5000, 20000]) {
    for (const text of [(s) => s, asEntities]) {
      assert.equal(rowsOf(batch(n, LONGEST, { small: true, text })).entries.length, n);
    }
  }
});

test('texts a little over the ISO length still keep a batch whole; far over it is one line of the exact amount', () => {
  const texts = { ...USUAL, remark: 'Lange Notiz der Bank '.repeat(40) };
  assert.equal(rowsOf(batch(300, texts)).entries.length, 300);
  for (const field of ['ntryRef', 'pmtInf', 'remark']) {
    const cut = rowsOf(batch(300, { ...USUAL, [field]: 'x'.repeat(50_000) }));
    assert.equal(cut.entries.length, 1, field);
    assert.equal(cut.entries[0].amountMinor, 300, field);
    assert.equal(cut.batchesKeptWhole, 1, field);
  }
  // A date is a text too, and so is the bank code.
  const long = (from, to) => rowsOf(batch(300, USUAL).replace(from, to)).entries.length;
  assert.equal(long('<BookgDt><Dt>2026-07-01', `<BookgDt><Dt>2026-07-01${'0'.repeat(50_000)}`), 1);
  assert.equal(long('<Domn><Cd>PMNT', `<Domn><Cd>PMNT${'M'.repeat(50_000)}`), 1);
});

test('the budget counts characters: a pair is one, and a lone half of a pair, which only JSON can carry, is one too', () => {
  const rows = (unit, times) => rowsOf(batch(300, { ...USUAL, remark: unit.repeat(times) })).entries.length;
  assert.equal(rows('\u{1F600}', 500), 300, 'the ISO maximum of 500 characters outside the basic plane');
  for (const [name, unit] of [['a letter', 'x'], ['a low half', '\udc00'], ['a high half', '\ud800'], ['a pair', '\u{1F600}'], ['two low halves after a pair', '\u{1F600}\udc00\udc00']]) {
    assert.equal(rows(unit, 8000), 1, name);
  }
});

test('entry-level tags inside one detail belong to that detail: no other row reads them', () => {
  const stray = '<NtryRef>FREMD</NtryRef><AddtlNtryInf>FREMD</AddtlNtryInf><Btch><PmtInfId>FREMD</PmtInfId></Btch><BookgDt><Dt>1999-01-01</Dt></BookgDt>';
  const ntry = `<Ntry><Amt Ccy="CHF">0.03</Amt><CdtDbtInd>CRDT</CdtDbtInd><NtryDtls><TxDtls>${stray}<Amt Ccy="CHF">0.01</Amt></TxDtls>${'<TxDtls><Amt Ccy="CHF">0.01</Amt></TxDtls>'.repeat(2)}</NtryDtls></Ntry>`;
  const s = rowsOf(day(ntry, 3));
  assert.equal(s.entries.length, 3);
  assert.doesNotMatch(JSON.stringify(s.entries.slice(1)), /FREMD|1999/);
});

test('a batch kept as one line is named by every door, and an ordinary file is not', () => {
  const heavy = batch(40, { ...USUAL, remark: 'x'.repeat(300_000) });
  const plain = batch(40, USUAL);
  const doors = {
    import_camt: (t, xml) => importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml, idempotencyKey: 'k' }),
    import_camt_files: (t, xml) => must(importCamtFiles(t.ctx, { bankAccountId: t.bankAccountId, files: [{ name: 'tag.xml', xml }], idempotencyKey: 'k' }), 'files').statements[0],
    import_bank_statement: (t, content) => must(importBankStatement(t.ctx, { bankAccountId: t.bankAccountId, content, idempotencyKey: 'k' }), 'file').statements[0],
  };
  for (const [name, door] of Object.entries(doors)) {
    const cut = door(world(), heavy);
    assert.deepEqual([cut.txnCount, cut.warnings], [1, [KEPT]], name);
    const whole = door(world(), plain);
    assert.deepEqual([whole.txnCount, whole.warnings], [40, []], name);
  }
});

// --- The one size every camt door takes -----------------------------------------------------------------------------

/** `xml` padded with an XML comment to exactly `bytes`. */
const padded = (xml, bytes) => xml.replace('</Stmt>', `<!--${' '.repeat(bytes - xml.length - 7)}--></Stmt>`);

test('every camt door takes a file of 25 MiB, the size the file store and the HTTP body take, and names one byte more', () => {
  assert.equal(CAMT_INPUT_MAX_BYTES, MAX_FILE_BYTES);
  assert.ok(MAX_BODY_BYTES > Math.ceil(CAMT_INPUT_MAX_BYTES / 3) * 4 + 4096, 'as base64 in one HTTP call');
  const xml = batch(3, USUAL);
  const doors = {
    import_camt: (t, x) => importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml: x, idempotencyKey: 'k' }),
    import_camt_files: (t, x) => importCamtFiles(t.ctx, { bankAccountId: t.bankAccountId, files: [{ name: 'tag.xml', xml: x }], idempotencyKey: 'k' }),
    'import_bank_statement, text': (t, x) => importBankStatement(t.ctx, { bankAccountId: t.bankAccountId, content: x, idempotencyKey: 'k' }),
    'import_bank_statement, bytes': (t, x) => importBankStatement(t.ctx, { bankAccountId: t.bankAccountId, contentBase64: Buffer.from(x).toString('base64'), idempotencyKey: 'k' }),
  };
  for (const [name, door] of Object.entries(doors)) {
    const t = world();
    must(door(t, padded(xml, CAMT_INPUT_MAX_BYTES)), name);
    assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM bank_txn WHERE workspace_id = ?').get(t.workspaceId).n, 3, name);
    const over = door(world(), padded(xml, CAMT_INPUT_MAX_BYTES + 1));
    assert.deepEqual([over.ok, over.error, over.maxBytes], [false, 'camt_too_large', CAMT_INPUT_MAX_BYTES], name);
  }
});

test('an MT940 or CSV file keeps its own cap', () => {
  const t = world();
  const csv = `Datum;Text;Betrag\n2026-07-01;Miete;-10.00\n${' '.repeat(STATEMENT_IMPORT_MAX_BYTES)}`;
  for (const format of ['auto', 'csv', 'mt940']) {
    const r = importBankStatement(t.ctx, { bankAccountId: t.bankAccountId, content: csv, format, idempotencyKey: format });
    assert.deepEqual([r.ok, r.error, r.field], [false, 'invalid_input', 'content'], format);
  }
});

function channel(t) {
  const bank = mockBank();
  const ctx = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'user_1', clock: t.clock, ids: t.ids, ebicsTransport: bank.port });
  const host = { url: 'https://ebics.example/ebics', hostId: 'EBICSHST', partnerId: 'PARTNER01', userId: 'USER0001' };
  const { connectionId } = must(connectBankChannel(ctx, { host, routeBankAccountIds: [t.bankAccountId], confirm: true, idempotencyKey: 'c-1' }), 'connect');
  const keys = must(connectBankChannel(ctx, { connectionId, confirm: true }), 'fetch');
  must(connectBankChannel(ctx, { connectionId, confirmBankKeys: true, expectedBankKeyHashes: keys.bankKeyHashes, confirm: true }), 'activate');
  let press = 0;
  return { bank, sync: () => syncBankChannel(ctx, { connectionId, idempotencyKey: `s-${(press += 1)}` }) };
}

test('F-R4-3: a 10.5 MB day fetched over EBICS imports, and so do the days after it', () => {
  const t = world();
  const { bank, sync } = channel(t);
  const days = chain({ iban, firstSeq: 1, firstDate: '2026-07-01', opening: 100000, days: [[{ minor: -100 }], [{ minor: -200 }], [{ minor: 300 }], [{ minor: 50 }]] });
  bank.offer(container([days[0].xml, padded(days[1].xml, 10.5 * 1024 * 1024), days[2].xml]));
  assert.deepEqual(must(sync(), 'sync').statements.map((s) => s.outcome), ['imported', 'imported', 'imported']);
  bank.offer(container([days[3].xml]));
  assert.deepEqual(must(sync(), 'sync 2').statements.map((s) => s.outcome), ['imported']);
});

test('an EBICS sync names a batch it kept as one line', () => {
  const t = world();
  const { bank, sync } = channel(t);
  bank.offer(container([batch(40, { ...USUAL, remark: 'x'.repeat(300_000) })]));
  const [s] = must(sync(), 'sync').statements;
  assert.deepEqual([s.outcome, s.warnings], ['imported', [KEPT]]);
});

// --- The import's own cost ------------------------------------------------------------------------------------------

test('F-R4-5: lines under one NtryRef get the numbers they always got, also after an earlier statement', () => {
  const t = world();
  const entry = (ref) => `<Ntry><NtryRef>${ref}</NtryRef><Amt Ccy="CHF">1.00</Amt><CdtDbtInd>DBIT</CdtDbtInd></Ntry>`;
  const statement = (seq, date, refs) => camt053({ iban, seq, date, opening: 100000, closing: 100000 - refs.length * 100 }).replace('</Stmt>', `${refs.map(entry).join('')}</Stmt>`);
  const keys = () => t.store.db.prepare('SELECT entry_key FROM bank_txn WHERE workspace_id = ? ORDER BY rowid').all(t.workspaceId).map((r) => r.entry_key);
  must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml: statement(1, '2026-07-01', ['1', '1', '2', '1']), idempotencyKey: 'a' }), 'a');
  assert.deepEqual(keys(), ['nr:1', 'nr:1~dup1', 'nr:2', 'nr:1~dup2']);
  must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml: statement(2, '2026-07-02', ['1', '2', '1~dup4', '1', '1']), idempotencyKey: 'b' }), 'b');
  assert.deepEqual(keys().slice(4), ['nr:1~dup3', 'nr:2~dup1', 'nr:1~dup4', 'nr:1~dup5', 'nr:1~dup6']);
});

test('F-R4-6: a batch of 130000 details keeps every row', () => {
  const n = 130_000;
  assert.equal(rowsOf(batch(n, USUAL, { small: true })).entries.length, n);
});

test('F-R4-4: reusingStatements hands out one statement per text, private where a caller changes or iterates it, and ends with its work', () => {
  const { store } = world();
  const { db } = store;
  const sql = 'SELECT 1 AS one UNION ALL SELECT 2';
  const [kept, seen] = store.reusingStatements(() => {
    const first = db.prepare(sql);
    assert.equal(db.prepare(sql), first);
    assert.deepEqual(db.prepare(sql).pluck().all(), [1, 2], 'a plucked statement is the caller\'s own');
    assert.deepEqual(first.all(), [{ one: 1 }, { one: 2 }], 'and the shared one still answers rows');
    const pairs = [];
    for (const outer of first.iterate()) for (const inner of db.prepare(sql).iterate()) pairs.push([outer.one, inner.one]);
    assert.equal(store.reusingStatements(() => db.prepare(sql)), first, 'nested work shares it');
    return [first, pairs];
  });
  assert.deepEqual(seen, [[1, 1], [1, 2], [2, 1], [2, 2]]);
  assert.notEqual(db.prepare(sql), kept, 'nothing is kept after the work');
  assert.equal(Object.hasOwn(db, 'prepare'), false);
  assert.throws(() => store.reusingStatements(() => { throw new Error('halt'); }), /halt/);
  assert.equal(Object.hasOwn(db, 'prepare'), false);
  // A schema change after it, and one inside it, are both read.
  db.exec('CREATE TABLE probe_reuse (a)');
  store.reusingStatements(() => {
    db.prepare('INSERT INTO probe_reuse VALUES (1)').run();
    assert.deepEqual(db.prepare('SELECT * FROM probe_reuse').all(), [{ a: 1 }]);
    db.exec('ALTER TABLE probe_reuse ADD COLUMN b DEFAULT 7');
    assert.deepEqual(db.prepare('SELECT * FROM probe_reuse').all(), [{ a: 1, b: 7 }]);
  });
});

test('a file imported before is recognised: the content hash of a batch reads the same texts', () => {
  const xml = batch(5, LONGEST, SPELLINGS['texts as entities']);
  const s = rowsOf(xml);
  const h = hashCamtStatement(s);
  assert.ok(h.includes(asEntities(LONGEST.pmtInf)), 'the PmtInfId as the file spells it');
  const t = world();
  must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml, idempotencyKey: 'a' }), 'import');
  assert.equal(must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml, idempotencyKey: 'b' }), 'again').duplicate, true);
});
