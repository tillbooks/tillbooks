// Critic probes, security fix camt-split (audit S8, D178 bounded parsing), round 5, 23.12.2026.
// Report: docs/planning/critics/sec-camt-critic-r5.md. A probe that shows a defect is a `todo` carrying its finding
// id; it turns green when the defect is fixed, and the todo marker is then removed.
// SYNTHETIC: invented statements on the SIX sample IBAN; every name, amount and reference invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { camt053, chain, container, mockBank } from './ebics-support.mjs';
import { setup, PLAIN_IBAN } from './support.mjs';
import { parseCamt, CAMT_INPUT_MAX_BYTES } from '../../dist/core/banking/camt.js';
import { createBankAccount, importCamt } from '../../dist/core/banking/index.js';
import { bookBankLine } from '../../dist/core/banking/bankBooking.js';
import { connectBankChannel, syncBankChannel } from '../../dist/core/banking/ebics/index.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { makeContext } from '../../dist/core/context.js';
import { handleRest } from '../../dist/api/rest.js';

const iban = PLAIN_IBAN.replace(/\s+/g, '');
const KEPT = 'batch_kept_as_one_line';
const must = (res, label) => {
  assert.equal(res.ok, true, `${label}: ${JSON.stringify(res).slice(0, 300)}`);
  return res;
};
const accountFor = (ctx, ledgerAccountId) => must(createBankAccount(ctx, { name: 'Konto', iban: PLAIN_IBAN, ledgerAccountId, idempotencyKey: 'ba' }), 'account').bankAccountId;
function world() {
  const t = setup();
  return { ...t, bankAccountId: accountFor(t.ctx, t.acc('1020')) };
}
const day = (ntries, minor) => camt053({ iban, seq: 1, date: '2026-07-01', opening: 100000, closing: 100000 + minor }).replace('</Stmt>', () => `${ntries}</Stmt>`);
/** One credit of `n` details that hold nothing but their amount; `head` and `tail` are entry-level elements. */
const tiny = (n, head = '', tail = '') =>
  day(`<Ntry>${head}<Amt Ccy="CHF">${n}</Amt><CdtDbtInd>CRDT</CdtDbtInd><NtryDtls>${'<TxDtls><Amt Ccy="CHF">1</Amt></TxDtls>'.repeat(n)}</NtryDtls>${tail}</Ntry>`, n * 100);
/** A batch of QR payments of 12.50, one `NtryDtls` each, with the entry remark `info`. */
const qrBatch = (n, info) =>
  day(
    `<Ntry><NtryRef>NONREF</NtryRef><Amt Ccy="CHF">${(n * 12.5).toFixed(2)}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-07-01</Dt></BookgDt><ValDt><Dt>2026-07-01</Dt></ValDt><AcctSvcrRef>SYN-B</AcctSvcrRef>` +
      Array.from({ length: n }, (_, i) => `<NtryDtls><TxDtls><Refs><AcctSvcrRef>SYN-${i}</AcctSvcrRef></Refs><Amt Ccy="CHF">12.50</Amt><RltdPties><Dbtr><Pty><Nm>Kundin ${i}</Nm></Pty></Dbtr></RltdPties><RmtInf><Strd><CdtrRefInf><Tp><CdOrPrtry><Prtry>QRR</Prtry></CdOrPrtry></Tp><Ref>${210000000000000000000000000n + BigInt(i)}</Ref></CdtrRefInf></Strd></RmtInf></TxDtls></NtryDtls>`).join('') +
      `<AddtlNtryInf>${info}</AddtlNtryInf></Ntry>`,
    n * 1250,
  );
const dbBytes = (t) => t.store.db.pragma('page_count', { simple: true }) * t.store.db.pragma('page_size', { simple: true });
const rows = (store, workspaceId) => ({ ...store.db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_minor), 0) AS s FROM bank_txn WHERE workspace_id = ?').get(workspaceId) });

// --- Defects --------------------------------------------------------------------------------------------------------

test('F-R5-1: the budget counts every character: a text of lone low surrogates is not free', () => {
  // `{"xml":"...\udc00..."}` is valid JSON and JSON.parse keeps the lone half. The regex meant for the second half of a
  // pair removes it, the text counts zero, and nothing is cut. The same text in plain letters is one line.
  for (const [name, head, tail] of [['NtryRef', '<NtryRef>@@</NtryRef>', ''], ['AddtlNtryInf', '', '<AddtlNtryInf>@@</AddtlNtryInf>']]) {
    const t = world();
    const wire = (unit) =>
      `{"workspaceId":"${t.workspaceId}","bankAccountId":"${t.bankAccountId}","idempotencyKey":"k","xml":${JSON.stringify(tiny(300, head, tail)).replace('@@', () => unit.repeat(5000))}}`;
    assert.equal(parseCamt(JSON.parse(wire('x')).xml).statement.entries.length, 1, `${name}: plain letters are cut`);
    const body = wire('\\udc00');
    const before = dbBytes(t);
    const r = must(handleRest('import_camt', JSON.parse(body), { store: t.store, clock: t.clock, ids: t.ids, actor: 'user_1' }).body, name);
    const stored = dbBytes(t) - before;
    assert.deepEqual([r.txnCount, r.warnings], [1, [KEPT]], `${name}: ${Math.round(body.length / 1000)} KB sent, ${(stored / 1e6).toFixed(1)} MB stored`);
  }
});

test('F-R5-2: a crafted file within the ISO lengths stores a bounded multiple of its size', { todo: 'F-R5-2: linear, but about 300 times the file (develop the same): a 25 MB file could store about 7.7 GB' }, () => {
  const g = (n) => '😀'.repeat(n);
  const e = '&#x1F600;'.repeat(31);
  const head = `<NtryRef>${e}</NtryRef><BkTxCd><Prtry><Cd>${g(35)}</Cd><Issr>${g(35)}</Issr></Prtry></BkTxCd>`;
  const xml = tiny(1000, head, `<AddtlNtryInf>${g(500)}</AddtlNtryInf>`).replace('<NtryDtls>', () => `<NtryDtls><Btch><PmtInfId>${e}</PmtInfId></Btch>`);
  const t = world();
  const before = dbBytes(t);
  must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml, idempotencyKey: 'a' }), 'import');
  const times = (dbBytes(t) - before) / Buffer.byteLength(xml);
  assert.ok(times < 100, `${Math.round(times)} times the file`);
});

test('F-R5-3: the bank line itself says that its single payments are missing', { todo: 'F-R5-3: the warning lives in the import answer only; the line and a later import of the same file say nothing' }, () => {
  const t = world();
  const xml = qrBatch(40, 'N'.repeat(5000));
  assert.deepEqual(must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml, idempotencyKey: 'a' }), 'import').warnings, [KEPT]);
  const inbox = handleRest('list_bank_inbox', { workspaceId: t.workspaceId, bankAccountId: t.bankAccountId }, { store: t.store, clock: t.clock, ids: t.ids, actor: 'user_1' }).body;
  assert.match(JSON.stringify(inbox.lines[0]), /batch_kept|keptAsOneLine/);
});

test('F-R5-4: an entry date with a time zone, legal in ISO 20022, does not throw', { todo: 'F-R5-4: pre-existing on develop: RangeError "Invalid time value" out of importCamt' }, () => {
  const t = world();
  const xml = day('<Ntry><Amt Ccy="CHF">1.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><BookgDt><Dt>2026-07-01+02:00</Dt></BookgDt><ValDt><Dt>2026-07-01+02:00</Dt></ValDt></Ntry>', 100);
  assert.doesNotThrow(() => importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml, idempotencyKey: 'a' }));
});

// --- What holds -----------------------------------------------------------------------------------------------------

test('R5-P1: a bank that writes twice the ISO length still gets every payment', () => {
  for (const n of [2, 100, 3000]) assert.equal(must(parseCamt(qrBatch(n, 'N'.repeat(1000))), `${n}`).statement.entries.length, n);
});

test('R5-P2: a batch kept as one line has the exact money and dates, and a person books it', () => {
  const t = world();
  must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml: qrBatch(40, 'N'.repeat(5000)), idempotencyKey: 'a' }), 'import');
  const line = t.store.db.prepare('SELECT id, amount_minor, booking_date, value_date, credit_debit, entry_key FROM bank_txn WHERE workspace_id = ?').get(t.workspaceId);
  assert.deepEqual([line.amount_minor, line.booking_date, line.value_date, line.credit_debit, line.entry_key], [40 * 1250, '2026-07-01', '2026-07-01', 'CRDT', 'asr:SYN-B']);
  must(bookBankLine(t.ctx, { bankTxnId: line.id, target: { kind: 'accounts', legs: [{ accountId: t.acc('3000'), amountMinor: 40 * 1250 }] }, idempotencyKey: 'b' }), 'book');
});

test('R5-P3: reused statements keep two workspaces of one store apart', () => {
  const t = world();
  const other = createWorkspace({ store: t.store, clock: t.clock, ids: t.ids }, { name: 'Zweite Test GmbH' }).workspaceId;
  const ctx2 = makeContext(t.store, { workspaceId: other, actor: 'user_1', clock: t.clock, ids: t.ids });
  const bank2 = accountFor(ctx2, t.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").get(other).id);
  const xml = qrBatch(30, 'Sammelgutschrift');
  // One reuse scope around both imports: the harshest sharing a caller could ask for.
  t.store.reusingStatements(() => {
    must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml, idempotencyKey: 'a' }), 'one');
    assert.deepEqual(rows(t.store, other), { n: 0, s: 0 });
    const second = must(importCamt(ctx2, { bankAccountId: bank2, xml, idempotencyKey: 'a' }), 'two');
    assert.deepEqual([second.duplicate, second.txnCount], [false, 30]);
  });
  assert.deepEqual(rows(t.store, t.workspaceId), rows(t.store, other));
  const strangers = t.store.db.prepare('SELECT COUNT(*) AS n FROM bank_txn b JOIN bank_statement s ON s.id = b.statement_id WHERE s.workspace_id <> b.workspace_id').get().n;
  assert.equal(strangers, 0);
});

test('R5-P4: an error in the middle of an import leaves no row and no patched store, and the retry is whole', () => {
  const t = world();
  const { db } = t.store;
  const xml = qrBatch(30, 'Sammelgutschrift');
  db.exec("CREATE TRIGGER probe_halt BEFORE INSERT ON bank_txn WHEN NEW.entry_key = 'asr:SYN-17' BEGIN SELECT RAISE(ABORT, 'halt'); END");
  assert.throws(() => importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml, idempotencyKey: 'a' }), /halt/);
  assert.deepEqual(rows(t.store, t.workspaceId), { n: 0, s: 0 });
  assert.equal(Object.hasOwn(db, 'prepare'), false);
  db.exec('DROP TRIGGER probe_halt; ALTER TABLE bank_txn ADD COLUMN probe_late TEXT');
  assert.equal(must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml, idempotencyKey: 'a' }), 'retry').txnCount, 30);
  assert.deepEqual(rows(t.store, t.workspaceId), { n: 30, s: 30 * 1250 });
});

test('R5-P5: an EBICS day over the cap stops the channel, loses nothing, and the other days import by hand', () => {
  const t = world();
  const bank = mockBank();
  const ctx = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'user_1', clock: t.clock, ids: t.ids, ebicsTransport: bank.port });
  const host = { url: 'https://ebics.example/ebics', hostId: 'EBICSHST', partnerId: 'PARTNER01', userId: 'USER0001' };
  const { connectionId } = must(connectBankChannel(ctx, { host, routeBankAccountIds: [t.bankAccountId], confirm: true, idempotencyKey: 'c-1' }), 'connect');
  const keys = must(connectBankChannel(ctx, { connectionId, confirm: true }), 'fetch');
  must(connectBankChannel(ctx, { connectionId, confirmBankKeys: true, expectedBankKeyHashes: keys.bankKeyHashes, confirm: true }), 'activate');
  const days = chain({ iban, firstSeq: 1, firstDate: '2026-07-01', opening: 100000, days: [[{ minor: -100 }], [{ minor: -200 }], [{ minor: 300 }]] });
  bank.offer(container([days[0].xml]));
  must(syncBankChannel(ctx, { connectionId, idempotencyKey: 's-1' }), 'day 1');
  const x = days[1].xml;
  bank.offer(container([x.replace('</Stmt>', () => `<!--${' '.repeat(CAMT_INPUT_MAX_BYTES + 1 - x.length - 7)}--></Stmt>`), days[2].xml]));
  for (const k of ['s-2', 's-3']) assert.equal(syncBankChannel(ctx, { connectionId, idempotencyKey: k }).error, 'commit_failed', 'offered again, never acknowledged');
  assert.equal(rows(t.store, t.workspaceId).n, 1);
  for (const d of [1, 2]) must(importCamt(ctx, { bankAccountId: t.bankAccountId, xml: days[d].xml, idempotencyKey: `h-${d}` }), `day ${d + 1} by hand`);
  assert.deepEqual(rows(t.store, t.workspaceId).n, 3);
});
