/**
 * A merge that moves a creditor bank profile drafts under `pay` (US-C00.8, K1 paper critic finding 5).
 *
 * `contacts_merge` moves the source's IBAN onto a target that has none (the bank-profile clash in
 * `CONTACT_REF_CLASSES`, src/core/sales/contactMerge.ts). That decides who every later payment run pays
 * at, which `set_creditor_bank_profile` drafts under `pay` (D65). The merge's own tier is `erase`, which
 * the owner may set to `auto` on its own, so without the book-keyed rule an agent could redirect a
 * human's payable IBAN onto a contact it had just created, with no Vorschlag.
 *
 * HOW IT BITES: delete the `pay` book-keyed `contacts_merge` rule from `INPUT_KEYED_DIAL_RULES`
 * (src/core/agent/dialMap.ts) and the first test's merge executes on both faces.
 *
 * SYNTHETIC BY CONSTRUCTION: invented names; the published SIX sample IBAN.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const SAMPLE_IBAN = 'CH9300762011623852957';
const rest = (deps, name, input) => handleRest(name, input, deps).body;
const mcp = (deps, name, args) => JSON.parse(callTool(deps, name, args).content[0].text);
const human = (deps, name, input) => getAction(name).run({ ...deps, actor: 'studio' }, input);

function world(seed, { targetProfile }) {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Zahlung GmbH', `${seed}-ws`);
  const dial = human(deps, 'set_agent_dial', { workspaceId, capability: 'erase', level: 'auto', idempotencyKey: `${seed}-dial` });
  assert.equal(dial.ok, true, JSON.stringify(dial));
  const x = human(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Lieferant X AG', idempotencyKey: `${seed}-x` });
  const y = human(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Ganz Andere GmbH', idempotencyKey: `${seed}-y` });
  const cbp = human(deps, 'set_creditor_bank_profile', { workspaceId, vendorId: x.contact.id, iban: SAMPLE_IBAN, idempotencyKey: `${seed}-cbp` });
  assert.equal(cbp.ok, true, JSON.stringify(cbp));
  if (targetProfile) {
    const own = human(deps, 'set_creditor_bank_profile', { workspaceId, vendorId: y.contact.id, iban: 'CH5604835012345678009', idempotencyKey: `${seed}-cbp-y` });
    assert.equal(own.ok, true, JSON.stringify(own));
  }
  const profileOwner = () =>
    deps.store.db.prepare('SELECT contact_id AS c FROM creditor_bank_profile WHERE workspace_id = ? AND iban = ?').get(workspaceId, SAMPLE_IBAN).c;
  return { deps, workspaceId, x: x.contact.id, y: y.contact.id, profileOwner };
}

for (const [face, call] of [
  ['REST', (deps, input) => rest(deps, 'contacts_merge', input)],
  ['MCP', (deps, input) => mcp(deps, 'contacts_merge', input)],
]) {
  test(`${face}: with erase=auto, an agent's merge that moves an IBAN drafts under pay and moves nothing`, () => {
    const w = world(`mbp-${face}`, { targetProfile: false });
    const res = call(w.deps, { workspaceId: w.workspaceId, sourceId: w.x, targetId: w.y, idempotencyKey: 'mbp-merge' });
    assert.equal(res.drafted, true, JSON.stringify(res));
    assert.equal(res.dialCapability, 'pay');
    assert.equal(w.profileOwner(), w.x, 'the IBAN still belongs to the vendor a person set it on');
    w.deps.store.close();
  });
}

test('with erase=auto, a merge where the target keeps its own IBAN executes as erase allows', () => {
  const w = world('mbp-two', { targetProfile: true });
  const res = rest(w.deps, 'contacts_merge', { workspaceId: w.workspaceId, sourceId: w.x, targetId: w.y, idempotencyKey: 'mbp-merge' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.drafted, undefined);
  assert.equal(res.merged.bankProfileKept, 'target');
  assert.equal(w.profileOwner(), w.x, 'two profiles: the duplicate keeps its own, the survivor\'s IBAN decides');
  w.deps.store.close();
});

test('the approval of the drafted merge runs it as the approving person, the IBAN moved', () => {
  const w = world('mbp-appr', { targetProfile: false });
  const drafted = rest(w.deps, 'contacts_merge', { workspaceId: w.workspaceId, sourceId: w.x, targetId: w.y, idempotencyKey: 'mbp-merge' });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  const approved = human(w.deps, 'approve_drafted_action', { workspaceId: w.workspaceId, actionId: drafted.actionId });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(w.profileOwner(), w.y);
  w.deps.store.close();
});
