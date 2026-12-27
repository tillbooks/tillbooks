// @ts-nocheck
/**
 * G01 US-G01.8, THE MEASURE OF THE READING RIGHT: AN AUTOMATION READS NOTHING THE PAGE IT ASKS FOR DOES NOT SHOW.
 *
 * Each write verb with a scenario is run once, whether it raises an event or only travels inside one (a status change, a
 * stock change, a decided Vorschlag). Then a member who holds only the right of its page opens everything they may, and
 * every value a rule could copy with that right is looked for in what they saw. The value decides, never the name: checks
 * by name missed a credit note in the sale of an asset and the free stock in a confirmed order. It sees what the
 * scenarios of the contract produce; `answer-names.test.mjs` and `read-right.test.mjs` hold the rest.
 *
 * Shared by `rule-reads-its-page-*.test.mjs`, which split the verbs so that no file runs long.
 *
 * SYNTHETIC BY CONSTRUCTION: the invented companies of the conformance contract.
 */
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { ACTIONS } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { requiredCapabilitiesFor } from '../../dist/core/access/actionCapabilities.js';
import { CAPABILITY_IDS } from '../../dist/core/access/capabilities.js';
import { missingRightOf, pageOfVerb, rightsToRead } from '../../dist/core/automation/eventReads.js';
import { SCENARIOS, fixture, seatFor } from './conformance-contract.mjs';
import { saidByTheAct } from './rule-page-said-by-the-act.mjs';

const call = (deps, verb, input) => JSON.parse(callTool(deps, verb, input).content[0].text);
const needs = (verb) => {
  try {
    return requiredCapabilitiesFor(verb, {});
  } catch {
    return ['?'];
  }
};
const READS = ACTIONS.filter((a) => a.kind === 'read' && a.inputSchema.required.includes('workspaceId') && typeof a.run === 'function');

/** Every value of an answer with its path; a list keeps no index. */
function values(node, visit, path = '') {
  if (node === null || node === undefined) return;
  if (typeof node !== 'object') visit(path, node);
  else for (const [key, value] of Object.entries(node)) values(value, visit, Array.isArray(node) ? path : path === '' ? key : `${path}.${key}`);
}
/** `true`, a small count and a flag are in every answer, so finding one proves nothing. */
const tells = (value) => typeof value === 'string' ? value !== '' : typeof value === 'number' && Math.abs(value) >= 13;

/** A value for a required filter: one the answer or the input named so, any id, or the year of the fixture. */
function guesses(read, field, named, ids) {
  const known = [...(named[field] ?? [])].slice(0, 6);
  if (/id$/i.test(field)) return [...new Set([...known, ...[...ids].slice(0, 25)])];
  if (known.length > 0) return known;
  const { enum: words } = read.inputSchema.properties[field];
  if (words !== undefined) return words;
  if (/from|start/i.test(field)) return ['2026-01-01'];
  if (/^to$|end|asOf|date|day/i.test(field)) return ['2026-12-31'];
  if (/period/i.test(field)) return ['2026-07', '2026-Q1', '2026'];
  return /year/i.test(field) ? [2026] : [];
}

const stems = (name) => new Set(name.split('_').map((word) => word.replace(/s$/, '')));

/** What a rule needs for `path` of a call of `verb` that an event without a page of its own carries: the page of the verb alone. */
const needsFor = (verb, input, path) => rightsToRead('document.status_changed', [path], {}, () => ({ verb, input }));
/** The rights that meet these needs, one per need. */
const PAGE_RIGHT = { all_claims: 'hr.manage' };

/** The values a member with only the page's right may copy and cannot find, or null for a verb whose answer only the owner reads. */
export async function unseenOf(action) {
  const fx = fixture();
  try {
    const input = SCENARIOS[action.name](fx);
    const rights = [...new Set(pageOfVerb(action.name, input).map((need) => PAGE_RIGHT[need] ?? need))];
    if (rights.includes('every_right')) return null;
    const answer = await action.run(seatFor(fx, action.name), input);
    assert.equal(answer.ok, true, `${action.name}: ${JSON.stringify(answer).slice(0, 300)}`);
    const { workspaceId } = fx;
    const reader = { holds: (right) => rights.includes(right), hidesRates: false };
    const typed = new Set();
    values(input, (path, value) => typed.add(String(value)));
    const wanted = new Map();
    for (const [side, said] of [['result', answer], ['input', input]]) {
      values(said, (path, value) => {
        const full = `${side}.${path}`;
        if (path === 'ok' || path === 'workspaceId' || !tells(value) || saidByTheAct(action.name, side === 'result' ? path : full)) return;
        // The act's own words, not the record's: its key, why it was done, by whom, and the digest of what the caller had seen.
        if (/^(?:idempotencyKey|reason|actor|seen|intent|mode|expect\w*Sha256)$/.test(path)) return;
        // A file is held back by its name, before any page is asked (`contentNeeds`).
        if (/(?:Base64|tokenOnce|^token|^xml|^csv|^content)$/.test(path)) return;
        // An id the act just made names a record and says nothing of it.
        if (typeof value === 'string' && /^[a-z]+(?:_[a-z0-9]+)*_\d+$/.test(value) && !typed.has(value)) return;
        if (missingRightOf(needsFor(action.name, input, full), reader) === undefined) wanted.set(full, String(value));
      });
    }
    if (wanted.size === 0) return [];
    const owner = (verb, more) => {
      const r = call({ ...fx.deps, actor: 'studio' }, verb, { workspaceId, ...more });
      assert.equal(r.ok, true, `${action.name}, ${verb}: ${JSON.stringify(r).slice(0, 300)}`);
      return r;
    };
    const role = owner('define_role', { name: 'Nur die Seite', capabilities: rights, idempotencyKey: 'page-role' });
    const { token } = owner('invite_member', { email: 'seite@muster.example', role: role.roleId ?? role.role?.id ?? role.id, idempotencyKey: 'page-invite' });
    const seat = () => ({ ...fx.deps, ...resolveServedActor(fx.deps.store, 'seite@muster.example') });
    assert.equal(call(seat(), 'accept_invite', { token }).ok, true);
    const member = seat();
    const named = {};
    const ids = new Set();
    for (const source of [input, answer]) {
      values(source, (path, value) => {
        if (typeof value !== 'string') return;
        const field = path.split('.').at(-1);
        (named[field] ??= new Set()).add(value);
        if (/id$/i.test(field) && /^[a-z_]+_\w+$/.test(value)) ids.add(value);
      });
    }
    const look = (verb, filter) => {
      const seen = new Set();
      const r = call(member, verb, { workspaceId, ...filter });
      if (r.ok) values(r, (path, value) => seen.add(String(value)));
      for (const [path, value] of wanted) if (seen.has(value)) wanted.delete(path);
    };
    // The reads that sound like the verb come first: most values are found there, and the rest need not be opened.
    const sounds = (name) => name.split('_').filter((word) => stems(action.name).has(word.replace(/s$/, ''))).length;
    for (const read of [...READS].sort((a, b) => sounds(b.name) - sounds(a.name))) {
      if (wanted.size === 0) break;
      if (!needs(read.name).every((right) => rights.includes(right))) continue;
      let filters = [{}];
      for (const field of read.inputSchema.required.filter((f) => f !== 'workspaceId')) {
        filters = filters.flatMap((f) => guesses(read, field, named, ids).map((value) => ({ ...f, [field]: value }))).slice(0, 60);
      }
      for (const filter of filters) if (wanted.size > 0) look(read.name, filter);
      const wider = Object.fromEntries(['includeClosed', 'includeArchived'].filter((f) => f in read.inputSchema.properties).map((f) => [f, true]));
      if (Object.keys(wider).length > 0 && filters.length > 0) look(read.name, { ...filters[0], ...wider });
      if (filters.length === 1 && 'id' in read.inputSchema.properties && !('id' in filters[0])) for (const id of [...ids].slice(0, 10)) look(read.name, { ...filters[0], id });
    }
    return [...wanted].map(([path, value]) => `${action.name}: ${path} (${value.slice(0, 40)}) is open with ${rights.join(', ')}, and no page of that right shows it`);
  } finally {
    fx.deps.store.close();
  }
}

/** Verbs a member cannot be let into the company after, so nothing can be compared. */
const NOBODY_GETS_IN = new Set(['archive_workspace', 'create_workspace', 'bootstrap_workspace']);

export const measurable = () => ACTIONS.filter((a) => a.kind === 'write' && SCENARIOS[a.name] !== undefined && !NOBODY_GETS_IN.has(a.name) && a.inputSchema.required.includes('workspaceId'));

/** Every `of`-th verb from `shard`: the complaints, and how many verbs were compared. */
export async function measure(shard, of) {
  const unseen = [];
  let measured = 0;
  for (const [i, action] of measurable().entries()) {
    if (i % of !== shard) continue;
    const found = await unseenOf(action);
    if (found === null) continue;
    unseen.push(...found);
    measured += 1;
  }
  return { unseen, measured };
}
