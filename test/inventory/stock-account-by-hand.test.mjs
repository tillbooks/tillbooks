// A move of the stock account that costs the book its valuation is made by a person, by hand, in the settings. Every other way
// (an agent, an approved Vorschlag, a revert, a package, an automation) is refused, and the refusal names the settings as the place
// and never tells anybody to take back what cannot be taken back (critic of 23.12.2026, M1 and M2). Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { withConfigChangeSet } from '../../dist/core/customization/package/ledger.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { company, must } from './run-baseline-helpers.mjs';

const KEY = 'inventory.control_account';
const HARMLESS = 'checklists.attention_window_days';

/** A company over the wire, with one goods receipt line of 10 pieces at CHF 100.00. */
function wired() {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace({ ...deps, actor: 'studio' }, 'Muster AG', 'ws');
  const db = deps.store.db;
  let n = 0;
  const key = () => `k${(n += 1)}`;
  const person = (verb, input = {}) => getAction(verb).run({ ...deps, actor: 'studio' }, { workspaceId, idempotencyKey: key(), ...input });
  const rest = (verb, input = {}) => handleRest(verb, { workspaceId, idempotencyKey: key(), ...input }, { ...deps, actor: 'agent' }).body;
  const mcp = (verb, input = {}) => JSON.parse(callTool({ ...deps, actor: 'agent' }, verb, { workspaceId, idempotencyKey: key(), ...input }).content[0].text);
  const acc = (number) => db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  const supplierContactId = must(person('create_contact', { partyRole: 'vendor', name: 'Muster Lieferant' })).contact.id;
  const itemId = must(person('create_item', { name: 'Musterware', defaultUnitPriceMinor: 2000, trackStock: true })).item.id;
  const defaultLocationId = must(person('stock_location_upsert', { name: 'Musterlager' })).location.id;
  const { poId } = must(person('po_upsert', { supplierContactId, lines: [{ itemId, qty: 10, unitPriceRappen: 10000 }] }));
  must(person('po_send', { poId }));
  const grId = must(person('goods_receipt_create', { poId, receivedAt: '2026-03-10', defaultLocationId })).goodsReceipt.id;
  const poLineId = db.prepare('SELECT id FROM po_line WHERE po_id = ?').get(poId).id;
  must(person('goods_receipt_upsert_lines', { grId, ops: [{ op: 'add', poLineId, qty: 10 }] }));
  must(person('goods_receipt_post', { grId }));
  const line = db.prepare('SELECT id FROM goods_receipt_doc_line WHERE gr_id = ?').get(grId).id;
  return {
    db, person, rest, mcp,
    freight: () => {
      const { id } = must(person('landed_cost_voucher_create', { costLines: [{ componentType: 'freight', amountMinor: 10000 }], targetGrLineIds: [line], effectiveDate: '2026-04-10', clearingAccountId: acc('2300') })).voucher;
      must(person('landed_cost_allocate_confirm', { voucherId: id }));
      return id;
    },
    closeYear: () => db.prepare("INSERT INTO period_lock (workspace_id, period, kind, locked_at, locked_by, reason) VALUES (?, '2026', 'hard', '2027-02-01', 'user_1', 'year_close')").run(workspaceId),
    drafts: () => db.prepare('SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ?').get(workspaceId).n,
    named: () => must(person('settings_get', { key: KEY })).setting.value,
    changes: () => db.prepare('SELECT COUNT(*) AS n FROM workspace_setting_change WHERE workspace_id = ? AND key = ?').get(workspaceId, KEY).n,
  };
}

const personOnly = (r, account = '1200') => {
  assert.deepEqual([r.ok, r.error, r.stockAccountNumber], [false, 'stock_account_person_only', account], JSON.stringify(r));
  assert.match(r.reason.en, /Only a person .* under Settings, "Inventory account"/);
  assert.match(r.reason['de-CH'], /nur ein Mensch, von Hand unter Einstellungen, «Konto für den Lagerbestand»/);
  assert.doesNotMatch(JSON.stringify(r), /take|reverse|zurück|stornier/i, 'no advice that may be impossible');
};

for (const closed of [false, true]) {
  test(`M1: an agent neither moves nor proposes it, over REST and MCP, with or without a reason (${closed ? 'closed' : 'open'} year)`, () => {
    const w = wired();
    const voucherId = w.freight();
    if (closed) {
      w.closeYear();
      assert.equal(w.person('landed_cost_reverse', { voucherId }).error, 'period_locked');
    }
    for (const call of [w.rest, w.mcp]) {
      for (const more of [{}, { reason: 'Neuer Kontenplan' }]) {
        personOnly(call('settings_set', { key: KEY, value: '1300', ...more }));
        personOnly(call('settings_set', { key: KEY, value: '1299', ...more }));
      }
      personOnly(call('call_tool', { name: 'settings_set', args: { workspaceId: w.db.prepare('SELECT id FROM workspace').get().id, key: KEY, value: '1300', idempotencyKey: `ct-${call.name}` } }));
      for (const claim of [{ actor: 'studio' }, { seat: 'person' }, { byHand: true }]) {
        assert.equal(call('settings_set', { key: KEY, value: '1300', reason: 'x', ...claim }).ok, false, 'who acts is the seat, not a field');
      }
    }
    assert.deepEqual([w.drafts(), w.changes(), w.named()], [0, 0, '1200']);

    const own = w.person('settings_set', { key: KEY, value: '1300' });
    assert.equal(own.error, closed ? 'reason_required' : 'stock_account_in_use', 'the person hears what applies');
    assert.equal(w.person('settings_set', { key: KEY, value: '1300', reason: 'Neuer Kontenplan' }).ok, closed);
  });
}

test('an agent resets nothing that costs the valuation; what is free it may still do', () => {
  const w = wired();
  must(w.person('settings_set', { key: KEY, value: '1300' }));
  w.freight();
  personOnly(w.rest('settings_reset', { key: KEY }), '1300');
  const free = wired();
  assert.notEqual(free.rest('settings_set', { key: KEY, value: '1300' }).ok, false, 'nothing is booked yet');
});

test('a Vorschlag drafted while the move was free moves nothing once freight stands there and a person approves it', () => {
  const w = wired();
  must(w.person('set_agent_dial', { capability: 'post', level: 'ask' }));
  const drafted = w.rest('settings_set', { key: KEY, value: '1300', reason: 'vom Agenten' });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  w.freight();
  w.closeYear();
  const approved = w.person('approve_drafted_action', { actionId: drafted.actionId });
  assert.equal(approved.ok, false, JSON.stringify(approved));
  assert.deepEqual([w.named(), w.changes()], ['1200', 0]);
});

test('M2: an approved revert an agent proposed puts back the harmless setting and leaves the stock account', () => {
  const w = wired();
  const pack = { format: 'till.config', formatVersion: 1, layers: { settings: { [KEY]: '1300', [HARMLESS]: 20 } } };
  const { previewSha256 } = must(w.person('config_diff', { package: pack }));
  const { changeSet } = must(w.person('config_apply', { package: pack, expectPreviewSha256: previewSha256 }));
  w.freight();
  w.closeYear();
  const proposed = w.rest('config_revert', { changeSet, reason: 'vom Agenten' });
  assert.equal(proposed.drafted, true, JSON.stringify(proposed));
  const done = w.person('approve_drafted_action', { actionId: proposed.actionId });
  assert.match(JSON.stringify(done), /stock_account_person_only/);
  assert.equal(w.named(), '1300');
  assert.notEqual(must(w.person('settings_get', { key: HARMLESS })).setting.value, 20);
});

test('a revert that puts back an account somebody once named is no change by hand either', () => {
  const w = wired();
  must(w.person('settings_set', { key: KEY, value: '1300' }));
  const pack = { format: 'till.config', formatVersion: 1, layers: { settings: { [KEY]: '1200', [HARMLESS]: 20 } } };
  const { previewSha256 } = must(w.person('config_diff', { package: pack }));
  const { changeSet } = must(w.person('config_apply', { package: pack, expectPreviewSha256: previewSha256 }));
  w.freight();
  const done = w.person('config_revert', { changeSet, reason: 'von der Person selbst' });
  assert.match(JSON.stringify(done), /stock_account_person_only/);
  assert.doesNotMatch(JSON.stringify(done), /stock_account_in_use/);
  assert.equal(w.named(), '1200');
  assert.notEqual(must(w.person('settings_get', { key: HARMLESS })).setting.value, 20, 'the rest is put back');
});

test('a package names the settings as the place and applies nothing', () => {
  const w = wired();
  w.freight();
  const pack = { format: 'till.config', formatVersion: 1, layers: { settings: { [KEY]: '1300', [HARMLESS]: 20 } } };
  const diff = must(w.person('config_diff', { package: pack }));
  assert.deepEqual(diff.refusals.map((r) => r.code), ['stock_account_person_only']);
  assert.equal(w.person('config_apply', { package: pack, expectPreviewSha256: diff.previewSha256 }).ok, false);
  assert.equal(w.named(), '1200');
});

test('an automation fires under the name of its author and is still no person', () => {
  const b = company();
  b.manual('1200', '2800', 100000, '2026-01-01', 'Eröffnung');
  const move = (idempotencyKey) => settingsSet(b.ctx, { key: KEY, value: '1300', reason: 'Regel', idempotencyKey });
  const { result } = withConfigChangeSet(b.ctx, { source: 'automation', sourceRef: 'rule_1', firing: 'event' }, () => move('rule'));
  personOnly(result);
  must(move('hand'));
});
