// Critic probes, security fix camt-split (audit S8, D178 bounded parsing), round 4, 22.12.2026.
// Report: docs/planning/critics/sec-camt-critic-r4.md. A probe that shows a defect is a `todo` carrying its finding
// id; it turns green when the defect is fixed, and the todo marker is then removed.
// SYNTHETIC: invented statements on the SIX sample IBAN; every name, amount and reference invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { camt053, chain, container, mockBank } from './ebics-support.mjs';
import { setup, PLAIN_IBAN } from './support.mjs';
import { parseCamt, CAMT_INPUT_MAX_BYTES } from '../../dist/core/banking/camt.js';
import { createBankAccount, importCamt, importCamtFiles } from '../../dist/core/banking/index.js';
import { importBankStatement } from '../../dist/core/banking/statementImport.js';
import { connectBankChannel, syncBankChannel } from '../../dist/core/banking/ebics/index.js';
import { makeContext } from '../../dist/core/context.js';

const iban = PLAIN_IBAN.replace(/\s+/g, '');
const must = (res, label) => {
  assert.equal(res.ok, true, `${label}: ${JSON.stringify(res).slice(0, 300)}`);
  return res;
};

function world() {
  const t = setup();
  const bankAccountId = must(createBankAccount(t.ctx, { name: 'Konto', iban: PLAIN_IBAN, ledgerAccountId: t.acc('1020'), idempotencyKey: 'ba' }), 'account').bankAccountId;
  return { ...t, bankAccountId };
}
const day = (ntries, minor) => camt053({ iban, seq: 1, date: '2026-07-01', opening: 100000, closing: 100000 + minor }).replace('</Stmt>', `${ntries}</Stmt>`);
const lines = (t) => t.store.db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_minor), 0) AS s FROM bank_txn WHERE workspace_id = ?').get(t.workspaceId);

/** One collective credit of `n` QR payments of 12.50. `nl(depth)` is the white space before each tag. */
function collective(n, { nl = () => '', perDetail = false } = {}) {
  const tx = (i) =>
    `${nl(5)}<TxDtls>${nl(6)}<Refs>${nl(7)}<AcctSvcrRef>SYN-B-${i}</AcctSvcrRef>${nl(7)}<EndToEndId>E2E-${i}</EndToEndId>${nl(6)}</Refs>${nl(6)}<Amt Ccy="CHF">12.50</Amt>` +
    `${nl(6)}<RltdPties>${nl(7)}<Dbtr>${nl(8)}<Pty>${nl(9)}<Nm>Kundin ${i}</Nm>${nl(8)}</Pty>${nl(7)}</Dbtr>${nl(6)}</RltdPties>` +
    `${nl(6)}<RmtInf>${nl(7)}<Strd>${nl(8)}<CdtrRefInf>${nl(9)}<Tp><CdOrPrtry><Prtry>QRR</Prtry></CdOrPrtry></Tp>${nl(9)}<Ref>${210000000000000000000000000n + BigInt(i)}</Ref>${nl(8)}</CdtrRefInf>${nl(7)}</Strd>${nl(6)}</RmtInf>${nl(5)}</TxDtls>`;
  const body = Array.from({ length: n }, (_, i) => (perDetail ? `<NtryDtls>${tx(i)}</NtryDtls>` : tx(i))).join('');
  return day(
    `${nl(3)}<Ntry>${nl(4)}<NtryRef>${iban}</NtryRef>${nl(4)}<Amt Ccy="CHF">${(n * 12.5).toFixed(2)}</Amt>${nl(4)}<CdtDbtInd>CRDT</CdtDbtInd>${nl(4)}<Sts><Cd>BOOK</Cd></Sts>` +
      `${nl(4)}<BookgDt><Dt>2026-07-01</Dt></BookgDt>${nl(4)}<AcctSvcrRef>SYN-B</AcctSvcrRef>${perDetail ? body : `${nl(4)}<NtryDtls>${body}${nl(4)}</NtryDtls>`}${nl(4)}<AddtlNtryInf>Sammelgutschrift QR</AddtlNtryInf>${nl(3)}</Ntry>`,
    n * 1250,
  );
}
const twoSpaces = (d) => `\n${'  '.repeat(d)}`;

// --- What holds ---------------------------------------------------------------------------------------------------

test('R4-P1: a compact batch of 1500 payments keeps every row, its own reference, and the exact sum', () => {
  const p = must(parseCamt(collective(1500)), 'parse').statement;
  assert.equal(p.entries.length, 1500);
  assert.equal(new Set(p.entries.map((e) => e.referenceValue)).size, 1500);
  assert.equal(p.entries.reduce((s, e) => s + e.amountMinor, 0), 1500 * 1250);
});

test('R4-P2: a batch kept as one line carries the exact entry amount, and a re-import adds nothing', () => {
  const t = world();
  const heavy = collective(40).replace('Sammelgutschrift QR', 'x'.repeat(300_000));
  assert.equal(must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml: heavy, idempotencyKey: 'a' }), 'import').txnCount, 1);
  assert.equal(must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml: heavy, idempotencyKey: 'b' }), 'again').duplicate, true);
  assert.deepEqual({ ...lines(t) }, { n: 1, s: 40 * 1250 });
});

// --- Defects ------------------------------------------------------------------------------------------------------

test('F-R4-1: entry-level text placed inside the FIRST detail is not inherited, unbudgeted, by every row', () => {
  // parseEntry reads NtryRef, BkTxCd, Btch and AddtlNtryInf from the WHOLE Ntry; inside a TxDtls the budget counts the
  // text as that detail's own. Measured: a 104 KB file stores 96 MB; a 1 MB file with 400 details aborts a 768 MB heap.
  const k = 100;
  const tx = (inner = '') => `<TxDtls><Amt Ccy="CHF">0.01</Amt>${inner}</TxDtls>`;
  const big = 'R'.repeat(20_000);
  const seen = {};
  for (const [name, el] of Object.entries({
    NtryRef: `<NtryRef>${big}</NtryRef>`,
    AddtlNtryInf: `<AddtlNtryInf>${big}</AddtlNtryInf>`,
    BkTxCd: `<BkTxCd><Domn><Cd>${big}</Cd></Domn></BkTxCd>`,
    Btch: `<Btch><PmtInfId>${big}</PmtInfId></Btch>`,
  })) {
    const xml = day(`<Ntry><Amt Ccy="CHF">1.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><NtryDtls>${tx(el)}${tx().repeat(k - 1)}</NtryDtls></Ntry>`, k);
    const rows = must(parseCamt(xml), name).statement.entries;
    const chars = JSON.stringify(rows).length;
    if (chars > 16 * xml.length) seen[name] = `${Math.round(chars / xml.length)} times the file`;
  }
  assert.deepEqual(seen, {});
});

test('F-R4-2: a genuine pretty-printed batch of 1200 QR payments keeps its payments', () => {
  // The white space BETWEEN the details counts as inherited, once per detail, and is then multiplied by the details.
  const p = must(parseCamt(collective(1200, { nl: twoSpaces })), 'parse').statement;
  assert.equal(p.entries.length, 1200, 'develop: 1200 lines with 1200 QR references; here one line without any');
});

test('F-R4-2: a batch that writes one NtryDtls per payment keeps its 300 payments', () => {
  assert.equal(must(parseCamt(collective(300, { perDetail: true })), 'parse').statement.entries.length, 300);
});

test('F-R4-2: an import that keeps a batch as one line because of the budget says so', () => {
  const t = world();
  const r = must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml: collective(300, { perDetail: true }), idempotencyKey: 'a' }), 'import');
  assert.ok(r.txnCount === 300 || r.warnings.length > 0, `${r.txnCount} line, warnings ${JSON.stringify(r.warnings)}`);
});

test('F-R4-3: a bank day over the cap has a way into an EBICS-fed account, so the later days can follow', { todo: 'F-R4-3: the cap is now the 25 MB the file store takes; a way in for a larger day is planned, not built' }, () => {
  const t = world();
  const bank = mockBank();
  const ctx = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'user_1', clock: t.clock, ids: t.ids, ebicsTransport: bank.port });
  const host = { url: 'https://ebics.example/ebics', hostId: 'EBICSHST', partnerId: 'PARTNER01', userId: 'USER0001' };
  const c = must(connectBankChannel(ctx, { host, routeBankAccountIds: [t.bankAccountId], confirm: true, idempotencyKey: 'c-1' }), 'connect');
  const keys = must(connectBankChannel(ctx, { connectionId: c.connectionId, confirm: true }), 'fetch');
  must(connectBankChannel(ctx, { connectionId: c.connectionId, confirmBankKeys: true, expectedBankKeyHashes: keys.bankKeyHashes, confirm: true }), 'activate');
  const days = chain({ iban, firstSeq: 1, firstDate: '2026-07-01', opening: 100000, days: [[{ minor: -100 }], [{ minor: -200 }], [{ minor: 300 }]] });
  must(importCamt(ctx, { bankAccountId: t.bankAccountId, xml: days[0].xml, idempotencyKey: 'p-1' }), 'day 1');
  const x = days[1].xml;
  const big = x.replace('</Stmt>', `<!--${' '.repeat(CAMT_INPUT_MAX_BYTES + 4096 - x.length)}--></Stmt>`);
  bank.offer(container([big, days[2].xml]));
  must(syncBankChannel(ctx, { connectionId: c.connectionId, idempotencyKey: 's-1' }), 'sync');
  // The person tries every camt door for the missing day, then syncs again.
  importCamt(ctx, { bankAccountId: t.bankAccountId, xml: big, idempotencyKey: 'h-1' });
  importCamtFiles(ctx, { bankAccountId: t.bankAccountId, files: [{ name: 'tag2.xml', xml: big }], idempotencyKey: 'h-2' });
  importBankStatement(ctx, { bankAccountId: t.bankAccountId, content: big, format: 'camt', idempotencyKey: 'h-3' });
  const s = must(syncBankChannel(ctx, { connectionId: c.connectionId, idempotencyKey: 's-2' }), 'sync 2');
  assert.deepEqual(s.statements.map((m) => m.outcome).filter((o) => o === 'gap_refused'), [], 'day 3 waits behind day 2 for ever');
});

test('F-R4-4: an import compiles its SQL per statement, not per credit line (native memory)', () => {
  // About ten to sixteen db.prepare calls per credit line, each with native memory outside the JS heap: a realistic
  // 9.5 MB day (10444 payments) peaks at 3.0 GB, with the statements reused at 0.26 GB. The same on develop.
  const t = world();
  const db = t.store.db;
  const real = db.prepare;
  let n = 0;
  db.prepare = function counted(sql) {
    n += 1;
    return real.call(this, sql);
  };
  must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml: collective(200), idempotencyKey: 'a' }), 'import');
  assert.ok(n < 400, `${n} statements compiled for 200 lines`);
});

test('F-R4-5: many entries under one NtryRef cost linear key lookups, not quadratic', () => {
  // `while (existingKeys.has(key~dupN)) n += 1` starts at 1 for every line: 1.9 MB took 39 s, 3.8 MB 171 s.
  const t = world();
  const n = 1000;
  const xml = day('<Ntry><NtryRef>1</NtryRef><Amt Ccy="CHF">1</Amt><CdtDbtInd>DBIT</CdtDbtInd></Ntry>'.repeat(n), -n * 100);
  const real = Map.prototype.has;
  let lookups = 0;
  Map.prototype.has = function counted(k) {
    if (typeof k === 'string' && k.startsWith('nr:1')) lookups += 1;
    return real.call(this, k);
  };
  try {
    must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml, idempotencyKey: 'a' }), 'import');
  } finally {
    Map.prototype.has = real;
  }
  assert.ok(lookups < 20 * n, `${lookups} lookups for ${n} lines`);
});

test('F-R4-6: parseCamt never throws, also not on a batch of 130000 details (5.2 MB)', () => {
  // `entries.push(...parsed.entries)` passes every row as an argument: RangeError, and an EBICS sync parses it again each time.
  const k = 130_000;
  const xml = day(`<Ntry><Amt Ccy="CHF">1300.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><NtryDtls>${'<TxDtls><Amt Ccy="CHF">0.01</Amt></TxDtls>'.repeat(k)}</NtryDtls></Ntry>`, k);
  assert.doesNotThrow(() => parseCamt(xml));
});
