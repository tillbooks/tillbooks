// @ts-nocheck
/** An invented company, its owner and its members, for the tests of the reading right of rules (G01 US-G01.8). Synthetic by construction. */
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { storeLegacyRule } from '../agent/legacy-rule.mjs';

export const call = (deps, verb, input) => JSON.parse(callTool(deps, verb, input).content[0].text);
let n = 0;
export const key = () => `rr-${++n}`;
export function must(r, what = 'call') {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 400)}`);
  return r;
}

export const RULES = ['manage_automations', 'read_automations', 'tasks.read', 'tasks.write'];
export const CONTACTS = [...RULES, 'read_master_data'];
export const SALES = [...RULES, 'read_sales'];

export function company(deps, name) {
  const { workspaceId } = mintWorkspace(deps, name, key());
  const owner = { ...deps, actor: 'studio' };
  const own = (verb, input = {}) => must(call(owner, verb, { workspaceId, ...input }), verb);
  const role = (title, capabilities) => {
    const r = own('define_role', { name: title, capabilities, idempotencyKey: key() });
    return r.roleId ?? r.role?.id ?? r.id;
  };
  const seat = (login, capabilities) => {
    const email = `${login}@muster.example`;
    const { token } = own('invite_member', { email, role: role(`Rolle ${login}`, capabilities), idempotencyKey: key() });
    must(call({ ...deps, ...resolveServedActor(deps.store, email) }, 'accept_invite', { token }), 'accept');
    return { ...deps, ...resolveServedActor(deps.store, email) };
  };
  const input = (event, reads, condition = null, extra = {}) => ({
    workspaceId,
    name: `${event} ${reads} ${key()}`,
    trigger: { event, ...extra },
    condition,
    action: { tool: 'tasks_create', inputTemplate: { title: `Notiz ${reads}`, assigneeUserId: 'studio' } },
  });
  return {
    deps,
    owner,
    workspaceId,
    own,
    role,
    seat,
    // A member's role is changed the product's way, so the right is gone for real.
    give: (who, capabilities) => own('set_role', { memberId: own('list_members').members.find((m) => m.actorId === who.actor).memberId, role: role(`Neu ${key()}`, capabilities), idempotencyKey: key() }),
    save: (who, ...rule) => call(who, 'create_automation_rule', { ...input(...rule), idempotencyKey: key() }),
    /** A rule from before the check at save. */
    stored: (who, ...rule) => storeLegacyRule(who, input(...rule)).rule.ruleId,
    contact: (title) => own('create_contact', { partyRole: 'customer', name: title, idempotencyKey: key() }),
    tasks: () => deps.store.db.prepare('SELECT title FROM task WHERE workspace_id = ? ORDER BY rowid').all(workspaceId).map((t) => t.title),
    runs: (who = owner) => must(call(who, 'list_automation_runs', { workspaceId }), 'runs').runs.filter((r) => !r.ruleId.startsWith('builtin:')),
    rule: (ruleId, who = owner) => must(call(who, 'get_automation_rule', { workspaceId, ruleId }), 'rule').rule,
  };
}
export const book = (name) => company(freshDeps(), name);
export const NAME = '{{result.contact.name}}';
export const FIRST = (run) => [run.status, run.errorCode, run.refusedRight ?? null];

/** A draft invoice, ready to be issued. */
export function invoice(b) {
  b.own('vat_seed_defaults');
  b.own('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  b.own('set_creditor_profile', { creditorName: 'Status AG', address: { street: 'Seeweg', buildingNo: '2', zip: '8000', town: 'Zürich', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  const c = b.own('create_contact', { partyRole: 'customer', name: 'Frei Erfunden AG', address: { street: 'Gasse', houseNo: '1', zip: '3000', city: 'Bern', country: 'CH' }, idempotencyKey: key() });
  return b.own('create_document', { type: 'invoice', contactId: c.contact.id, currency: 'CHF', dueDate: '2026-09-01', lines: [{ description: 'Beratung', unitPriceMinor: 12300, taxCode: 'UST81' }], idempotencyKey: key() }).document.id;
}
