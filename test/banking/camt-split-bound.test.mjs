// Security audit 12.2026 (finding camt-split, docs/security/2026-12-audit.md, D178 bounded parsing): splitCamt053
// repeats the envelope in every part, so a crafted file under the input cap (a padded envelope and many tiny
// <Stmt>) grew to hundreds of GB and aborted the process from the agent's pre-draft check. The split is now bounded
// before its parts are built.
// SYNTHETIC: invented statements on generated IBANs (`syntheticIban`); the padding is spaces.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { syntheticIban, camt053 } from './ebics-support.mjs';
import { splitCamt053, parseCamt, CAMT_SPLIT_MAX_CHARS } from '../../dist/core/banking/camt.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const iban = syntheticIban(4242);
const stmtOf = (x) => x.slice(x.indexOf('<Stmt>'), x.indexOf('</Stmt>') + '</Stmt>'.length);

/** A message of `n` statements whose envelope carries `padChars` of padding before the first one. */
function crafted(n, padChars) {
  const one = camt053({ iban, seq: 1, date: '2026-09-01', opening: 100000 });
  const at = one.indexOf('<Stmt>');
  const end = one.indexOf('</Stmt>') + '</Stmt>'.length;
  const stmts = Array.from({ length: n }, (_, i) => stmtOf(camt053({ iban, seq: i + 1, date: '2026-09-01', opening: 100000 }))).join('');
  return one.slice(0, at) + ' '.repeat(padChars) + stmts + one.slice(end);
}

test('a padded envelope repeated over many statements is refused before the parts are built', () => {
  const xml = crafted(60, 1_000_000); // 60 copies of a 1 MB envelope: 60 MB of parts, past the bound
  assert.ok(xml.length < 10 * 1024 * 1024, 'within the statement input cap');
  const before = process.memoryUsage().heapUsed;
  const r = splitCamt053(xml);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'camt_split_refused');
  assert.equal(r.reason, 'too_large');
  assert.equal(r.parts, 60);
  assert.equal(r.maxChars, CAMT_SPLIT_MAX_CHARS);
  assert.ok(process.memoryUsage().heapUsed - before < 50 * 1024 * 1024, 'no part was materialised');
});

test('a genuine multi-day file still splits', () => {
  const days = [1, 2, 3].map((d) => camt053({ iban, seq: 100 + d, date: `2026-09-0${d}`, opening: 100000 }));
  const first = days[0];
  const at = first.indexOf('</Stmt>') + '</Stmt>'.length;
  const xml = first.slice(0, at) + days.slice(1).map(stmtOf).join('') + first.slice(at);
  const r = splitCamt053(xml);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.parts.length, 3);
});

test('the agent seat\'s crafted import is refused at its pre-draft check, nothing drafted', () => {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, 'Camt Schranke AG');
  const bank = handleRest('create_bank_account', { workspaceId, name: 'Geschäftskonto', iban, ledgerAccountId: accId('1020'), idempotencyKey: 'b' }, { ...deps, actor: 'studio' }).body;
  assert.equal(bank.ok, true, JSON.stringify(bank));
  const r = handleRest('import_bank_statement', { workspaceId, bankAccountId: bank.bankAccountId, content: crafted(60, 1_000_000), format: 'camt', idempotencyKey: 'c' }, { ...deps, actor: 'agent' }).body;
  assert.equal(r.ok, false, JSON.stringify(r).slice(0, 300));
  assert.equal(r.error, 'camt_split_refused');
  assert.equal(deps.store.db.prepare("SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ? AND action_tool = 'import_bank_statement'").get(workspaceId).n, 0);
});

test('the fan-out budget: a real batch keeps every row whole, an entry whose inherited part outweighs its details is one line (r3)', () => {
  const iban = syntheticIban(4343);
  const detail = (i) =>
    `<TxDtls><Refs><EndToEndId>E2E-${i}</EndToEndId></Refs><Amt Ccy="CHF">0.01</Amt><RltdPties><Dbtr><Pty><Nm>Kundin ${i}</Nm></Pty></Dbtr></RltdPties><RmtInf><Ustrd>Rechnung ${i}</Ustrd></RmtInf></TxDtls>`;
  const entry = (details, remark) =>
    `<Ntry><NtryRef>SAMMEL-1</NtryRef><Amt Ccy="CHF">${(details / 100).toFixed(2)}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-09-01</Dt></BookgDt>` +
    `<NtryDtls>${Array.from({ length: details }, (_, i) => detail(i)).join('')}</NtryDtls><AddtlNtryInf>${remark}</AddtlNtryInf></Ntry>`;
  const statement = (ntry, details) => camt053({ iban, seq: 1, date: '2026-09-01', opening: 100000, closing: 100000 + details }).replace('</Stmt>', `${ntry}</Stmt>`);

  // A collective booking with a long remark: every row, its own payer and the remark whole (nothing is cut).
  const remark = 'Sammelgutschrift Lieferungen September '.repeat(12).trim();
  const real = parseCamt(statement(entry(40, remark), 40));
  assert.equal(real.ok, true, JSON.stringify(real).slice(0, 300));
  assert.equal(real.statement.entries.length, 40);
  assert.ok(real.statement.entries.every((row) => row.facts.entryInfo === remark));
  assert.equal(real.statement.entries[7].payerName, 'Kundin 7');

  // The same 40 payments under an inherited part far larger than all of them: one line of the entry amount.
  const heavy = parseCamt(statement(entry(40, 'x'.repeat(200_000)), 40));
  assert.equal(heavy.ok, true, JSON.stringify(heavy).slice(0, 300));
  assert.equal(heavy.statement.entries.length, 1);
  assert.equal(heavy.statement.entries[0].amountMinor, 40);
  assert.equal(heavy.statement.batchesKeptWhole, 1);
});
