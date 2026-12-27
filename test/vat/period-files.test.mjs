/**
 * A07 US-A07.16 (`vat-proof`): the ESTV's confirmation kept with the return. What must hold: the file hangs on exactly
 * one period of exactly one company; a replay hangs nothing twice; no figure, entry or lock moves; only a seat that may
 * file (`vat_file`) attaches; a filed period takes it too, because that is when the confirmation arrives.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { SCHEMA_SQL } from '../../dist/core/store/schema.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);
const must = (r) => { assert.equal(r.ok, true, JSON.stringify(r)); return r; };
const b64 = (text) => Buffer.from(text).toString('base64');

function book(deps, name, method = 'effektiv') {
  const { workspaceId } = mintWorkspace(deps, name, `vp-${name}`);
  must(call(deps, 'vat_configure', { workspaceId, method, timing: 'soll', registered: true, asOf: '2026-01-01', ...(method === 'saldo' ? { saldoRates: [{ rateBp: 620 }] } : {}), idempotencyKey: `vp-cfg-${name}` }));
  return workspaceId;
}
const periods = (deps, workspaceId, input = {}) => must(call(deps, 'vat_periods', { workspaceId, year: '2026', ...input })).periods;
const upload = (deps, workspaceId, title) => must(call(deps, 'files_upload', { workspaceId, title, filename: `${title}.pdf`, mime: 'application/pdf', contentBase64: b64(`%PDF-1.4 ${title}`), idempotencyKey: `up-${workspaceId}-${title}` })).file.id;
const link = (deps, workspaceId, fileId, entityId, key = 'l1') => call(deps, 'files_link', { workspaceId, fileId, entityKind: 'vat_period', entityId, idempotencyKey: key });
const listed = (deps, workspaceId, entityId) => must(call(deps, 'files_list_linked', { workspaceId, entityKind: 'vat_period', entityId })).files.map((f) => f.title);
function world() {
  const deps = freshDeps();
  deps.actor = 'studio';
  return deps;
}

test('the file hangs on one period and is counted there, and a replay hangs nothing twice', () => {
  const deps = world();
  const ws = book(deps, 'Muster Velo GmbH');
  const [q1, q2] = periods(deps, ws);
  assert.equal(q1.fileCount, 0);
  const fileId = upload(deps, ws, 'Bestaetigung');
  must(link(deps, ws, fileId, q1.recordId));
  must(link(deps, ws, fileId, q1.recordId));
  assert.deepEqual(periods(deps, ws).map((p) => p.fileCount), [1, 0, 0, 0]);
  assert.deepEqual(listed(deps, ws, q1.recordId), ['Bestaetigung']);
  assert.deepEqual(listed(deps, ws, q2.recordId), []);
  // A newer version is the same file on the period, not a second one.
  must(call(deps, 'files_new_version', { workspaceId: ws, fileId, contentBase64: b64('%PDF-1.4 v2'), mime: 'application/pdf', filename: 'v2.pdf', idempotencyKey: 'nv' }));
  assert.equal(periods(deps, ws)[0].fileCount, 1);
});

test('a filed period takes the file, and nothing about the return, the entries or the locks moves', () => {
  const deps = world();
  const ws = book(deps, 'Muster Holz AG');
  must(call(deps, 'vat_mark_filed', { workspaceId: ws, period: '2026-Q1', idempotencyKey: 'f1' }));
  const db = deps.store.db;
  const rest = () => JSON.stringify([
    must(call(deps, 'vat_return', { workspaceId: ws, periodStart: '2026-01-01', periodEnd: '2026-03-31' })),
    db.prepare('SELECT * FROM journal_entry ORDER BY id').all(),
    db.prepare('SELECT * FROM period_lock ORDER BY period').all(),
  ]);
  const before = rest();
  const q1 = periods(deps, ws)[0];
  assert.equal(q1.filed, true);
  must(link(deps, ws, upload(deps, ws, 'Bestaetigung'), q1.recordId));
  assert.equal(rest(), before);
  assert.equal(periods(deps, ws)[0].fileCount, 1);
});

test('the period of one company is no record of the next, although both are called Q1/2026', () => {
  const deps = world();
  const a = book(deps, 'Alpha Muster AG');
  const b = book(deps, 'Beta Muster AG');
  const ofA = periods(deps, a)[0].recordId;
  assert.notEqual(ofA, periods(deps, b)[0].recordId);
  const mine = upload(deps, b, 'B');
  const refused = link(deps, b, mine, ofA);
  assert.equal(refused.error, 'entity_not_found');
  must(link(deps, a, upload(deps, a, 'A'), ofA));
  assert.deepEqual(periods(deps, b).map((p) => p.fileCount), [0, 0, 0, 0]);
  assert.deepEqual(must(call(deps, 'files_list_linked', { workspaceId: b, entityKind: 'vat_period', entityId: ofA })).files, []);
});

test('something that is no period is refused, and a Saldo book hangs it on its half-year', () => {
  const deps = world();
  const ws = book(deps, 'Muster Bau GmbH', 'saldo');
  const file = upload(deps, ws, 'X');
  for (const label of ['2026-Q5', '2026-H3', '2026', '1994-Q1', '2026-Q1 ', '']) {
    assert.equal(link(deps, ws, file, `${ws}:${label}`, `bad-${label}`).ok, false, label);
  }
  const halves = periods(deps, ws);
  assert.deepEqual(halves.map((p) => p.label), ['2026-H1', '2026-H2']);
  must(link(deps, ws, file, halves[1].recordId, 'good'));
  assert.deepEqual(periods(deps, ws).map((p) => p.fileCount), [0, 1]);
});

test('only a seat that may file attaches: a bookkeeper is refused with the right it lacks', () => {
  const deps = world();
  const ws = book(deps, 'Muster Garten AG');
  const file = upload(deps, ws, 'X');
  const q1 = periods(deps, ws)[0].recordId;
  must(call(deps, 'invite_member', { workspaceId: ws, email: 'buch@muster.ch', role: 'bookkeeper', idempotencyKey: 'inv' }));
  const seat = must(call(deps, 'list_members', { workspaceId: ws })).members.find((m) => m.actorId === 'agent');
  must(call(deps, 'set_role', { workspaceId: ws, memberId: seat.memberId, role: 'bookkeeper' }));
  deps.actor = 'agent';
  const refused = link(deps, ws, file, q1, 'as-agent');
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'permission_denied', JSON.stringify(refused));
  deps.actor = 'studio';
  assert.equal(periods(deps, ws)[0].fileCount, 0);
});

test('the list takes a filed filter, and refuses one that is no yes or no', () => {
  const deps = world();
  const ws = book(deps, 'Muster Druck AG');
  must(call(deps, 'vat_mark_filed', { workspaceId: ws, period: '2026-Q1', idempotencyKey: 'f1' }));
  assert.deepEqual(periods(deps, ws, { filed: true }).map((p) => p.label), ['2026-Q1']);
  assert.deepEqual(periods(deps, ws, { filed: false }).map((p) => p.label), ['2026-Q2', '2026-Q3', '2026-Q4']);
  assert.equal(call(deps, 'vat_periods', { workspaceId: ws, filed: 'ja' }).ok, false);
  const view = must(call(deps, 'create_saved_view', { workspaceId: ws, entityKind: 'vat_period', name: 'Offen', filters: { filed: false }, idempotencyKey: 'v' })).savedView.viewId;
  assert.deepEqual(periods(deps, ws, { savedViewId: view }).map((p) => p.label), ['2026-Q2', '2026-Q3', '2026-Q4']);
});

test('a book from before the record opens and knows its periods', () => {
  const deps = world();
  const ws = book(deps, 'Muster Alt AG');
  deps.store.db.exec('DROP VIEW vat_filing_period_record');
  deps.store.db.exec(SCHEMA_SQL); // what every open runs
  must(link(deps, ws, upload(deps, ws, 'X'), periods(deps, ws)[0].recordId));
});
