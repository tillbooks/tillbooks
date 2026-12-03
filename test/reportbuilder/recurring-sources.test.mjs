// @ts-nocheck
/**
 * D234 W4, A12 US-A12.35 (list-export): the Report Builder sources `recurring_schedules` and `retainers`. A report
 * over either renders exactly what the list read computes (the anti-drift contract), as CSV; an empty list exports
 * the header row. Synthetic book (Atelier Feldmann GmbH).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { csvField } from '../../dist/core/reportbuilder/render.js';

function caller(deps, workspaceId) {
  return (name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });
}

function csvRows(base64) {
  const text = Buffer.from(base64, 'base64').toString('utf8').replace(/^﻿/, '');
  return text
    .split(/\r?\n/)
    .filter((l) => l.length > 0)
    .map((l) => l.split(/[;,]/));
}

test('the Serien source lists every Serie as list_recurring_schedules does; an empty book exports the header', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Atelier Feldmann GmbH', 'rs-ws');
  const call = caller(deps, workspaceId);
  const sources = call('reports_sources', {});
  assert.equal(sources.ok, true, JSON.stringify(sources));
  assert.ok(sources.sources.some((s) => s.id === 'recurring_schedules'));
  assert.ok(sources.sources.some((s) => s.id === 'retainers'));

  const empty = call('reports_save', { name: 'Serien', source: 'recurring_schedules', columns: ['name', 'status'], idempotencyKey: 'rs-save-0' });
  assert.equal(empty.ok, true, JSON.stringify(empty));
  const none = call('reports_run', { reportId: empty.report.id, idempotencyKey: 'rs-run-0' });
  assert.equal(none.ok, true, JSON.stringify(none));
  assert.equal(csvRows(none.contentBase64).length, 1, 'the header row only');

  const contact = call('create_contact', { partyRole: 'customer', name: 'Gärtnerei Lindenhof', idempotencyKey: 'rs-c' }).contact.id;
  for (const [i, name] of ['Gartenpflege', 'Hecke schneiden'].entries()) {
    const s = call('create_recurring_schedule', {
      name,
      contactId: contact,
      lines: [{ description: name, unitPriceMinor: 42000 }],
      interval: 'monthly',
      anchorDate: '2026-08-01',
      idempotencyKey: `rs-s-${i}`,
    });
    assert.equal(s.ok, true, JSON.stringify(s));
  }
  const run = call('reports_run', { reportId: empty.report.id, idempotencyKey: 'rs-run-1' });
  const rows = csvRows(run.contentBase64);
  const listed = call('list_recurring_schedules', {}).schedules.map((s) => [s.name, s.status]);
  assert.deepEqual(rows.slice(1), listed, 'the report renders exactly what the list computes');
  assert.equal(run.rowCount, 2);
});

test('the Mandate source lists every Mandat as retainer_list does', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Atelier Feldmann GmbH', 'rt-ws');
  const call = caller(deps, workspaceId);
  const contact = call('create_contact', { partyRole: 'customer', name: 'Gärtnerei Lindenhof', idempotencyKey: 'rt-c' }).contact.id;
  assert.equal(call('retainer_create', { contactId: contact, period: 'monthly', feeRappen: 150000, includedHours: 10, startsOn: '2026-08-01' }).ok, true);
  const saved = call('reports_save', { name: 'Mandate', source: 'retainers', columns: ['period', 'feeRappen', 'status'], idempotencyKey: 'rt-save' });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const run = call('reports_run', { reportId: saved.report.id, idempotencyKey: 'rt-run' });
  assert.equal(run.ok, true, JSON.stringify(run));
  assert.equal(run.rowCount, 1);
  const rows = csvRows(run.contentBase64);
  assert.equal(rows[1][0], 'monthly');
  assert.equal(rows[1][2], 'active');
});

test('a report field a spreadsheet would run as a formula is defused (CWE-1236); integers stay as they are', () => {
  assert.equal(csvField('=cmd|\' /C calc\'!A0'), '"\'=cmd|\' /C calc\'!A0"');
  for (const lead of ['+41', '-A1', '@SUM(A1)', '\tx', '\rx']) assert.equal(csvField(lead), `"'${lead}"`);
  assert.equal(csvField('-685000'), '-685000', 'a negative Rappen amount is not a formula');
  assert.equal(csvField('42000'), '42000');
  assert.equal(csvField('Gärtnerei, Lindenhof'), '"Gärtnerei, Lindenhof"');

  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Atelier Feldmann GmbH', 'rf-ws');
  const call = caller(deps, workspaceId);
  const contact = call('create_contact', { partyRole: 'customer', name: 'Gärtnerei Lindenhof', idempotencyKey: 'rf-c' }).contact.id;
  assert.equal(
    call('create_recurring_schedule', { name: '=HYPERLINK("x")', contactId: contact, lines: [{ description: 'x', unitPriceMinor: 100 }], interval: 'monthly', anchorDate: '2026-08-01', idempotencyKey: 'rf-s' }).ok,
    true,
  );
  const saved = call('reports_save', { name: 'Serien', source: 'recurring_schedules', columns: ['name'], idempotencyKey: 'rf-save' });
  const run = call('reports_run', { reportId: saved.report.id, idempotencyKey: 'rf-run' });
  const text = Buffer.from(run.contentBase64, 'base64').toString('utf8');
  assert.ok(text.includes('"\'=HYPERLINK(""x"")"'), text);
});
