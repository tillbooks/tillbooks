// Critic probes, security fix camt-split (audit S8, D178 bounded parsing), round 3, 22.12.2026.
// Report: docs/planning/critics/sec-camt-critic-r3.md. A probe that shows a defect is a `todo` carrying its finding
// id; it turns green when the defect is fixed, and the todo marker is then removed.
// SYNTHETIC: invented statements on generated IBANs (`syntheticIban`) and the SIX sample IBAN; the padding is
// repeated letters or an XML comment of spaces. Every value invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { syntheticIban, camt053, chain, container, mockBank } from './ebics-support.mjs';
import { setup, secondWorkspace, PLAIN_IBAN } from './support.mjs';
import { parseCamt, hashCamtStatement, CAMT_INPUT_MAX_BYTES } from '../../dist/core/banking/camt.js';
import { createBankAccount, importCamt } from '../../dist/core/banking/index.js';
import { connectBankChannel, syncBankChannel } from '../../dist/core/banking/ebics/index.js';
import { makeContext } from '../../dist/core/context.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const iban = syntheticIban(4733);
const must = (res, label) => {
  assert.equal(res.ok, true, `${label}: ${JSON.stringify(res).slice(0, 300)}`);
  return res;
};

function world() {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, 'Kritik Camt Drei AG');
  const b = handleRest('create_bank_account', { workspaceId, name: 'Geschäftskonto', iban, ledgerAccountId: accId('1020'), idempotencyKey: 'b' }, { ...deps, actor: 'studio' }).body;
  assert.equal(b.ok, true, JSON.stringify(b));
  return { deps, workspaceId, bankAccountId: b.bankAccountId, person: { ...deps, actor: 'studio' } };
}

/**
 * One statement holding ONE batch entry of `k` details of 0.01 (they sum to the entry). `field` names the
 * entry-level element that carries `size` characters: `ntryref` (Ntry/NtryRef), `btch` (NtryDtls/Btch/PmtInfId)
 * or `bktxcd` (the C-level BkTxCd: Domn/Cd and Prtry/Cd; the details carry none, so each row inherits it).
 */
function batch(k, field, size) {
  const big = 'R'.repeat(size);
  const base = camt053({ iban, seq: 1, date: '2026-09-01', opening: 100000, closing: 100000 + k });
  const ntryRef = field === 'ntryref' ? `<NtryRef>${big}</NtryRef>` : '';
  const bk = field === 'bktxcd' ? `<BkTxCd><Domn><Cd>${big}</Cd><Fmly><Cd>RCDT</Cd><SubFmlyCd>AUTT</SubFmlyCd></Fmly></Domn><Prtry><Cd>${big}</Cd><Issr>X</Issr></Prtry></BkTxCd>` : '';
  const btch = field === 'btch' ? `<Btch><PmtInfId>${big}</PmtInfId></Btch>` : '';
  const tx = '<TxDtls><Amt Ccy="CHF">0.01</Amt></TxDtls>';
  const ntry = `<Ntry>${ntryRef}<Amt Ccy="CHF">${(k / 100).toFixed(2)}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-09-01</Dt></BookgDt>${bk}<NtryDtls>${btch}${tx.repeat(k)}</NtryDtls></Ntry>`;
  return base.replace('</Stmt>', `${ntry}</Stmt>`);
}

/** Every stored character of the rows of a workspace that can carry entry-level text. */
function storedChars(w) {
  const db = w.deps.store.db;
  const one = (sql) => db.prepare(sql).get(w.workspaceId).n;
  return (
    one(`SELECT COALESCE(SUM(LENGTH(entry_key) + COALESCE(LENGTH(entry_ref), 0) + COALESCE(LENGTH(btc_domain), 0) + COALESCE(LENGTH(btc_family), 0)
           + COALESCE(LENGTH(btc_sub_family), 0) + COALESCE(LENGTH(batch_pmt_inf_id), 0)), 0) AS n FROM bank_txn WHERE workspace_id = ?`) +
    one(`SELECT COALESCE(SUM(COALESCE(LENGTH(btc_domain), 0) + COALESCE(LENGTH(btc_proprietary), 0) + COALESCE(LENGTH(btc_issuer), 0)
           + COALESCE(LENGTH(remark), 0) + COALESCE(LENGTH(remittance_text), 0) + COALESCE(LENGTH(description), 0)), 0) AS n FROM bank_txn_fact WHERE workspace_id = ?`) +
    one('SELECT COALESCE(SUM(COALESCE(LENGTH(remittance_text), 0)), 0) AS n FROM bank_txn_detail WHERE workspace_id = ?') +
    one('SELECT COALESCE(SUM(LENGTH(content_hash)), 0) AS n FROM bank_statement WHERE workspace_id = ?')
  );
}

// --- What holds --------------------------------------------------------------------------------------------------

// Fix round 4 (F-R4-3): the cap is now the 25 MB the file store takes, so a larger member is not stored: the download
// answers `commit_failed` with a negative receipt, as on develop before the cap, and the bank offers it again.
test('R3-P1: an EBICS member over the cap imports nothing and says so on every sync', () => {
  const t = setup();
  const acc = must(createBankAccount(t.ctx, { name: 'Konto', iban: PLAIN_IBAN, ledgerAccountId: t.acc('1020'), idempotencyKey: 'ba' }), 'ba').bankAccountId;
  const bank = mockBank();
  const ctx = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'user_1', clock: t.clock, ids: t.ids, ebicsTransport: bank.port });
  const host = { url: 'https://ebics.example/ebics', hostId: 'EBICSHST', partnerId: 'PARTNER01', userId: 'USER0001' };
  const c = must(connectBankChannel(ctx, { host, routeBankAccountIds: [acc], confirm: true, idempotencyKey: 'c-1' }), 'connect');
  const keys = must(connectBankChannel(ctx, { connectionId: c.connectionId, confirm: true }), 'fetch');
  must(connectBankChannel(ctx, { connectionId: c.connectionId, confirmBankKeys: true, expectedBankKeyHashes: keys.bankKeyHashes, confirm: true }), 'activate');
  const days = chain({ iban: PLAIN_IBAN.replace(/\s+/g, ''), firstSeq: 1, firstDate: '2026-07-01', opening: 100000, days: [[{ minor: -100 }], [{ minor: -200 }]] });
  must(importCamt(t.ctx, { bankAccountId: acc, xml: days[0].xml, idempotencyKey: 'p-1' }), 'the first day by hand');
  const x = days[1].xml;
  const big = x.replace('</Stmt>', `<!--${' '.repeat(CAMT_INPUT_MAX_BYTES + 4096 - x.length)}--></Stmt>`);
  bank.offer(container([big]));
  for (let i = 1; i <= 3; i += 1) {
    const s = syncBankChannel(ctx, { connectionId: c.connectionId, idempotencyKey: `s-${i}` });
    assert.deepEqual([s.ok, s.error], [false, 'commit_failed'], `sync ${i}`);
    assert.match(s.download.detail, /file_too_large/);
  }
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM bank_statement WHERE workspace_id = ?').get(t.workspaceId).n, 1);
});

test('R3-P2: a genuine large day still imports (6000 entries, 5 MB) and a payroll batch keeps a real-length remark whole', () => {
  const entries = Array.from({ length: 6000 }, (_, i) => ({ minor: (i % 2 === 0 ? 1 : -1) * (1000 + i), text: `Rechnung ${100000 + i} Synthetische Kundschaft ${'Zahlungszweck '.repeat(40)}` }));
  const xml = camt053({ iban, seq: 1, date: '2026-09-01', opening: 10000000, entries });
  assert.ok(xml.length > 5e6 && xml.length < CAMT_INPUT_MAX_BYTES, `${xml.length}`);
  const w = world();
  const r = handleRest('import_camt', { workspaceId: w.workspaceId, bankAccountId: w.bankAccountId, xml, idempotencyKey: 'g' }, w.person).body;
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
  assert.equal(r.txnCount, 6000);
  // A Sammelbuchung whose entry remark is 480 characters (under ISO's Max500Text) keeps it on every row.
  const remark = 'Lohnlauf Dezember Synthetische Test GmbH '.repeat(12).trim();
  const k = 50;
  const base = camt053({ iban, seq: 1, date: '2026-09-01', opening: 100000, closing: 100000 + k });
  const ntry = `<Ntry><Amt Ccy="CHF">${(k / 100).toFixed(2)}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-09-01</Dt></BookgDt><AddtlNtryInf>${remark}</AddtlNtryInf><NtryDtls>${'<TxDtls><Amt Ccy="CHF">0.01</Amt></TxDtls>'.repeat(k)}</NtryDtls></Ntry>`;
  const p = parseCamt(base.replace('</Stmt>', `${ntry}</Stmt>`));
  assert.equal(p.ok, true);
  assert.ok(p.statement.entries.every((e) => e.remittanceText === remark && e.facts.entryInfo === remark));
});

// --- Defects -----------------------------------------------------------------------------------------------------

const F1 = 'F-R3-1: entry-level texts other than AddtlNtryInf are still copied onto every fanned-out row';

test('F-R3-1: Ntry/NtryRef is not stored once per detail of a batch (entry_key, entry_ref, the statement hash)', () => {
  // 200 details under a 100 KB NtryRef (ISO: Max35Text): measured 60 MB stored for a 109 KB file.
  const xml = batch(200, 'ntryref', 100000);
  const w = world();
  must(handleRest('import_camt', { workspaceId: w.workspaceId, bankAccountId: w.bankAccountId, xml, idempotencyKey: 'n' }, w.person).body, 'import');
  const stored = storedChars(w);
  assert.ok(stored < 4 * xml.length, `a ${Math.round(xml.length / 1e3)} KB file stored ${Math.round(stored / 1e6)} MB`);
});

test('F-R3-1: NtryDtls/Btch/PmtInfId is not stored once per detail of a batch', () => {
  const xml = batch(200, 'btch', 100000);
  const w = world();
  must(handleRest('import_camt', { workspaceId: w.workspaceId, bankAccountId: w.bankAccountId, xml, idempotencyKey: 'p' }, w.person).body, 'import');
  const stored = storedChars(w);
  assert.ok(stored < 4 * xml.length, `a ${Math.round(xml.length / 1e3)} KB file stored ${Math.round(stored / 1e6)} MB`);
});

test('F-R3-1: the C-level BkTxCd is not stored once per detail of a batch (bank_txn and bank_txn_fact)', () => {
  const xml = batch(200, 'bktxcd', 50000);
  const w = world();
  must(handleRest('import_camt', { workspaceId: w.workspaceId, bankAccountId: w.bankAccountId, xml, idempotencyKey: 'k' }, w.person).body, 'import');
  const stored = storedChars(w);
  assert.ok(stored < 4 * xml.length, `a ${Math.round(xml.length / 1e3)} KB file stored ${Math.round(stored / 1e6)} MB`);
});

test('F-R3-1: the statement hash an import builds grows with the input, not with details times the entry (memory)', () => {
  // hashCamtStatement joins every row's entryKey, dates and PmtInfId into one flat string, kept as content_hash.
  // Measured outside the suite: 400 details under a 1 MB NtryRef (a 1.02 MB file) abort a 768 MB heap in
  // import_camt; the same with a 1 MB Btch/PmtInfId. Here 200 details under 100 KB: a 20 MB string.
  for (const field of ['ntryref', 'btch']) {
    const xml = batch(200, field, 100000);
    const p = parseCamt(xml);
    assert.equal(p.ok, true);
    const h = hashCamtStatement(p.statement);
    assert.ok(h.length < 4 * xml.length, `${field}: a ${Math.round(xml.length / 1e3)} KB file hashes to ${Math.round(h.length / 1e6)} M characters`);
  }
});

test('F-R3-2: a managed-channel file over the cap is not stored again and logged again on every sync', () => {
  const t = setup();
  let consent = 'pending';
  let queue = [];
  const port = {
    beginConsent: () => ({ ok: true, consentUrl: 'https://bank.example/consent/1', consentRef: 'cref-1' }),
    getConsentState: () => ({ ok: true, state: consent, scopes: ['ais'] }),
    fetchQueued: () => ({ ok: true, files: queue }),
    acknowledge: (req) => {
      queue = queue.filter((f) => !req.queueIds.includes(f.queueId));
      return { ok: true };
    },
    submitPayment: () => ({ ok: true }),
    getDeliveryLog: () => ({ ok: true, entries: [] }),
  };
  const ctx = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'user_1', clock: t.clock, ids: t.ids, managedChannel: port });
  const acc = must(createBankAccount(ctx, { name: 'Konto', iban: PLAIN_IBAN, ledgerAccountId: t.acc('1020'), idempotencyKey: 'ba' }), 'ba').bankAccountId;
  const c = must(connectBankChannel(ctx, { channelKind: 'managed_blink', bankRef: 'blink:UBS-CH', scopes: ['ais'], routeBankAccountIds: [acc], confirm: true, idempotencyKey: 'c1' }), 'connect');
  consent = 'granted';
  must(connectBankChannel(ctx, { channelKind: 'managed_blink', connectionId: c.connectionId, confirm: true, idempotencyKey: 'c2' }), 'advance');
  const x = camt053({ iban: PLAIN_IBAN.replace(/\s+/g, ''), seq: 1, date: '2026-07-01', opening: 100000, entries: [{ minor: 100 }] });
  const big = x.replace('</Stmt>', `<!--${' '.repeat(CAMT_INPUT_MAX_BYTES + 4096 - x.length)}--></Stmt>`);
  queue = [{ queueId: 'q1', msgName: 'camt.053.001.08', contentBase64: Buffer.from(big).toString('base64') }];
  const n = (table) => t.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(t.workspaceId).n;
  // §H-TENANT (critic r5 F-R5-7): the same refusal in the log of another workspace is not this one's: it is logged here once.
  const other = secondWorkspace(t).workspaceId;
  t.store.db.prepare(`INSERT INTO managed_order_log (id, workspace_id, connection_id, order_ref, direction, kind, payload_sha256, status, bank_reason, occurred_at)
    VALUES ('other', ?, ?, 'x', 'download', 'statements', ?, 'failed', 'camt_too_large', '2026-07-01')`).run(other, c.connectionId, createHash('sha256').update(queue[0].contentBase64).digest('hex'));
  const refused = () => t.store.db.prepare("SELECT COUNT(*) AS n FROM managed_order_log WHERE workspace_id = ? AND bank_reason = 'camt_too_large'").get(t.workspaceId).n;
  const counts = [];
  for (let i = 1; i <= 3; i += 1) {
    const s = must(syncBankChannel(ctx, { connectionId: c.connectionId, idempotencyKey: `s${i}` }), `sync ${i}`);
    assert.equal(s.files[0].importReason, 'camt_too_large');
    counts.push([n('managed_order_log'), n('stored_file')]);
  }
  // Measured: order-log rows 2, 3, 4 and stored files 1, 2, 3: one more of each per sync, forever.
  assert.equal(refused(), 1);
  assert.deepEqual(counts[2], counts[0], `rows per sync: ${JSON.stringify(counts)}`);
});

test('F-R3-3: the Studio words camt_too_large on the channel panel and in the gap repair, not as a generic retry', () => {
  const read = (p) => readFileSync(new URL(`../../app/src/surfaces/${p}`, import.meta.url), 'utf8');
  // The channel panel's waiting statement: FEED_KEYS has no entry, so it reads channel.error.generic.
  assert.match(read('BankAccounts/EbicsChannelPanel.tsx'), /camt_too_large/);
  // The gap repair dialog (import_camt_files refuses the call): no gapRepair.error.camt_too_large, so it reads
  // gapRepair.error.generic ("try again"), which a second try cannot fix.
  const de = JSON.parse(read('Bank/messages.de-CH.json'));
  assert.equal(typeof de.gapRepair?.error?.camt_too_large, 'string');
});
