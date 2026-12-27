/**
 * A46 K2 (§4.1, §3.4): the group-settings seam and the group's grants.
 *
 * A group key (`holder: 'group'` on its `SettingDef`) is stored in `group_setting`, set by `group_setting_set`
 * (`group.managers`, audited in `group_audit`) and read by group verbs through `groupSetting`. The def comes from the
 * one registry (`settingDef`), so its schema and its `humanOnly` judge the group verb exactly as they judge
 * `settings_set` for a company key: a governed seat never sets a `humanOnly` key (`human_only`, naming it), so
 * `group.agent_managers` `allow` lets an agent hold `group.managers` for the structure verbs, never set a money key.
 *
 * `group_grant_set` writes one `group_grant` row (or deletes it), with the `group_audit.seq` of its call
 * (`audit_seq`), so a grant made before the last switch of `group.agent_managers` to `allow` is never honoured
 * again unseen (no silent revival, §3.4).
 */
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { settingDef } from '../settings/registry.js';
import type { SettingDef } from '../settings/registry.js';
import type { GroupCtx } from './groupCtx.js';
import { GROUP_RIGHTS } from './schema.js';
import type { GroupPort } from './port.js';

type Value = string | number | boolean;

/** The value of a group key in `groupId`: its stored value, else the registry default. */
export function groupSettingOf(port: GroupPort, groupId: string, key: string): Value {
  const def = settingDef(key);
  const row = port.setting(groupId, key);
  if (row !== undefined) {
    const parsed = JSON.parse(row.valueJson) as unknown;
    if (typeof parsed === 'string' || typeof parsed === 'number' || typeof parsed === 'boolean') return parsed;
  }
  return def === undefined ? '' : def.default;
}

/** `groupSetting(gctx, key)`: the value in force of a group key in the verb's own group. */
export function groupSetting(gctx: GroupCtx, key: string): Value {
  return groupSettingOf(gctx.port, gctx.groupId, key);
}

/** The values of a list key (`group.fx_rate_types`): comma separated, trimmed, never empty entries. */
export function listValue(value: Value): string[] {
  return String(value)
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

/** The rank of a depth value in the key's own order (off, view, intercompany, consolidation). */
function depthRank(value: Value): number {
  const def = settingDef('group.depth');
  return def !== undefined && def.schema.type === 'enum' ? def.schema.values.indexOf(String(value)) : -1;
}

/**
 * The depth a K2 group write needs (US-A46.1): below it the write refuses `invalid_input` (field `group.depth`,
 * reason `group_depth`, naming the level needed). The levels are cumulative.
 */
export function needDepth(gctx: GroupCtx, need: 'view' | 'intercompany' | 'consolidation'): Result | undefined {
  const depth = groupSetting(gctx, 'group.depth');
  if (depthRank(depth) >= depthRank(need)) return undefined;
  return err('invalid_input', { field: 'group.depth', reason: 'group_depth', needs: need, depth });
}

/** Does `value` fit the group key's schema? A list key's entries must come from its default's list. */
function fits(def: SettingDef, value: unknown): value is Value {
  const schema = def.schema;
  switch (schema.type) {
    case 'enum':
      return typeof value === 'string' && schema.values.includes(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value) && value >= schema.min && value <= schema.max;
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) && value >= schema.min && value <= schema.max;
    case 'string': {
      if (typeof value !== 'string' || value.length > schema.maxLength) return false;
      const allowed = listValue(def.default);
      const picked = listValue(value);
      return picked.length > 0 && new Set(picked).size === picked.length && picked.every((v) => allowed.includes(v));
    }
  }
}

/** `group_setting_set(groupId, key, value)`: one group key, `group.managers`, a person for a `humanOnly` key. */
export function groupSettingSet(gctx: GroupCtx, input: { key?: unknown; value?: unknown }): Result {
  if (typeof input.key !== 'string' || input.key.length === 0) return err('invalid_input', { field: 'key' });
  const def = settingDef(input.key);
  if (def === undefined) return err('unknown_setting', { key: input.key });
  if (def.holder !== 'group') return err('invalid_input', { field: 'key', reason: 'company_key', verb: 'settings_set' });
  if (def.humanOnly === true && !gctx.person) {
    return err('human_only', { key: def.key, reason: 'only a person may change this setting' });
  }
  if (!fits(def, input.value)) return err('invalid_input', { field: 'value', key: def.key });
  const value = def.schema.type === 'string' ? listValue(input.value).join(',') : input.value;
  const before = groupSetting(gctx, def.key);
  if (before === value) return ok({ key: def.key, value, unchanged: true });
  gctx.port.writeSetting(gctx.groupId, def.key, JSON.stringify(value), gctx.actor, gctx.clock.now(), gctx.auditSeq());
  // §3.4 (r7): a switch to `allow` honours no grant made before it; the answer names the governed seats whose rows
  // stay dormant until a person grants them again.
  if (def.key === 'group.agent_managers' && value === 'allow') {
    const dormantGrants = gctx.port
      .grants(gctx.groupId)
      .filter((g) => g.right === 'group.managers' && gctx.governed(g.seat))
      .map((g) => g.seat);
    return ok({ key: def.key, value, unchanged: false, dormantGrants });
  }
  return ok({ key: def.key, value, unchanged: false });
}

/**
 * Is `seat`'s grant of `right` honoured in `groupId` (§3.4)? A person's row always is. A governed seat's
 * `group.managers` row only while `group.agent_managers` reads `allow`, and only when the row was written after the
 * key last became `allow` (its `audit_seq` above the setting's); a row with no `audit_seq` (written by hand) never is.
 */
export function grantHonoured(port: GroupPort, groupId: string, seat: string, right: string, governed: boolean): boolean {
  const row = port.grantRow(groupId, seat, right);
  if (row === undefined) return false;
  if (!governed || right !== 'group.managers') return true;
  if (groupSettingOf(port, groupId, 'group.agent_managers') !== 'allow') return false;
  if (row.auditSeq === null) return false;
  const switched = port.setting(groupId, 'group.agent_managers');
  return row.auditSeq > (switched?.auditSeq ?? 0);
}

/** `group_grant_set(groupId, seat, right, revoke?)`: person only (the builder), `group.managers`. */
export function groupGrantSet(gctx: GroupCtx, input: { seat?: unknown; right?: unknown; revoke?: unknown }): Result {
  const seat = input.seat;
  if (typeof seat !== 'string' || seat.trim().length === 0 || seat.length > 200) return err('invalid_input', { field: 'seat' });
  const right = input.right;
  if (typeof right !== 'string' || !(GROUP_RIGHTS as readonly string[]).includes(right)) return err('invalid_input', { field: 'right', allowed: [...GROUP_RIGHTS] });
  if (input.revoke !== undefined && typeof input.revoke !== 'boolean') return err('invalid_input', { field: 'revoke' });
  // D202: a person never grants more than it holds itself.
  if (right === 'group.view' && !gctx.port.hasGrant(gctx.groupId, gctx.actor, 'group.view')) return err('permission_denied', {});
  if (input.revoke === true) {
    const existed = gctx.port.deleteGrant(gctx.groupId, seat, right);
    return ok({ seat, right, revoked: true, unchanged: !existed });
  }
  if (right === 'group.managers' && gctx.governed(seat) && groupSetting(gctx, 'group.agent_managers') !== 'allow') {
    return err('human_only', { reason: 'group_managers_person_only', seat });
  }
  gctx.port.writeGrant(gctx.groupId, seat, right, gctx.actor, gctx.clock.now(), gctx.auditSeq());
  return ok({ seat, right, granted: true });
}
