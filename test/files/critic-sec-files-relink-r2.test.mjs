// Critic r2 probes for the files-relink fix (94b3cfaec + d61ec88ca). SYNTHETIC: an invented book, an invented
// employee, the published SIX sample IBAN CH9300762011623852957.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { installEgressProbe } from '../mail/egress-probe.mjs';

installEgressProbe();
const { registerRuntime, CORPUS_FLOOR } = await import('../../dist/core/voice/index.js');
const { tempStoreDir, makeMaildirStore } = await import('../mail/fixtures.mjs');
const { stubAdapter, stubManifest, outboundCorpus } = await import('../voice/fixtures.mjs');

const call = (deps, verb, input) => JSON.parse(callTool(deps, verb, input).content[0].text);
const rest = (deps, verb, input) => {
  const r = handleRest(verb, input, deps);
  return r.body ?? r;
};
let n = 0;
const key = (p) => `${p}-${++n}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
}
const studioOf = (deps) => ({ ...deps, actor: 'studio' });
const agentOf = (deps) => ({ ...deps, actor: 'agent' });
const memberOf = (deps, who) => ({ ...deps, actor: who.actor, subject: who.subject, identitySource: 'served_subject' });

function seat(deps, workspaceId, email, role) {
  const inv = must(call(studioOf(deps), 'invite_member', { workspaceId, email, role, idempotencyKey: key('inv') }), 'invite');
  const id = resolveServedActor(deps.store, email);
  must(call({ ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, 'accept_invite', { token: inv.token }), 'accept');
  const after = resolveServedActor(deps.store, email);
  return { actor: after.actor, subject: after.subject };
}
function makeIban(iid, account) {
  const bban = `${iid}${account}`;
  const numeric = `${bban}CH00`.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rem = 0;
  for (const d of numeric) rem = (rem * 10 + Number(d)) % 97;
  return `CH${String(98 - rem).padStart(2, '0')}${bban}`;
}
function ahv(body9) {
  const d = `756${body9}`;
  let s = 0;
  for (let i = 0; i < 12; i += 1) s += Number(d[i]) * (i % 2 === 0 ? 1 : 3);
  const all = `${d}${(10 - (s % 10)) % 10}`;
  return `${all.slice(0, 3)}.${all.slice(3, 7)}.${all.slice(7, 11)}.${all.slice(11)}`;
}
const EMP_IBAN = 'CH9300762011623852957';

function payrollBook(deps = freshDeps()) {
  const { workspaceId, accId } = mintWorkspace(deps, 'Zweitkritik Muster AG');
  const studio = studioOf(deps);
  const bk = memberOf(deps, seat(deps, workspaceId, 'buchhaltung@zweit.example', 'bookkeeper'));
  must(call(studio, 'settings_set', { workspaceId, key: 'payroll.pay_net', value: 'on', idempotencyKey: key('s') }), 'pay_net');
  const bank = must(call(studio, 'create_bank_account', { workspaceId, name: 'Lohnkonto', iban: makeIban('00762', '000000333333'), ledgerAccountId: accId('1020'), idempotencyKey: key('b') }), 'bank');
  const emp = must(call(studio, 'hr_employee_upsert', { workspaceId, employee: { firstName: 'Erfunden', lastName: 'Zweitperson', employmentPct: 100, startsOn: '2026-01-01', ahvNr: ahv('246813579') }, idempotencyKey: key('e') }), 'employee');
  must(call(studio, 'payroll_payout_profile_set', { workspaceId, employeeId: emp.employeeId, iban: EMP_IBAN, idempotencyKey: key('p') }), 'payout profile');
  const run = must(call(studio, 'payroll_net_pay', { workspaceId, runMonth: '2026-11', bankAccountId: bank.bankAccountId, lines: [{ employeeId: emp.employeeId, netMinor: 543210 }], confirm: true, idempotencyKey: key('r') }), 'net pay');
  const vendor = must(call(studio, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Erfundener Lieferant', idempotencyKey: key('c') }), 'vendor');
  const vendorId = vendor.contactId ?? vendor.id ?? vendor.contact?.id;
  return { deps, workspaceId, accId, studio, bk, run, vendorId };
}
const rowsBySha = (deps, workspaceId, fileId) =>
  deps.store.db
    .prepare('SELECT id, entity_kind AS kind FROM stored_file WHERE workspace_id = ? AND sha256 = (SELECT sha256 FROM stored_file WHERE workspace_id = ? AND id = ?) ORDER BY rowid')
    .all(workspaceId, workspaceId, fileId);
const drafts = (deps, workspaceId, tool) =>
  deps.store.db.prepare('SELECT id, status FROM agent_action WHERE workspace_id = ? AND action_tool = ?').all(workspaceId, tool);

function seatKind(deps, workspaceId, email, role, kind) {
  const inv = must(call(studioOf(deps), 'invite_member', { workspaceId, email, role, kind, idempotencyKey: key('inv') }), 'invite');
  const id = resolveServedActor(deps.store, email);
  must(call({ ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, 'accept_invite', { token: inv.token }), 'accept');
  const after = resolveServedActor(deps.store, email);
  return { actor: after.actor, subject: after.subject };
}

function voiceBook() {
  registerRuntime(stubAdapter(), stubManifest());
  const b = payrollBook();
  const { workspaceId, studio } = b;
  const root = tempStoreDir('till-r2-voice-');
  makeMaildirStore(root, outboundCorpus(CORPUS_FLOOR + 1));
  const acc = must(call(studio, 'mail_connect', { workspaceId, adapter: 'thunderbird', storePath: root, address: 'praxis@example.ch', idempotencyKey: key('mc') }), 'mail');
  must(call(studio, 'mail_reindex', { workspaceId, accountId: acc.accountId, idempotencyKey: key('mr') }), 'reindex');
  must(call(studio, 'runtime_select', { workspaceId, modelRef: 'stub-4b-q4', source: 'catalog', idempotencyKey: key('rs') }), 'runtime');
  return { ...b, accountId: acc.accountId };
}

const IBAN_IN = (text) => typeof text === 'string' && text.includes(EMP_IBAN);
const retrievedBodies = (who, workspaceId, profileId) => {
  const got = call(who, 'voice_retrieve', { workspaceId, profileId, queryText: 'pain.001 CstmrCdtTrfInitn IBAN Nettolohn', k: 50 });
  return (got.items ?? []).filter((i) => i.sourceKind === 'document').map((i) => i.body);
};

// F1 (HIGH). E05 voice reads a document exemplar's bytes straight from `stored_file_blob` (`buildVoiceProfile`,
// `readExemplarBody`), never through `getFileContent` / `fileContentRefusal`, and `voice_retrieve` hands the body
// back. A pointer to a personnel file under a voice profile is a reader with no personnel gate. The governed agent
// seat (built-in role `agent`: voice.read + voice.write, no hr.payroll) reads the net-pay pain.001. Marked todo: the
// probes assert the safe outcome and fail today.
const F1 = 'critic r2 F1 (HIGH): voice_build / voice_retrieve read a personnel file past its read gate';

test('F1: a governed agent member without hr.payroll cannot read the net-pay pain.001 through voice_build + voice_retrieve', () => {
  const { deps, workspaceId, run, accountId } = voiceBook();
  const bot = memberOf(deps, seatKind(deps, workspaceId, 'bot@zweit.example', 'agent', 'agent'));
  assert.equal(call(bot, 'files_get_content', { workspaceId, fileId: run.painFileId }).capability, 'hr.payroll', 'control: the file verb refuses');
  const built = call(bot, 'voice_build', { workspaceId, accountId, documentIds: [run.painFileId], idempotencyKey: key('vb') });
  const bodies = built.ok === true ? retrievedBodies(bot, workspaceId, built.profileId) : [];
  assert.equal(bodies.some(IBAN_IN), false, 'voice_retrieve served the salary IBAN from the net-pay file');
});

test('F1: a voice profile the owner built over a personnel file does not serve it to a voice.read member without hr.payroll', () => {
  const { deps, workspaceId, studio, run, accountId } = voiceBook();
  const built = must(call(studio, 'voice_build', { workspaceId, accountId, documentIds: [run.painFileId], idempotencyKey: key('vb') }), 'owner builds');
  const bot = memberOf(deps, seatKind(deps, workspaceId, 'bot3@zweit.example', 'agent', 'agent'));
  assert.equal(retrievedBodies(bot, workspaceId, built.profileId).some(IBAN_IN), false, 'the retrieval reader is not the builder: its own gate must decide');
});

// F2 (LOW). Under files.personnel_relink = holder_only a governed agent seat that cannot read the net-pay file still
// drafts its move onto a contact (`prevalidateLinkFile` asks only the setting); the owner's approval replays it as the
// owner, the move lands, and the proposer then reads the file. The attach seam refuses the same proposer at draft time
// ("the caller, the proposing agent included, must be able to READ that file itself").
test('F2: under holder_only a proposer that cannot read a personnel file is refused before a files_link Vorschlag exists', () => {
  const { deps, workspaceId, studio, run } = payrollBook();
  const bot = memberOf(deps, seatKind(deps, workspaceId, 'bot2@zweit.example', 'agent', 'agent'));
  must(call(studio, 'settings_set', { workspaceId, key: 'files.personnel_relink', value: 'holder_only', idempotencyKey: key('s') }), 'holder_only');
  const contact = must(call(studio, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Ablage', idempotencyKey: key('c') }), 'c');
  const fl = call(bot, 'files_link', { workspaceId, fileId: run.painFileId, entityKind: 'contact', entityId: contact.contactId ?? contact.id ?? contact.contact?.id, idempotencyKey: key('fl') });
  assert.equal(fl.drafted === true, false, `drafted ${JSON.stringify(fl).slice(0, 120)}`);
  assert.equal(drafts(deps, workspaceId, 'files_link').length, 0);
});

// F3 (LOW). Bytes in hand (a sourcePath attach, a drop) that equal a filed payslip resolve to the payslip row as a
// twin (`linkBytes` -> `pickTwin`), and `filingRowRefusal` then refuses the attach: the owner gets file_in_use, a
// bookkeeper gets forbidden naming the payslip's fileId and kind. The caller already holds the bytes, so the refusal
// protects nothing (the same bytes uploaded and attached by id pass), breaks an ordinary Beleg attach, and tells the
// caller that the bytes are a filed payslip.
function payslipOnDisk() {
  const deps = freshDeps();
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'till-r2-')));
  mkdirSync(join(home, '.claude', 'uploads', 's1'), { recursive: true });
  deps.localFiles = { home };
  const { workspaceId, accId, studio, bk } = payrollBook(deps);
  must(call(studio, 'settings_set', { workspaceId, key: 'payroll.store_slips', value: 'on', idempotencyKey: key('s') }), 'store_slips');
  const empId = deps.store.db.prepare('SELECT id FROM employee WHERE workspace_id = ?').get(workspaceId).id;
  const PDF = Buffer.from(`%PDF-1.4 erfundene Lohnabrechnung 2026-11, Nettolohn 5432.10, ${EMP_IBAN}`);
  const slip = must(call(studio, 'payroll_slip_file', { workspaceId, employeeId: empId, kind: 'payslip', period: '2026-11', contentBase64: PDF.toString('base64'), idempotencyKey: key('sl') }), 'slip');
  writeFileSync(join(home, '.claude', 'uploads', 's1', 'lohn.pdf'), PDF);
  const entry = (who) => call(who, 'post_entry', {
    workspaceId, date: '2026-11-30', source: 'manual', description: 'Lohnzahlung',
    lines: [{ account: accId('5000'), debit: 100 }, { account: accId('1020'), credit: 100 }],
    attach: [{ sourcePath: '~/.claude/uploads/s1/lohn.pdf' }], idempotencyKey: key('pe'),
  });
  return { studio, bk, slip, entry };
}

test('F3: bytes in hand that equal a filed payslip attach as a new filing, for the owner and for the bookkeeper', () => {
  const a = payslipOnDisk();
  const owner = a.entry(a.studio);
  assert.equal(owner.ok, true, `owner: ${JSON.stringify(owner).slice(0, 160)}`);
  const b = payslipOnDisk();
  const member = b.entry(b.bk);
  assert.equal(member.ok, true, `bookkeeper: ${JSON.stringify(member).slice(0, 160)}`);
  assert.equal(JSON.stringify(member).includes(b.slip.fileId), false, 'the answer names the payslip row');
});

// F4 (LOW). Under holder_only the fix stamps a MOVE (`file_relink`), but a COPY of the same file onto another record
// (the attach twin, a receiptRef twin), which the fix's own note calls "a move by another name", leaves no audit row.
test('F4: under holder_only a copy of the net-pay file onto a journal entry is stamped in the audit log', () => {
  const { deps, workspaceId, accId, studio, run } = payrollBook();
  must(call(studio, 'settings_set', { workspaceId, key: 'files.personnel_relink', value: 'holder_only', idempotencyKey: key('s') }), 'holder_only');
  must(call(studio, 'post_entry', {
    workspaceId, date: '2026-11-30', source: 'manual', description: 'Erfunden',
    lines: [{ account: accId('1020'), debit: 100 }, { account: accId('1000'), credit: 100 }],
    attach: [{ fileId: run.painFileId }], idempotencyKey: key('pe'),
  }), 'copy');
  const ids = rowsBySha(deps, workspaceId, run.painFileId).map((r) => r.id);
  assert.equal(ids.length, 2, 'control: the twin exists');
  const stamped = deps.store.db
    .prepare(`SELECT action FROM audit_log WHERE workspace_id = ? AND entity_kind = 'stored_file' AND entity_id IN (?, ?) AND action <> 'file_retention'`)
    .all(workspaceId, ids[0], ids[1]);
  assert.ok(stamped.length > 0, 'no audit row records that a personnel file was copied');
});

// Passing probes: doors that hold.
test('closed: a governed agent member is refused before drafting a receiptRef or an attach of the net-pay file', () => {
  const { deps, workspaceId, accId, run, vendorId } = payrollBook();
  const bot = memberOf(deps, seatKind(deps, workspaceId, 'bot4@zweit.example', 'agent', 'agent'));
  const vb = call(bot, 'create_vendor_bill', { workspaceId, vendorId, billDate: '2026-11-30', amountMinor: 1000, amountIsGross: true, taxCode: 'none', expenseAccountId: accId('6500'), receiptRef: run.painFileId, idempotencyKey: key('vb') });
  assert.equal(vb.ok, false);
  assert.equal(vb.capability, 'hr.payroll');
  const pe = call(bot, 'post_entry', { workspaceId, date: '2026-11-30', source: 'manual', description: 'Erfunden', lines: [{ account: accId('1020'), debit: 100 }, { account: accId('1000'), credit: 100 }], attach: [{ fileId: run.painFileId }], idempotencyKey: key('pe') });
  assert.equal(pe.ok, false);
  assert.equal(pe.capability, 'hr.payroll');
  assert.equal(drafts(deps, workspaceId, 'create_vendor_bill').length + drafts(deps, workspaceId, 'post_entry').length, 0);
  assert.deepEqual(rowsBySha(deps, workspaceId, run.painFileId).map((r) => r.kind), ['payroll_net_pay_run']);
});

test('closed: under refuse a governed agent member cannot draft the move of the net-pay file', () => {
  const { deps, workspaceId, studio, run } = payrollBook();
  const bot = memberOf(deps, seatKind(deps, workspaceId, 'bot5@zweit.example', 'agent', 'agent'));
  const contact = must(call(studio, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Ablage', idempotencyKey: key('c') }), 'c');
  const fl = call(bot, 'files_link', { workspaceId, fileId: run.painFileId, entityKind: 'contact', entityId: contact.contactId ?? contact.id ?? contact.contact?.id, idempotencyKey: key('fl') });
  assert.equal(fl.ok, false);
  // r2 F2: the screen now asks the proposer's read gate first, so the refusal may name the right instead of the setting.
  assert.ok(['file_in_use', 'permission_denied', 'forbidden'].includes(fl.error), fl.error);
  assert.equal(drafts(deps, workspaceId, 'files_link').length, 0);
});

test('closed: under holder_only the owner\'s copy of a payroll_master source onto a bill keeps the personnel mark', () => {
  const { deps, workspaceId, accId, studio, bk, vendorId } = payrollBook();
  must(call(studio, 'settings_set', { workspaceId, key: 'files.personnel_relink', value: 'holder_only', idempotencyKey: key('s') }), 'holder_only');
  const csv = `Vorname,Nachname,Eintritt,Pensum,AHV-Nr,Geburtsdatum,Geschlecht,Zivilstand,Wohnkanton,IBAN,Personalnummer,Notiz\nErfunden,Quelle,01.03.2024,80,${ahv('135792468')},14.05.1990,w,ledig,zh,${EMP_IBAN},902,x\n`;
  const up = must(call(studio, 'files_upload', { workspaceId, title: 'Personal', filename: 'personal.csv', mime: 'text/csv', contentBase64: Buffer.from(csv).toString('base64'), idempotencyKey: key('u') }), 'upload');
  const planId = must(call(studio, 'migration_create_plan', { workspaceId, sourceSystem: 'csv', cutoverDate: '2026-01-01', localePack: 'ch', idempotencyKey: key('pl') }), 'plan').planId;
  must(call(studio, 'migration_discover_source', { workspaceId, fileIds: [up.file.id], planId }), 'discover');
  // A new version first: the mark must follow the chain onto the twin of the HEAD.
  const v2 = must(call(studio, 'files_new_version', { workspaceId, fileId: up.file.id, contentBase64: Buffer.from(`${csv}\n`).toString('base64'), idempotencyKey: key('nv') }), 'v2');
  const headId = v2.file?.id ?? v2.fileId;
  const holder = must(call(studio, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Ablage', idempotencyKey: key('c') }), 'contact');
  must(call(studio, 'files_link', { workspaceId, fileId: headId, entityKind: 'contact', entityId: holder.contactId ?? holder.id ?? holder.contact?.id }), 'first link');
  must(call(studio, 'create_vendor_bill', { workspaceId, vendorId, billDate: '2026-11-30', amountMinor: 1000, amountIsGross: true, taxCode: 'none', expenseAccountId: accId('6500'), receiptRef: headId, idempotencyKey: key('vb') }), 'owner bill');
  const twin = rowsBySha(deps, workspaceId, headId).find((r) => r.id !== headId);
  assert.equal(twin?.kind, 'vendor_bill');
  assert.equal(call(bk, 'files_get_content', { workspaceId, fileId: twin.id }).ok, false, 'the twin of the head keeps the personnel gate');
});
