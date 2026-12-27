/**
 * G24 K1 (US-G24.1, D305): THE ONE RESOLVER, as far as the layers that exist today.
 *
 * The written order is: TILL default, group standard, company, document kind, contact, the single act. Today two
 * layers exist: the TILL default (the settings registry's `default`, the standard form, no field) and the company's
 * stored value. The group layer exists only for group keys (`holder: 'group'`, A46), which a company never inherits
 * (US-G24.7 is Later); kind, contact and the single act arrive with K8 and later slices, each as a slot here.
 *
 * `config_resolve` answers the value in force for one object and the layer it came from:
 *  - `default`: nothing valid is stored (a stored value that no longer fits its schema is ignored, as `getSetting`
 *    ignores it, and the answer says `stale`);
 *  - `profile`: the latest act on it was the apply of a profile package (`team`, `gruppe`, `grossbetrieb`);
 *  - `package`: the latest act on it was the apply of another package (its `meta.id`, else the digest's first 12);
 *  - `own`: anything else the company stored (a direct act, a revert, or a value stored before the ledger existed).
 *
 * The objects are the package layers' paths, the ones `config_diff` uses: `settings.<key>` (a bare registry key reads
 * as one), `forms.<kind>`, `fields.<kind>.<key>`. Anything else is `unknown_config_object`. A pure read.
 */

import type { WorkspaceContext } from '../../context.js';
import { ok, err, type Result } from '../../result.js';
import { settingDef } from '../../settings/registry.js';
import { settingInForce } from '../../settings/settings.js';
import { formDef } from '../forms/defs.js';
import { admissibleStoredLayout, EMPTY_LAYOUT } from '../forms/layouts.js';
import { currentFieldStateJson } from '../fields.js';
import { latestChangeFor } from '../package/ledger.js';
import { readCapabilityForKind } from '../../access/actionCapabilities.js';
import { PROFILE_IDS } from '../package/profiles.js';

/** The layers a value can come from (§H-ENUM, single point). */
export const CONFIG_SOURCES = ['default', 'profile', 'package', 'own'] as const;
export type ConfigSourceLayer = (typeof CONFIG_SOURCES)[number];

export type ConfigResolveOk = {
  object: string;
  value: unknown;
  source: ConfigSourceLayer;
  /** The package or profile the value came from (`source` `package` or `profile`), else null. */
  packageName: string | null;
  /** Who stored the value and when (null for `default`). */
  setBy: string | null;
  setAt: string | null;
  /** The ledger's change set that stored it; null for `default` or a value stored before the ledger. */
  changeSet: string | null;
  /** A stored value this build ignores (it no longer fits); the default applies. */
  stale: boolean;
};

function attribution(
  ctx: WorkspaceContext,
  object: string,
  storedJson: string | null,
  stamp: { by: string | null; at: string | null },
): Pick<ConfigResolveOk, 'source' | 'packageName' | 'setBy' | 'setAt' | 'changeSet'> {
  const latest = latestChangeFor(ctx, object);
  // The ledger's word counts only while it still describes what is stored (a change outside the ledger, an older
  // build or a system pin, leaves the stored value as the company's own).
  if (latest === undefined || latest.after_json !== storedJson) {
    return { source: 'own', packageName: null, setBy: stamp.by, setAt: stamp.at, changeSet: null };
  }
  if (latest.source === 'package') {
    const name = latest.package_name ?? (latest.source_ref ?? '').slice(0, 12);
    const profile = latest.package_name !== null && (PROFILE_IDS as readonly string[]).includes(latest.package_name);
    return { source: profile ? 'profile' : 'package', packageName: name, setBy: latest.actor, setAt: latest.at, changeSet: latest.change_set };
  }
  return { source: 'own', packageName: null, setBy: latest.actor, setAt: latest.at, changeSet: latest.change_set };
}

const DEFAULT_ATTRIBUTION = { source: 'default' as const, packageName: null, setBy: null, setAt: null, changeSet: null };

/** `config_resolve`: the value in force for one configuration object, and the layer it came from. */
export function configResolve(ctx: WorkspaceContext, input: { object?: unknown }): Result<ConfigResolveOk> {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  if (typeof input.object !== 'string' || input.object.length === 0) return err('invalid_input', { field: 'object' });
  const raw = input.object;
  const unknown = () => err('unknown_config_object', { object: raw, layers: ['settings.<key>', 'forms.<kind>', 'fields.<kind>.<key>'] });

  if (raw.startsWith('forms.')) {
    const def = formDef(raw.slice('forms.'.length));
    if (def === undefined) return unknown();
    const stored = admissibleStoredLayout(ctx, def);
    // The workspace layout (a person's own hidden groups change that person's view only, never this answer).
    if (stored === null) return ok<ConfigResolveOk>({ object: raw, value: { ...EMPTY_LAYOUT }, ...DEFAULT_ATTRIBUTION, stale: false });
    return ok<ConfigResolveOk>({
      object: raw,
      value: stored.layout,
      ...attribution(ctx, raw, stored.row.layout_json, { by: stored.row.updated_by, at: stored.row.updated_at }),
      stale: stored.stale.length > 0,
    });
  }
  if (raw.startsWith('fields.')) {
    const [, kind, key, ...rest] = raw.split('.');
    if (kind === undefined || key === undefined || rest.length > 0) return unknown();
    // K1C-4 (ruling R27): a field definition is answered only to a reader of its record kind (list_field_defs'
    // own right), checked before its existence so a refused reader learns nothing about it.
    const readable = ctx.capabilities.assert(readCapabilityForKind(kind));
    if (!readable.ok) return readable;
    const json = currentFieldStateJson(ctx, kind, key);
    if (json === null) return unknown();
    return ok<ConfigResolveOk>({ object: raw, value: JSON.parse(json) as unknown, ...attribution(ctx, raw, json, { by: null, at: null }), stale: false });
  }
  const key = raw.startsWith('settings.') && settingDef(raw) === undefined ? raw.slice('settings.'.length) : raw;
  const def = settingDef(key);
  if (def === undefined || def.holder === 'group') return unknown();
  const object = `settings.${def.key}`;
  const inForce = settingInForce(ctx, def.key);
  if (!inForce.overridden) return ok<ConfigResolveOk>({ object, value: inForce.value, ...DEFAULT_ATTRIBUTION, stale: inForce.stale });
  return ok<ConfigResolveOk>({
    object,
    value: inForce.value,
    ...attribution(ctx, object, JSON.stringify(inForce.value), { by: inForce.updatedBy, at: inForce.updatedAt }),
    stale: false,
  });
}
