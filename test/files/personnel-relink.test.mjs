// Security audit 12.2026 (files-relink, docs/security/2026-12-audit.md): a payroll or personnel file reads back only under
// its personnel right, and `fileContentRefusal` decides that from the record the file is linked to. Before this fix a
// member without hr.payroll (the built-in bookkeeper) re-linked the net-pay pain.001 onto a contact with `files_link`
// and read every salary IBAN and net amount; the payroll hand-off export with AHV numbers went the same way.
// The fix: before a linked file moves, the caller must pass its read gate, and a personnel file stays on its kind
// unless `files.personnel_relink = holder_only`.
// SYNTHETIC: an invented book, an invented employee, the published SIX sample IBAN CH9300762011623852957.
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, verb, input) => JSON.parse(callTool(deps, verb, input).content[0].text);
let n = 0;
const key = (p) => `${p}-${++n}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
}
const studioOf = (deps) => ({ ...deps, actor: 'studio' });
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

/** An invented AHV number with a valid EAN-13 check digit. */
function ahv(body9) {
  const d = `756${body9}`;
  let s = 0;
  for (let i = 0; i < 12; i += 1) s += Number(d[i]) * (i % 2 === 0 ? 1 : 3);
  const all = `${d}${(10 - (s % 10)) % 10}`;
  return `${all.slice(0, 3)}.${all.slice(3, 7)}.${all.slice(7, 11)}.${all.slice(11)}`;
}

const EMP_IBAN = 'CH9300762011623852957';

function payrollBook() {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, 'Relink Muster AG');
  const studio = studioOf(deps);
  const bk = memberOf(deps, seat(deps, workspaceId, 'buchhaltung@muster.example', 'bookkeeper'));
  must(call(studio, 'settings_set', { workspaceId, key: 'payroll.pay_net', value: 'on', idempotencyKey: key('s') }), 'pay_net');
  const bank = must(call(studio, 'create_bank_account', { workspaceId, name: 'Lohnkonto', iban: makeIban('00762', '000000555555'), ledgerAccountId: accId('1020'), idempotencyKey: key('b') }), 'bank');
  const emp = must(call(studio, 'hr_employee_upsert', { workspaceId, employee: { firstName: 'Erfunden', lastName: 'Testperson', employmentPct: 100, startsOn: '2026-01-01', ahvNr: ahv('987654321') }, idempotencyKey: key('e') }), 'employee');
  must(call(studio, 'payroll_payout_profile_set', { workspaceId, employeeId: emp.employeeId, iban: EMP_IBAN, idempotencyKey: key('p') }), 'payout profile');
  const run = must(call(studio, 'payroll_net_pay', { workspaceId, runMonth: '2026-11', bankAccountId: bank.bankAccountId, lines: [{ employeeId: emp.employeeId, netMinor: 612345 }], confirm: true, idempotencyKey: key('r') }), 'net pay');
  const contact = must(call(bk, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Ablage Probe', idempotencyKey: key('c') }), 'contact');
  const contactId = contact.contactId ?? contact.id ?? contact.contact?.id;
  return { deps, workspaceId, accId, studio, bk, run, contactId };
}

const fileRow = (deps, workspaceId, fileId) =>
  deps.store.db.prepare('SELECT entity_kind AS kind, entity_id AS id FROM stored_file WHERE workspace_id = ? AND id = ?').get(workspaceId, fileId);

test('a member without hr.payroll cannot move the net-pay payment file off its run, and still cannot read it', () => {
  const { deps, workspaceId, bk, run, contactId } = payrollBook();
  const before = fileRow(deps, workspaceId, run.painFileId);
  assert.equal(before.kind, 'payroll_net_pay_run');
  assert.equal(call(bk, 'files_get_content', { workspaceId, fileId: run.painFileId }).ok, false, 'the control: refused before');

  const moved = call(bk, 'files_link', { workspaceId, fileId: run.painFileId, entityKind: 'contact', entityId: contactId });
  assert.equal(moved.ok, false);
  assert.ok(['forbidden', 'permission_denied'].includes(moved.error), moved.error);
  assert.equal(moved.capability, 'hr.payroll');
  assert.deepEqual(fileRow(deps, workspaceId, run.painFileId), before, 'the row is unchanged');

  const read = call(bk, 'files_get_content', { workspaceId, fileId: run.painFileId });
  assert.equal(read.ok, false);
  assert.equal(read.capability, 'hr.payroll');
});

test('a member without hr.manage cannot move the payroll hand-off export (AHV numbers) off its record', () => {
  const { deps, workspaceId, studio, bk, contactId } = payrollBook();
  const exp = must(call(studio, 'payroll_handoff_export', { workspaceId, format: 'csv', idempotencyKey: key('x') }), 'export');
  const fileId = exp.artifactDocumentId ?? exp.fileId ?? exp.artifact?.fileId ?? exp.artifactId;
  const before = fileRow(deps, workspaceId, fileId);
  assert.equal(before.kind, 'payroll_handoff');

  const moved = call(bk, 'files_link', { workspaceId, fileId, entityKind: 'contact', entityId: contactId });
  assert.equal(moved.ok, false);
  assert.ok(['forbidden', 'permission_denied'].includes(moved.error), moved.error);
  assert.equal(moved.capability, 'hr.manage');
  assert.deepEqual(fileRow(deps, workspaceId, fileId), before);
  assert.equal(call(bk, 'files_get_content', { workspaceId, fileId }).ok, false);
});

test('files.personnel_relink: refuse (default) keeps a personnel file on its kind even for its reader; holder_only lets the reader move it', () => {
  const { deps, workspaceId, studio, run, contactId } = payrollBook();
  const refused = call(studio, 'files_link', { workspaceId, fileId: run.painFileId, entityKind: 'contact', entityId: contactId });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'file_in_use');
  assert.equal(refused.setting, 'files.personnel_relink');
  assert.equal(fileRow(deps, workspaceId, run.painFileId).kind, 'payroll_net_pay_run');

  must(call(studio, 'settings_set', { workspaceId, key: 'files.personnel_relink', value: 'holder_only', idempotencyKey: key('s') }), 'holder_only');
  must(call(studio, 'files_link', { workspaceId, fileId: run.painFileId, entityKind: 'contact', entityId: contactId }), 'the owner moves it');
  assert.equal(fileRow(deps, workspaceId, run.painFileId).kind, 'contact');
  const stamped = deps.store.db
    .prepare("SELECT actor FROM audit_log WHERE workspace_id = ? AND entity_kind = 'stored_file' AND entity_id = ? AND action = 'file_relink'")
    .all(workspaceId, run.painFileId);
  assert.deepEqual(stamped.map((r) => r.actor), ['studio'], 'the move is stamped in the audit log');
});

test('under holder_only a member who cannot read the file still cannot move it', () => {
  const { deps, workspaceId, studio, bk, run, contactId } = payrollBook();
  must(call(studio, 'settings_set', { workspaceId, key: 'files.personnel_relink', value: 'holder_only', idempotencyKey: key('s') }), 'holder_only');
  const moved = call(bk, 'files_link', { workspaceId, fileId: run.painFileId, entityKind: 'contact', entityId: contactId });
  assert.equal(moved.ok, false);
  assert.equal(moved.capability, 'hr.payroll');
  assert.equal(fileRow(deps, workspaceId, run.painFileId).kind, 'payroll_net_pay_run');
});

test('an ordinary file still moves between records for a member who may read it', () => {
  const { deps, workspaceId, bk, contactId } = payrollBook();
  const other = must(call(bk, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Zweite Ablage', idempotencyKey: key('c') }), 'contact');
  const otherId = other.contactId ?? other.id ?? other.contact?.id;
  const up = must(
    call(bk, 'files_upload', {
      workspaceId,
      title: 'Vertrag',
      filename: 'vertrag.pdf',
      mime: 'application/pdf',
      contentBase64: Buffer.from('%PDF-1.4 erfundener Vertrag').toString('base64'),
      idempotencyKey: key('u'),
    }),
    'upload',
  );
  must(call(bk, 'files_link', { workspaceId, fileId: up.file.id, entityKind: 'contact', entityId: contactId }), 'first link');
  must(call(bk, 'files_link', { workspaceId, fileId: up.file.id, entityKind: 'contact', entityId: otherId }), 'the move');
  assert.equal(fileRow(deps, workspaceId, up.file.id).id, otherId);
});

test('a treuhaender cannot move the net-pay payment file onto a journal entry it posted', () => {
  const { deps, workspaceId, accId, run } = payrollBook();
  const th = memberOf(deps, seat(deps, workspaceId, 'treuhand@muster.example', 'treuhaender'));
  const entry = must(
    call(th, 'post_entry', {
      workspaceId,
      date: '2026-11-30',
      source: 'manual',
      description: 'Erfundene Umbuchung',
      lines: [
        { account: accId('1020'), debit: 100 },
        { account: accId('1000'), credit: 100 },
      ],
      idempotencyKey: key('j'),
    }),
    'entry',
  );
  const entryId = entry.entryId ?? entry.entry?.id ?? entry.id;
  const moved = call(th, 'files_link', { workspaceId, fileId: run.painFileId, entityKind: 'journal_entry', entityId: entryId });
  assert.equal(moved.ok, false);
  assert.equal(moved.capability, 'hr.payroll');
  assert.equal(fileRow(deps, workspaceId, run.painFileId).kind, 'payroll_net_pay_run');
  assert.equal(call(th, 'files_get_content', { workspaceId, fileId: run.painFileId }).ok, false);
});

test('critic r1 F3: the agent cannot draft a files_link that moves a personnel file; it is refused before a Vorschlag exists', () => {
  const { deps, workspaceId, run, contactId } = payrollBook();
  const before = fileRow(deps, workspaceId, run.painFileId);
  const drafts = () => deps.store.db.prepare("SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ? AND action_tool = 'files_link'").get(workspaceId).n;
  const r = handleRest('files_link', { workspaceId, fileId: run.painFileId, entityKind: 'contact', entityId: contactId, idempotencyKey: key('ag') }, { ...deps, actor: 'agent' });
  const body = r.body ?? r;
  assert.equal(body.ok, false, JSON.stringify(body));
  assert.equal(body.error, 'file_in_use');
  assert.equal(drafts(), 0, 'no Vorschlag is drafted that could never be approved');
  assert.deepEqual(fileRow(deps, workspaceId, run.painFileId), before);
});
