// @ts-nocheck
// D243 R04: the shared world of the counter sale suites. SYNTHETIC DATA ONLY.
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, workspaceId, name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });

function posWorld(name = 'Holzwerkstatt Lindenhof GmbH', opts = {}) {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, name);
  const h = { ...deps, actor: 'studio' };
  const c = (verb, input = {}) => call(h, workspaceId, verb, input);
  assert.equal(c('vat_seed_defaults', {}).ok, true);
  assert.equal(c('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }).ok, true);
  let n = 0;
  const set = (key, value) => {
    const r = c('settings_set', { key, value, idempotencyKey: `set-${key}-${n++}` });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  if (opts.enable !== false) set('pos.enabled', 'on');
  const linesOf = (entryId) =>
    deps.store.db
      .prepare('SELECT a.number, NULLIF(l.debit_minor, 0) AS debit, NULLIF(l.credit_minor, 0) AS credit, l.tax_code FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number, l.debit_minor, l.credit_minor')
      .all(entryId);
  const count = (table) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId).n;
  return { deps, workspaceId, accId, h, c, set, linesOf, count };
}

export { posWorld };
