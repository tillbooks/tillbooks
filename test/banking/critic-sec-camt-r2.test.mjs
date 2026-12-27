// Critic probes, security fix camt-split (audit S8, D178 bounded parsing), round 2, 22.12.2026.
// Report: docs/planning/critics/sec-camt-critic-r2.md. A probe that shows a defect is a `todo` carrying its finding
// id; it turns green when the defect is fixed, and the todo marker is then removed.
// SYNTHETIC: invented statements on generated IBANs (`syntheticIban`); the padding is spaces, an XML comment or an
// invented remark. Every value invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { readFileSync } from 'node:fs';
import v8 from 'node:v8';
import vm from 'node:vm';

import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

import { syntheticIban, camt053 } from './ebics-support.mjs';
import { parseCamt, CAMT_SPLIT_MAX_CHARS } from '../../dist/core/banking/camt.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const iban = syntheticIban(4712);
const stmtOf = (x) => x.slice(x.indexOf('<Stmt>'), x.indexOf('</Stmt>') + '</Stmt>'.length);
const dayOf = (i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc');

function world() {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, 'Kritik Camt Zwei AG');
  const b = handleRest('create_bank_account', { workspaceId, name: 'Geschäftskonto', iban, ledgerAccountId: accId('1020'), idempotencyKey: 'b' }, { ...deps, actor: 'studio' }).body;
  assert.equal(b.ok, true, JSON.stringify(b));
  return { deps, workspaceId, bankAccountId: b.bankAccountId, person: { ...deps, actor: 'studio' }, agent: { ...deps, actor: 'agent' } };
}

/** One statement holding ONE batch entry of `k` details of 0.01 (they sum to the entry), `clevel` in the entry's C-level. */
function batch(k, clevel, txExtra = '') {
  const base = camt053({ iban, seq: 1, date: '2026-09-01', opening: 100000, closing: 100000 + k });
  const tx = `<TxDtls><Amt Ccy="CHF">0.01</Amt>${txExtra}</TxDtls>`;
  const ntry = `<Ntry><Amt Ccy="CHF">${(k / 100).toFixed(2)}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-09-01</Dt></BookgDt>${clevel}<NtryDtls>${tx.repeat(k)}</NtryDtls></Ntry>`;
  return base.replace('</Stmt>', `${ntry}</Stmt>`);
}

const ms = (fn) => {
  const t = process.hrtime.bigint();
  const r = fn();
  return { r, ms: Number(process.hrtime.bigint() - t) / 1e6 };
};

// --- What holds --------------------------------------------------------------------------------------------------

test('R2-P1: a genuine year of daily statements in ONE file imports through import_camt_files', () => {
  const days = Array.from({ length: 365 }, (_, i) => camt053({ iban, seq: i + 1, date: dayOf(i), opening: 100000 + i * 100, entries: [{ minor: 100, text: `Tag ${i + 1}` }] }));
  const first = days[0];
  const xml = first.slice(0, first.indexOf('<Stmt>')) + ' '.repeat(4096) + days.map(stmtOf).join('') + first.slice(first.indexOf('</Stmt>') + '</Stmt>'.length);
  const w = world();
  const { r, ms: took } = ms(() => handleRest('import_camt_files', { workspaceId: w.workspaceId, bankAccountId: w.bankAccountId, files: [{ name: 'jahr.xml', xml }], idempotencyKey: 'y' }, w.person).body);
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
  assert.equal(r.imported, 365, JSON.stringify(r.statements.filter((s) => s.outcome !== 'imported').slice(0, 3)));
  assert.ok(took < 60000, `a year took ${Math.round(took)} ms`);
});

test('R2-P2: a real-size batch call (100 one-day files, one collective booking of 2000 details) imports', () => {
  const files = Array.from({ length: 100 }, (_, i) => ({ name: `tag-${i + 1}.xml`, xml: camt053({ iban, seq: i + 1, date: dayOf(i), opening: 100000 + i * 100, entries: [{ minor: 100 }] }) }));
  const w = world();
  const r = handleRest('import_camt_files', { workspaceId: w.workspaceId, bankAccountId: w.bankAccountId, files, idempotencyKey: 'h' }, w.person).body;
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
  assert.equal(r.imported, 100);
  // A Sammelbuchung of 2000 lines (a payroll-size run), each with its own remittance and an entry-level remark.
  const big = batch(2000, '<AddtlNtryInf>Sammelauftrag Lohn</AddtlNtryInf>', '<RmtInf><Ustrd>Lohn</Ustrd></RmtInf>');
  const w2 = world();
  const r2 = handleRest('import_camt', { workspaceId: w2.workspaceId, bankAccountId: w2.bankAccountId, xml: big, idempotencyKey: 'b' }, w2.person).body;
  assert.equal(r2.ok, true, JSON.stringify(r2).slice(0, 300));
  assert.equal(r2.txnCount, 2000);
});

test('R2-P3: over stdio MCP one message is at most 10 MiB, so a call cannot carry 100 files of 10 MiB', async () => {
  // The SDK's ReadBuffer refuses a buffer over STDIO_DEFAULT_MAX_BUFFER_SIZE (10 MiB) and closes the transport;
  // src/api/mcp.ts constructs the transport without a maxBufferSize, so the default holds. The REST twins cap a
  // body at 48 MiB (MAX_BODY_BYTES), MCP over HTTP at 4 MiB (mcp-http.ts MAX_MESSAGE_BODY_BYTES). The per-call total is therefore bounded by every transport.
  assert.doesNotMatch(readFileSync(new URL('../../src/api/mcp.ts', import.meta.url), 'utf8'), /maxBufferSize/);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const t = new StdioServerTransport(stdin, stdout);
  const errors = [];
  t.onerror = (e) => errors.push(String(e?.message ?? e));
  let closed = false;
  t.onclose = () => {
    closed = true;
  };
  await t.start();
  stdin.write(Buffer.alloc(6 * 1024 * 1024, 0x20));
  stdin.write(Buffer.alloc(6 * 1024 * 1024, 0x20));
  await new Promise((r) => setImmediate(r));
  assert.ok(errors.some((m) => /exceeded maximum size/.test(m)), JSON.stringify(errors));
  assert.equal(closed, true);
});

test('R2-P4: the entry memo answers per entry: equal text, a different entry after it, a parse between two parses', () => {
  const ent = (info, k) =>
    `<Ntry><Amt Ccy="CHF">${(k / 100).toFixed(2)}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-09-01</Dt></BookgDt>${info === null ? '' : `<AddtlNtryInf>${info}</AddtlNtryInf>`}<NtryDtls>${'<TxDtls><Amt Ccy="CHF">0.01</Amt></TxDtls>'.repeat(k)}</NtryDtls></Ntry>`;
  const stmt = (entries, total) => camt053({ iban, seq: 1, date: '2026-09-01', opening: 100000, closing: 100000 + total }).replace('</Stmt>', `${entries}</Stmt>`);
  // Two entries with EQUAL text (same content, different string objects), then one without a remark, then a fourth
  // with another remark: each row reads its own entry.
  const xml = stmt(ent('Alpha', 2) + ent('Alpha', 2) + ent(null, 2) + ent('Beta &amp; Co', 2), 8);
  const a = parseCamt(xml);
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.deepEqual(
    a.statement.entries.map((e) => [e.remittanceText, e.facts.entryInfo]),
    [['Alpha', 'Alpha'], ['Alpha', 'Alpha'], ['Alpha', 'Alpha'], ['Alpha', 'Alpha'], [null, null], [null, null], ['Beta & Co', 'Beta & Co'], ['Beta & Co', 'Beta & Co']],
  );
  // Interleaved parses: a parse of another statement between two parses of the same one changes nothing.
  const other = parseCamt(stmt(ent('Gamma', 2), 2));
  assert.equal(other.statement.entries[0].remittanceText, 'Gamma');
  const again = parseCamt(xml);
  assert.deepEqual(again.statement.entries.map((e) => e.remittanceText), a.statement.entries.map((e) => e.remittanceText));
  // The same entry text as the LAST entry of the previous parse, now as the first one: still its own answer.
  const tail = parseCamt(stmt(ent('Beta &amp; Co', 2) + ent(null, 2), 4));
  assert.deepEqual(tail.statement.entries.map((e) => e.remittanceText), ['Beta & Co', 'Beta & Co', null, null]);
});

test('R2-P5: the split budget is one per call even for files that split into many small statements', () => {
  // 40 files, each 300 statements under a 4 KB envelope: 40 x 1.2 M = 49 M envelope characters, over the budget.
  const one = camt053({ iban, seq: 1, date: '2026-09-01', opening: 100000 });
  const head = one.slice(0, one.indexOf('<Stmt>')) + ' '.repeat(4096);
  const tail = one.slice(one.indexOf('</Stmt>') + '</Stmt>'.length);
  const files = Array.from({ length: 40 }, (_, f) => ({
    name: `f${f}.xml`,
    xml: head + Array.from({ length: 300 }, (_, i) => stmtOf(camt053({ iban, seq: f * 300 + i + 1, date: '2026-09-01', opening: 100000 }))).join('') + tail,
  }));
  const w = world();
  const r = handleRest('import_camt_files', { workspaceId: w.workspaceId, bankAccountId: w.bankAccountId, files, idempotencyKey: 's' }, w.person).body;
  assert.equal(r.ok, false);
  assert.equal(r.error, 'camt_split_refused');
  assert.ok(r.envelopeChars > CAMT_SPLIT_MAX_CHARS);
});

// --- Defects -----------------------------------------------------------------------------------------------------

test('F-R2-1: the C-level reads of factsOfRow run once per entry, not once per TxDtls (CPU)', () => {
  // A 500 KB XML comment in the entry's C-level (legal anywhere in XML), 4000 details of 42 bytes. Read once per entry,
  // the comment adds a few milliseconds; read once per detail it adds 4000 scans of 500 KB (about 2 GB, seconds).
  // Fix round (author of the fix, r2 F-R2-1): the first form compared 1000 with 4000 details, but the per-detail work
  // itself grows fourfold, so the ratio could not tell a linear parse from a quadratic one; this measures the
  // comment's own cost, best of three against the same batch without it.
  const clevel = `<!--${'<x'.repeat(250000)}-->`;
  const withComment = batch(4000, clevel);
  const plain = batch(4000, '');
  const best = (xml) => {
    parseCamt(xml);
    let min = Infinity;
    for (let i = 0; i < 3; i += 1) min = Math.min(min, ms(() => parseCamt(xml)).ms);
    return min;
  };
  assert.equal(parseCamt(withComment).ok, true);
  const added = best(withComment) - best(plain);
  assert.ok(added < 250, `a 500 KB C-level added ${added.toFixed(0)} ms to 4000 details`);
});

test('F-R2-1: a batch entry with an entity in its AddtlNtryInf holds ONE decoded remark, not one per detail (memory)', () => {
  // 200 details under a 500 KB remark spelled with &amp;: every detail decodes its own copy. Measured outside the
  // suite: 1500 details under a 1 MB remark (a 1.06 MB file) abort a 768 MB heap in parseCamt.
  const xml = batch(200, `<AddtlNtryInf>${'Sammel &amp; '.repeat(38000)}</AddtlNtryInf>`);
  gc();
  const before = process.memoryUsage().heapUsed;
  const r = parseCamt(xml);
  gc();
  const held = process.memoryUsage().heapUsed - before;
  assert.equal(r.ok, true);
  // REBUILD (r3, the fan-out budget): a remark 200 rows would each inherit outweighs the details, so the batch is ONE
  // line of the entry amount (the A39 L7 (b) line), and the remark is held once.
  assert.equal(r.statement.entries.length, 1);
  assert.ok(held < 20 * xml.length, `the parse result holds ${Math.round(held / 1e6)} MB for a ${Math.round(xml.length / 1e3)} KB file`);
});

test('F-R2-1: the agent pre-draft check of import_bank_statement is not held by a per-detail C-level scan', () => {
  const xml = batch(4000, `<!--${'<x'.repeat(500000)}-->`);
  const w = world();
  const { r, ms: took } = ms(() => handleRest('import_bank_statement', { workspaceId: w.workspaceId, bankAccountId: w.bankAccountId, content: xml, idempotencyKey: 'a' }, w.agent).body);
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 200));
  assert.ok(took < 1500, `the pre-draft check of a ${Math.round(xml.length / 1e3)} KB file took ${Math.round(took)} ms`);
});

test('F-R2-2: an entry-level remark is not stored once per detail of a batch (disk amplification)', () => {
  const xml = batch(200, `<AddtlNtryInf>${'Sammelbuchung '.repeat(7000)}</AddtlNtryInf>`);
  const w = world();
  const r = handleRest('import_camt', { workspaceId: w.workspaceId, bankAccountId: w.bankAccountId, xml, idempotencyKey: 'd' }, w.person).body;
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 200));
  const db = w.deps.store.db;
  const remark = db.prepare('SELECT COALESCE(SUM(LENGTH(remark)), 0) AS n FROM bank_txn_fact WHERE workspace_id = ?').get(w.workspaceId).n;
  const remit = db.prepare('SELECT COALESCE(SUM(LENGTH(remittance_text)), 0) AS n FROM bank_txn_detail WHERE workspace_id = ?').get(w.workspaceId).n;
  assert.ok(remark + remit < 4 * xml.length, `a ${Math.round(xml.length / 1e3)} KB file stored ${Math.round((remark + remit) / 1e6)} MB of remark text`);
});
