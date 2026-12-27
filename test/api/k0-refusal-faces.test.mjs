// @ts-nocheck
/**
 * K0 (configuration benchmark): the NEW refusals answer the same on every face. The registry, MCP `callTool` and
 * REST get three identical worlds (pinned clock, same id sequence) and the same call:
 *  - transition_document on a quote another session accepted meanwhile: status_changed (expected, current, to);
 *  - config_apply with another package under a spent key whose N01 argument record is absent:
 *    idempotency_key_conflict (fields package).
 * posted_cancel_not_automatable is reached only inside an automation firing, never through a door; its shape
 * (fix.setting automation.cancel_posted) is held here on the shaper both doors use.
 *
 * SYNTHETIC BY CONSTRUCTION: every name and value is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { shapeRefusal } from '../../dist/api/refusal-shape.js';
import { fixture } from './conformance-contract.mjs';

const FACES = {
  registry: (deps, name, input) => getAction(name).run(deps, input),
  rest: (deps, name, input) => {
    const r = handleRest(name, input, deps);
    assert.equal(r.status, r.body.ok ? 200 : 422);
    return r.body;
  },
  mcp: (deps, name, input) => {
    const call = callTool(deps, name, input);
    const body = JSON.parse(call.content[0].text);
    assert.equal(call.isError, body.ok ? undefined : true);
    return body;
  },
};

/** A world per face, the person's seat; `run` is the face under test, `call` sets the world up. */
function worlds(build) {
  return Object.entries(FACES).map(([face, run]) => {
    const fx = fixture();
    fx.deps.actor = 'studio';
    const call = (name, input) => getAction(name).run(fx.deps, { workspaceId: fx.workspaceId, ...input });
    return { face, ...build({ fx, call, run: (name, input) => run(fx.deps, name, { workspaceId: fx.workspaceId, ...input }) }) };
  });
}

/** Only the refusal's own fields: the doors add the one shape (retryable, fix), the registry does not. */
const own = (r) => {
  const { retryable, fix, ...rest } = r;
  return rest;
};

test('status_changed: a quote accepted by another session is refused the same on every face, nothing written', () => {
  const out = worlds(({ fx, call, run }) => {
    const c = call('create_contact', { partyRole: 'customer', name: 'Wettlauf AG', idempotencyKey: 'k0f-contact' });
    const id = call('create_document', { type: 'quote', contactId: c.contact.id, lines: [{ unitPriceMinor: 15000 }], idempotencyKey: 'k0f-q' }).document.id;
    assert.equal(call('transition_document', { documentId: id, to: 'issued', idempotencyKey: 'k0f-i' }).ok, true);
    assert.equal(call('transition_document', { documentId: id, to: 'sent', idempotencyKey: 'k0f-s' }).ok, true);
    // The other session's write lands the moment this call opens its transaction (after its read).
    const store = fx.deps.store;
    const orig = store.tx.bind(store);
    let armed = true;
    store.tx = (fn) => {
      if (armed) {
        armed = false;
        store.db.prepare("UPDATE document SET status = 'accepted' WHERE workspace_id = ? AND id = ?").run(fx.workspaceId, id);
      }
      return orig(fn);
    };
    const result = run('transition_document', { documentId: id, to: 'declined', idempotencyKey: 'k0f-d' });
    store.tx = orig;
    const status = store.db.prepare('SELECT status FROM document WHERE workspace_id = ? AND id = ?').get(fx.workspaceId, id).status;
    return { result, status };
  });
  for (const { face, result, status } of out) {
    assert.equal(result.error, 'status_changed', `${face}: ${JSON.stringify(result)}`);
    assert.equal(result.expected, 'sent');
    assert.equal(result.current, 'accepted');
    assert.equal(result.to, 'declined');
    assert.equal(status, 'accepted', `${face}: the other session's status stands`);
    if (face !== 'registry') assert.equal(result.retryable, false, `${face}: read again first, never retry blind`);
  }
  assert.deepEqual(own(out[1].result), out[0].result, 'REST = registry');
  assert.deepEqual(own(out[2].result), out[0].result, 'MCP = registry');
});

test('idempotency_key_conflict: config_apply with another package under a key spent before N01, on every face', () => {
  const pkgOf = (days) => ({ format: 'till.config', formatVersion: 1, layers: { settings: { 'checklists.attention_window_days': days } } });
  const out = worlds(({ fx, call, run }) => {
    const d1 = call('config_diff', { package: pkgOf(20) });
    assert.equal(call('config_apply', { package: pkgOf(20), expectPreviewSha256: d1.previewSha256, idempotencyKey: 'k0f-a' }).ok, true);
    fx.deps.store.db.prepare("DELETE FROM idempotency_args WHERE workspace_id = ? AND caller_key = 'k0f-a'").run(fx.workspaceId);
    const d2 = call('config_diff', { package: pkgOf(25) });
    const result = run('config_apply', { package: pkgOf(25), expectPreviewSha256: d2.previewSha256, idempotencyKey: 'k0f-a' });
    const logRows = fx.deps.store.db.prepare('SELECT COUNT(*) AS n FROM config_apply_log WHERE workspace_id = ?').get(fx.workspaceId).n;
    return { result, logRows };
  });
  for (const { face, result, logRows } of out) {
    assert.equal(result.error, 'idempotency_key_conflict', `${face}: ${JSON.stringify(result)}`);
    assert.deepEqual(result.fields, ['package']);
    assert.equal(logRows, 1, `${face}: the second package applied nothing`);
    if (face !== 'registry') assert.equal(result.retryable, false);
  }
  assert.deepEqual(own(out[1].result), out[0].result, 'REST = registry');
  assert.deepEqual(own(out[2].result), out[0].result, 'MCP = registry');
});

test('posted_cancel_not_automatable carries the setting a person changes (fix.setting), not retryable', () => {
  const shaped = shapeRefusal({}, {
    ok: false,
    error: 'posted_cancel_not_automatable',
    documentId: 'doc_1',
    type: 'invoice',
    status: 'issued',
    origin: 'rule_1',
    setting: 'automation.cancel_posted',
    reason: 'synthetic',
  });
  assert.equal(shaped.retryable, false);
  assert.deepEqual(shaped.fix, { setting: 'automation.cancel_posted' });
});
