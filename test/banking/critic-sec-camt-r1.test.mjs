// Critic probes, security fix camt-split (audit S8, D178 bounded parsing), round 1, 22.12.2026.
// Report: docs/planning/critics/sec-camt-vite-critic-r1.md. A probe that shows a defect is a `todo` carrying its
// finding id; it turns green when the defect is fixed, and the todo marker is then removed.
// SYNTHETIC: invented statements on generated IBANs (`syntheticIban`); the padding is spaces.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { syntheticIban, camt053 } from './ebics-support.mjs';
import { CAMT_INPUT_MAX_BYTES, splitCamt053, parseCamt, CAMT_SPLIT_MAX_CHARS } from '../../dist/core/banking/camt.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const iban = syntheticIban(4711);
const stmtOf = (x) => x.slice(x.indexOf('<Stmt>'), x.indexOf('</Stmt>') + '</Stmt>'.length);

/** `n` day-end statements (numbers `base + 1` on) under one envelope padded with `padChars` spaces. */
function multi(n, padChars, base = 0) {
  const one = camt053({ iban, seq: base + 1, date: '2026-09-01', opening: 100000 });
  const at = one.indexOf('<Stmt>');
  const end = one.indexOf('</Stmt>') + '</Stmt>'.length;
  const stmts = Array.from({ length: n }, (_, i) => stmtOf(camt053({ iban, seq: base + i + 1, date: '2026-09-01', opening: 100000 }))).join('');
  return one.slice(0, at) + ' '.repeat(padChars) + stmts + one.slice(end);
}

function bank(deps, workspaceId, accId) {
  const b = handleRest('create_bank_account', { workspaceId, name: 'Geschäftskonto', iban, ledgerAccountId: accId('1020'), idempotencyKey: 'b' }, { ...deps, actor: 'studio' }).body;
  assert.equal(b.ok, true, JSON.stringify(b));
  return b.bankAccountId;
}

test('P1: a genuine year of daily statements under a 4 KB envelope still splits', () => {
  const days = Array.from({ length: 365 }, (_, i) => {
    const d = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
    return camt053({ iban, seq: i + 1, date: d, opening: 100000 });
  });
  const first = days[0];
  const at = first.indexOf('<Stmt>');
  const xml = first.slice(0, at) + ' '.repeat(4096) + days.map(stmtOf).join('') + first.slice(first.indexOf('</Stmt>') + '</Stmt>'.length);
  const r = splitCamt053(xml);
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
  assert.equal(r.parts.length, 365);
});

test('P2: the bound counts the tail too, also when the unclosed-prefix path stops the scan early', () => {
  // Nine unclosed prefixes stop the scan after the first two statements, so every later statement lands in
  // the tail that each part repeats. The bound must still see that tail.
  const head = multi(2, 0);
  const at = head.lastIndexOf('</Stmt>') + '</Stmt>'.length;
  const unclosed = Array.from({ length: 9 }, (_, i) => `<q${i}:Stmt>`).join('');
  const xml = head.slice(0, at) + unclosed + ' '.repeat(CAMT_SPLIT_MAX_CHARS / 2 + 1024) + head.slice(at);
  assert.ok(xml.length < 25 * 1024 * 1024);
  const r = splitCamt053(xml);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'too_large');
});

test('P3: a statement exactly at the bound splits, one envelope character more is refused', () => {
  const n = 64;
  const probe = multi(n, 0);
  const envelope = probe.indexOf('<Stmt>') + (probe.length - (probe.lastIndexOf('</Stmt>') + '</Stmt>'.length));
  const pad = Math.floor(CAMT_SPLIT_MAX_CHARS / n) - envelope;
  assert.equal(splitCamt053(multi(n, pad)).ok, true);
  const over = splitCamt053(multi(n, pad + 1));
  assert.equal(over.ok, false);
  assert.equal(over.reason, 'too_large');
});

test('F-A1: import_camt_files bounds the envelope copies across ALL its files, not per file', () => {
  // Two files, each 25 MiB of envelope copies (under the per-file bound), 50 MiB together. Measured: 100 such
  // files (32 MB, under the 48 MiB HTTP body cap) abort a 512 MB heap; an agent drafts them without any check
  // and the person's approval runs them.
  const n = 150;
  const pad = Math.floor((25 * 1024 * 1024) / n);
  const files = [0, 1].map((k) => ({ name: `f${k}.xml`, xml: multi(n, pad + k, k * n) }));
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, 'Kritik Camt AG');
  const bankAccountId = bank(deps, workspaceId, accId);
  const r = handleRest('import_camt_files', { workspaceId, bankAccountId, files, idempotencyKey: 'f' }, { ...deps, actor: 'studio' }).body;
  const refused = r.ok === false || (Array.isArray(r.statements) && r.statements.some((s) => s.reason === 'too_large'));
  assert.ok(refused, 'the call is refused too_large before any part is built');
  assert.equal(r.imported ?? 0, 0);
});

test('F-A2: import_camt_files takes no file larger than the statement input cap', () => {
  const one = camt053({ iban, seq: 1, date: '2026-09-01', opening: 100000 });
  const at = one.indexOf('<Stmt>');
  const big = one.slice(0, at) + ' '.repeat(CAMT_INPUT_MAX_BYTES + 1) + one.slice(at);
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, 'Kritik Camt AG');
  const bankAccountId = bank(deps, workspaceId, accId);
  const r = handleRest('import_camt_files', { workspaceId, bankAccountId, files: [{ name: 'big.xml', xml: big }], idempotencyKey: 'g' }, { ...deps, actor: 'studio' }).body;
  assert.equal(r.ok, false, JSON.stringify(r).slice(0, 200));
  assert.equal(r.error, 'camt_too_large'); // named by the r2 fix (F-R2-3), was invalid_input
});

test('F-A3: a batch entry fans out in linear time (no rescan of the whole Ntry per TxDtls)', () => {
  const batch = (k) => {
    const base = camt053({ iban, seq: 1, date: '2026-09-01', opening: 100000, closing: 100000 + k });
    const ntry = `<Ntry><Amt Ccy="CHF">${(k / 100).toFixed(2)}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-09-01</Dt></BookgDt><NtryDtls>${'<TxDtls><Amt Ccy="CHF">0.01</Amt></TxDtls>'.repeat(k)}</NtryDtls></Ntry>`;
    return base.replace('</Stmt>', `${ntry}</Stmt>`);
  };
  const time = (xml) => {
    const t = process.hrtime.bigint();
    const r = parseCamt(xml);
    assert.equal(r.ok, true);
    return Number(process.hrtime.bigint() - t) / 1e6;
  };
  const small = batch(4000);
  const large = batch(16000);
  time(small); // warm up
  const ratio = time(large) / Math.max(time(small), 1);
  // Four times the input: linear is about 4, the quadratic rescan about 16.
  assert.ok(ratio < 8, `16000 TxDtls took ${ratio.toFixed(1)} times 4000 TxDtls`);
});
