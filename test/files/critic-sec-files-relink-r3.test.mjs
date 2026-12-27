// Critic r3 probes for the files-relink fix (94b3cfaec + d61ec88ca + 262c053b5). SYNTHETIC: an invented book, an
// invented employee, the published SIX sample IBAN CH9300762011623852957. A probe that shows a defect is a `todo`
// carrying its finding id, so the branch stays green; every other probe pins a door that holds or a flow that must
// not regress.
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { installEgressProbe } from '../mail/egress-probe.mjs';

installEgressProbe();
const { registerRuntime, CORPUS_FLOOR } = await import('../../dist/core/voice/index.js');
const { tempStoreDir, makeMaildirStore } = await import('../mail/fixtures.mjs');
const { stubAdapter, stubManifest, outboundCorpus } = await import('../voice/fixtures.mjs');

const call = (deps, verb, input) => JSON.parse(callTool(deps, verb, input).content[0].text);
let n = 0;
const key = (p) => `${p}-r3-${++n}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 300)}`);
  return r;
}
const studioOf = (deps) => ({ ...deps, actor: 'studio' });
const memberOf = (deps, who) => ({ ...deps, actor: who.actor, subject: who.subject, identitySource: 'served_subject' });
const idOf = (r) => r.contactId ?? r.id ?? r.contact?.id;

function seat(deps, workspaceId, email, role, kind) {
  const inv = must(call(studioOf(deps), 'invite_member', { workspaceId, email, role, ...(kind ? { kind } : {}), idempotencyKey: key('inv') }), 'invite');
  const id = resolveServedActor(deps.store, email);
  must(call({ ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, 'accept_invite', { token: inv.token }), 'accept');
  const after = resolveServedActor(deps.store, email);
  return memberOf(deps, { actor: after.actor, subject: after.subject });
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
const IBAN_IN = (text) => typeof text === 'string' && text.includes(EMP_IBAN);

function payrollBook() {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, 'Drittkritik Muster AG');
  const studio = studioOf(deps);
  const bk = seat(deps, workspaceId, 'buchhaltung@dritt.example', 'bookkeeper');
  must(call(studio, 'settings_set', { workspaceId, key: 'payroll.pay_net', value: 'on', idempotencyKey: key('s') }), 'pay_net');
  const bank = must(call(studio, 'create_bank_account', { workspaceId, name: 'Lohnkonto', iban: makeIban('00762', '000000444444'), ledgerAccountId: accId('1020'), idempotencyKey: key('b') }), 'bank');
  const emp = must(call(studio, 'hr_employee_upsert', { workspaceId, employee: { firstName: 'Erfunden', lastName: 'Drittperson', employmentPct: 100, startsOn: '2026-01-01', ahvNr: ahv('369258147') }, idempotencyKey: key('e') }), 'employee');
  must(call(studio, 'payroll_payout_profile_set', { workspaceId, employeeId: emp.employeeId, iban: EMP_IBAN, idempotencyKey: key('p') }), 'payout profile');
  const run = must(call(studio, 'payroll_net_pay', { workspaceId, runMonth: '2026-11', bankAccountId: bank.bankAccountId, lines: [{ employeeId: emp.employeeId, netMinor: 612340 }], confirm: true, idempotencyKey: key('r') }), 'net pay');
  return { deps, workspaceId, accId, studio, bk, run };
}

function voiceBook() {
  registerRuntime(stubAdapter(), stubManifest());
  const b = payrollBook();
  const { workspaceId, studio } = b;
  const root = tempStoreDir('till-r3-voice-');
  makeMaildirStore(root, outboundCorpus(CORPUS_FLOOR + 1));
  const acc = must(call(studio, 'mail_connect', { workspaceId, adapter: 'thunderbird', storePath: root, address: 'praxis@example.ch', idempotencyKey: key('mc') }), 'mail');
  must(call(studio, 'mail_reindex', { workspaceId, accountId: acc.accountId, idempotencyKey: key('mr') }), 'reindex');
  must(call(studio, 'runtime_select', { workspaceId, modelRef: 'stub-4b-q4', source: 'catalog', idempotencyKey: key('rs') }), 'runtime');
  const letter = 'Sehr geehrte Frau Muster\nAnbei die erfundene Offerte Nummer R3-ORDINARY.\nFreundliche Grüsse\n';
  const ordinary = must(call(studio, 'files_upload', { workspaceId, title: 'Offerte', filename: 'offerte.txt', mime: 'text/plain', contentBase64: Buffer.from(letter).toString('base64'), idempotencyKey: key('u') }), 'ordinary upload');
  return { ...b, accountId: acc.accountId, ordinaryId: ordinary.file.id };
}
const documentBodies = (who, workspaceId, profileId) => {
  const got = call(who, 'voice_retrieve', { workspaceId, profileId, queryText: 'pain.001 Offerte IBAN Nettolohn', k: 50 });
  return (got.items ?? []).filter((i) => i.sourceKind === 'document').map((i) => i.body);
};

// F1 (LOW). `storedFileReadRefusal` asks `fileContentRefusal` only, never `read_file_content`, which is the other half
// of the read gate of `files_get_content` (F7, D62: a seat that may list a file may not download it). The voice corpus
// therefore serves a file's bytes to a role the file verb refuses. For a personnel file the role must hold the personnel
// right itself, so the personnel gate holds; the bypass is the generic one.
const F1 = 'critic r3 F1 (LOW): the voice corpus reads a file past read_file_content';
test('F1: a custom role with hr.payroll and voice but without read_file_content cannot read the net-pay file through voice', { todo: F1 }, () => {
  const { deps, workspaceId, studio, run, accountId } = voiceBook();
  const role = must(call(studio, 'define_role', { workspaceId, name: 'Lohn ohne Dateien', capabilities: ['read_master_data', 'hr.read', 'hr.payroll', 'voice.read', 'voice.write'], idempotencyKey: key('role') }), 'role');
  const who = seat(deps, workspaceId, 'lohn@dritt.example', role.roleId ?? role.role?.id ?? role.id);
  const direct = call(who, 'files_get_content', { workspaceId, fileId: run.painFileId });
  assert.equal(direct.ok, false, 'control: the file verb refuses (read_file_content)');
  const built = call(who, 'voice_build', { workspaceId, accountId, documentIds: [run.painFileId], idempotencyKey: key('vb') });
  const bodies = built.ok === true ? documentBodies(who, workspaceId, built.profileId) : [];
  assert.equal(bodies.some(IBAN_IN), false, 'voice served the bytes files_get_content refuses');
});

// Regression pins: the r2 forward fix skips only what the caller may not read.
test('pin: the voice corpus skips only the refused personnel file; the ordinary document is read and served', () => {
  const { deps, workspaceId, studio, run, accountId, ordinaryId } = voiceBook();
  const owner = must(call(studio, 'voice_build', { workspaceId, accountId, documentIds: [run.painFileId, ordinaryId], idempotencyKey: key('vb') }), 'owner build');
  assert.equal(owner.skippedReasons.content_refused, undefined, 'the owner holds hr.payroll: nothing refused');
  const ownerBodies = documentBodies(studio, workspaceId, owner.profileId);
  assert.equal(ownerBodies.length, 2);
  assert.ok(ownerBodies.some(IBAN_IN), 'the holder still reads the personnel file');
  const bot = seat(deps, workspaceId, 'bot@dritt.example', 'agent', 'agent');
  const built = must(call(bot, 'voice_build', { workspaceId, accountId, documentIds: [run.painFileId, ordinaryId], idempotencyKey: key('vb') }), 'agent build');
  assert.deepEqual(built.skippedReasons, { content_refused: 1 });
  const botBodies = documentBodies(bot, workspaceId, built.profileId);
  assert.equal(botBodies.length, 1);
  assert.ok(botBodies[0].includes('R3-ORDINARY'));
  // The owner's profile serves the agent the ordinary document and nothing of the payroll file.
  const fromOwner = documentBodies(bot, workspaceId, owner.profileId);
  assert.equal(fromOwner.length, 1);
  assert.equal(fromOwner.some(IBAN_IN), false);
});

test('pin: under holder_only the payroll holder moves the net-pay file and the move is stamped (who, not from where)', () => {
  const { deps, workspaceId, studio, bk, run } = payrollBook();
  must(call(studio, 'settings_set', { workspaceId, key: 'files.personnel_relink', value: 'holder_only', idempotencyKey: key('s') }), 'holder_only');
  const contact = must(call(studio, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Ablage Lohn', idempotencyKey: key('c') }), 'contact');
  must(call(studio, 'files_link', { workspaceId, fileId: run.painFileId, entityKind: 'contact', entityId: idOf(contact) }), 'holder move');
  const stamped = deps.store.db
    .prepare("SELECT actor FROM audit_log WHERE workspace_id = ? AND entity_kind = 'stored_file' AND entity_id = ? AND action = 'file_relink'")
    .all(workspaceId, run.painFileId);
  assert.equal(stamped.length, 1);
  // By the setting's own description the record's rules now decide: the bookkeeper reads it.
  assert.equal(call(bk, 'files_get_content', { workspaceId, fileId: run.painFileId }).ok, true);
});

test('pin: a bookkeeper\'s ordinary receipts still move and copy (contact to journal entry, by fileId)', () => {
  const { deps, workspaceId, accId, studio, bk } = payrollBook();
  const contact = must(call(studio, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Lieferant Erfunden', idempotencyKey: key('c') }), 'contact');
  const receipt = Buffer.from('%PDF-1.4 erfundene Quittung R3 Papeterie 48.50');
  const up = must(call(bk, 'files_upload', { workspaceId, title: 'Quittung', filename: 'quittung.pdf', mime: 'application/pdf', contentBase64: receipt.toString('base64'), idempotencyKey: key('u') }), 'upload');
  must(call(bk, 'files_link', { workspaceId, fileId: up.file.id, entityKind: 'contact', entityId: idOf(contact) }), 'file on contact');
  const pe = must(call(bk, 'post_entry', {
    workspaceId, date: '2026-11-30', source: 'manual', description: 'Papeterie',
    lines: [{ account: accId('6500'), debit: 4850 }, { account: accId('1020'), credit: 4850 }],
    attach: [{ fileId: up.file.id }], idempotencyKey: key('pe'),
  }), 'bookkeeper copies a contact file onto its entry');
  const rows = deps.store.db.prepare('SELECT entity_kind AS kind FROM stored_file WHERE workspace_id = ? AND sha256 = ? ORDER BY rowid').all(workspaceId, up.file.sha256);
  assert.deepEqual(rows.map((r) => r.kind), ['contact', 'journal_entry']);
  assert.ok(pe.entryId);
  const second = must(call(bk, 'files_upload', { workspaceId, title: 'Brief', filename: 'brief.pdf', mime: 'application/pdf', contentBase64: Buffer.from('%PDF-1.4 erfundener Brief R3').toString('base64'), idempotencyKey: key('u') }), 'upload 2');
  must(call(bk, 'files_link', { workspaceId, fileId: second.file.id, entityKind: 'contact', entityId: idOf(contact) }), 'first link');
  const moved = must(call(bk, 'files_link', { workspaceId, fileId: second.file.id, entityKind: 'journal_entry', entityId: pe.entryId }), 'bookkeeper moves an ordinary file');
  assert.ok(moved);
});

test('pin: under refuse the payroll holder\'s own move of the net-pay file names the setting; under holder_only it lands', () => {
  const { workspaceId, studio, run } = payrollBook();
  const contact = must(call(studio, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Ablage', idempotencyKey: key('c') }), 'contact');
  const refused = call(studio, 'files_link', { workspaceId, fileId: run.painFileId, entityKind: 'contact', entityId: idOf(contact) });
  assert.equal(refused.ok, false);
  assert.equal(refused.setting, 'files.personnel_relink');
  must(call(studio, 'settings_set', { workspaceId, key: 'files.personnel_relink', value: 'holder_only', idempotencyKey: key('s') }), 'holder_only');
  must(call(studio, 'files_link', { workspaceId, fileId: run.painFileId, entityKind: 'contact', entityId: idOf(contact) }), 'moved');
});

// F2 (LOW). E01 `sign_requests_create` / `sign_requests_send` ask no read gate of the file they send: a bookkeeper
// (sign.write + sign.send, no hr.payroll) prepares the net-pay pain.001 for an outside signer and confirms the send. The
// MIT core ships no transmitter (`needs_provider`), so no byte leaves in-tree, but the OP4 seam hands the transmitter only
// the envelope (fileId, sha256, signer), never the caller, so a transmitter cannot ask the gate as the caller.
const F2 = 'critic r3 F2 (LOW): an e-signature request sends a personnel file its author cannot read';
test('F2: a bookkeeper without hr.payroll cannot prepare the net-pay file for an outside signer', { todo: F2 }, () => {
  const { workspaceId, bk, run } = payrollBook();
  const signer = must(call(bk, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Aussen Erfunden', email: 'aussen@dritt.example', idempotencyKey: key('c') }), 'signer');
  const sr = call(bk, 'sign_requests_create', { workspaceId, fileId: run.painFileId, signerContactId: idOf(signer), signatureLevel: 'ses', idempotencyKey: key('sr') });
  assert.equal(sr.ok, false, `created ${JSON.stringify(sr).slice(0, 120)}`);
});
