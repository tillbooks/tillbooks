// @ts-nocheck
/** An invented shop with a Kassenbuch, for the suites that check what a cash entry warns of. Synthetic data only. */
import assert from 'node:assert/strict';
import { getAction } from '../../dist/api/registry.js';
import { businessDayOf } from '../../dist/core/cash/count/day.js';
import { makeContext } from '../../dist/core/context.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

export function world() {
  const deps = { ...freshDeps(), actor: 'studio' };
  const build = (name, key) => {
    const { workspaceId, accId } = mintWorkspace(deps, name, key);
    const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
    assert.equal(call('vat_seed_defaults', {}).ok, true);
    assert.equal(call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }).ok, true);
    const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
    const count = (table) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId).n;
    return { deps, workspaceId, accId, call, count, today: businessDayOf(ctx, deps.clock.now()) };
  };
  return { ...build('Beispiel Laden GmbH', 'ws'), other: () => build('Beispiel Atelier GmbH', 'ws-2') };
}
