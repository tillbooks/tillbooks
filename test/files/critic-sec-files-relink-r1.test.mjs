// Critic r1 probes for the files-relink fix (94b3cfaec). SYNTHETIC: an invented book, an invented employee, the
// published SIX sample IBAN CH9300762011623852957.
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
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
  const { workspaceId, accId } = mintWorkspace(deps, 'Kritik Muster AG');
  const studio = studioOf(deps);
  const bk = memberOf(deps, seat(deps, workspaceId, 'buchhaltung@kritik.example', 'bookkeeper'));
  must(call(studio, 'settings_set', { workspaceId, key: 'payroll.pay_net', value: 'on', idempotencyKey: key('s') }), 'pay_net');
  const bank = must(call(studio, 'create_bank_account', { workspaceId, name: 'Lohnkonto', iban: makeIban('00762', '000000444444'), ledgerAccountId: accId('1020'), idempotencyKey: key('b') }), 'bank');
  const emp = must(call(studio, 'hr_employee_upsert', { workspaceId, employee: { firstName: 'Erfunden', lastName: 'Kritikperson', employmentPct: 100, startsOn: '2026-01-01', ahvNr: ahv('123456789') }, idempotencyKey: key('e') }), 'employee');
  must(call(studio, 'payroll_payout_profile_set', { workspaceId, employeeId: emp.employeeId, iban: EMP_IBAN, idempotencyKey: key('p') }), 'payout profile');
  const run = must(call(studio, 'payroll_net_pay', { workspaceId, runMonth: '2026-11', bankAccountId: bank.bankAccountId, lines: [{ employeeId: emp.employeeId, netMinor: 654321 }], confirm: true, idempotencyKey: key('r') }), 'net pay');
  const vendor = must(call(studio, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Erfundener Lieferant', idempotencyKey: key('c') }), 'vendor');
  const vendorId = vendor.contactId ?? vendor.id ?? vendor.contact?.id;
  return { deps, workspaceId, accId, studio, bk, run, vendorId };
}

const rowsBySha = (deps, workspaceId, fileId) =>
  deps.store.db
    .prepare('SELECT id, entity_kind AS kind FROM stored_file WHERE workspace_id = ? AND sha256 = (SELECT sha256 FROM stored_file WHERE workspace_id = ? AND id = ?) ORDER BY rowid')
    .all(workspaceId, workspaceId, fileId);

const twinOf = (deps, workspaceId, fileId) => rowsBySha(deps, workspaceId, fileId).find((r) => r.id !== fileId);
const billInput = (workspaceId, accId, vendorId, receiptRef) => ({
  workspaceId, vendorId, billDate: '2026-11-30', amountMinor: 1000, amountIsGross: true, taxCode: 'none',
  expenseAccountId: accId('6500'), receiptRef, idempotencyKey: key('vb'),
});

// F1 (HIGH). A receipt POINTER (`receiptRef` on create_vendor_bill / record_expense) naming a file filed elsewhere
// makes a second filing row over the same bytes (`linkReceiptPointer` -> `addFilingRowFor`) and links THAT row, so
// the guard in `linkFile` never sees a move, and nothing asks the original's read gate. The twin sits on a
// vendor_bill, which no personnel gate covers. Marked todo: these assert the safe outcome and fail today.
const F1 = 'critic r1 F1 (HIGH): receiptRef twin re-homes a personnel file without its read gate';

test('F1: the bookkeeper cannot read the net-pay pain.001 through a create_vendor_bill receiptRef twin', () => {
  const { deps, workspaceId, accId, bk, run, vendorId } = payrollBook();
  assert.equal(call(bk, 'files_get_content', { workspaceId, fileId: run.painFileId }).ok, false, 'control');
  call(bk, 'create_vendor_bill', billInput(workspaceId, accId, vendorId, run.painFileId));
  const twin = twinOf(deps, workspaceId, run.painFileId);
  const read = twin === undefined ? { ok: false } : call(bk, 'files_get_content', { workspaceId, fileId: twin.id });
  assert.equal(read.ok, false, `the twin ${twin?.id} on ${twin?.kind} served the salary file`);
});

test('F1: a treuhaender cannot read the hand-off export (AHV numbers) through a record_expense receiptRef twin', () => {
  const { deps, workspaceId, accId, studio, vendorId } = payrollBook();
  const th = memberOf(deps, seat(deps, workspaceId, 'treuhand@kritik.example', 'treuhaender'));
  const exp = must(call(studio, 'payroll_handoff_export', { workspaceId, format: 'csv', idempotencyKey: key('x') }), 'export');
  const fileId = exp.artifactDocumentId ?? exp.fileId ?? exp.artifact?.fileId ?? exp.artifactId;
  assert.equal(call(th, 'files_get_content', { workspaceId, fileId }).ok, false, 'control');
  call(th, 'record_expense', billInput(workspaceId, accId, vendorId, fileId));
  const twin = twinOf(deps, workspaceId, fileId);
  const read = twin === undefined ? { ok: false } : call(th, 'files_get_content', { workspaceId, fileId: twin.id });
  assert.equal(read.ok, false, `the twin ${twin?.id} on ${twin?.kind} served the AHV export`);
});

test('F1: a payroll_master migration source keeps its gate on a receiptRef twin', () => {
  const { deps, workspaceId, accId, studio, bk, vendorId } = payrollBook();
  const csv = `Vorname,Nachname,Eintritt,Pensum,AHV-Nr,Geburtsdatum,Geschlecht,Zivilstand,Wohnkanton,IBAN,Personalnummer,Notiz\nErfunden,Quelle,01.03.2024,80,${ahv('555444333')},14.05.1990,w,ledig,zh,${EMP_IBAN},901,x\n`;
  const up = must(call(studio, 'files_upload', { workspaceId, title: 'Personal', filename: 'personal.csv', mime: 'text/csv', contentBase64: Buffer.from(csv).toString('base64'), idempotencyKey: key('u') }), 'upload');
  const planId = must(call(studio, 'migration_create_plan', { workspaceId, sourceSystem: 'csv', cutoverDate: '2026-01-01', localePack: 'ch', idempotencyKey: key('pl') }), 'plan').planId;
  must(call(studio, 'migration_discover_source', { workspaceId, fileIds: [up.file.id], planId }), 'discover');
  assert.equal(call(bk, 'files_get_content', { workspaceId, fileId: up.file.id }).ok, false, 'control: the tagged source is gated');
  const holder = must(call(studio, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Ablage', idempotencyKey: key('c') }), 'contact');
  // The first link of an unlinked file asks no read gate (the fix only guards a MOVE), so the bookkeeper files it.
  call(bk, 'files_link', { workspaceId, fileId: up.file.id, entityKind: 'contact', entityId: holder.contactId ?? holder.id ?? holder.contact?.id });
  call(bk, 'create_vendor_bill', billInput(workspaceId, accId, vendorId, up.file.id));
  const twin = twinOf(deps, workspaceId, up.file.id);
  const read = twin === undefined ? { ok: false } : call(bk, 'files_get_content', { workspaceId, fileId: twin.id });
  assert.equal(read.ok, false, 'the unmarked twin served the AHV numbers and salary IBAN');
});

// F2 (MEDIUM). `files.personnel_relink = refuse` says a personnel file stays on its record "so only the personnel
// right reads it", but the attach seam lets its holder copy it onto a journal entry (a twin), which every reader of
// that entry then reads. The setting governs the move and not the copy.
test('F2: under files.personnel_relink = refuse no copy of the net-pay file lands on a journal entry', () => {
  const { deps, workspaceId, accId, studio, run } = payrollBook();
  call(studio, 'post_entry', {
    workspaceId, date: '2026-11-30', source: 'manual', description: 'Erfunden',
    lines: [{ account: accId('1020'), debit: 100 }, { account: accId('1000'), credit: 100 }],
    attach: [{ fileId: run.painFileId }], idempotencyKey: key('j'),
  });
  assert.deepEqual(rowsBySha(deps, workspaceId, run.painFileId).map((r) => r.kind), ['payroll_net_pay_run']);
});

// Passing probes: doors the fix (or an earlier guard) does close.
test('closed: the bookkeeper cannot twin the net-pay file through post_entry attach (the seam asks the read gate)', () => {
  const { deps, workspaceId, accId, bk, run } = payrollBook();
  const r = call(bk, 'post_entry', {
    workspaceId, date: '2026-11-30', source: 'manual', description: 'Erfunden',
    lines: [{ account: accId('1020'), debit: 100 }, { account: accId('1000'), credit: 100 }],
    attach: [{ fileId: run.painFileId }], idempotencyKey: key('j'),
  });
  assert.equal(r.ok, false);
  assert.deepEqual(rowsBySha(deps, workspaceId, run.painFileId).map((x) => x.kind), ['payroll_net_pay_run']);
});

test('closed: attach_receipt refuses a receiptRef filed on a payroll record', () => {
  const { deps, workspaceId, accId, bk, run, vendorId } = payrollBook();
  const bill = must(call(bk, 'create_vendor_bill', billInput(workspaceId, accId, vendorId, undefined)), 'bill');
  const r = call(bk, 'attach_receipt', { workspaceId, vendorBillId: bill.vendorBill.id, receiptRef: run.painFileId, idempotencyKey: key('ar') });
  assert.equal(r.ok, false);
  assert.deepEqual(rowsBySha(deps, workspaceId, run.painFileId).map((x) => x.kind), ['payroll_net_pay_run']);
});
