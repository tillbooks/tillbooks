/**
 * G23 (D230 §4.8): THIS BUILD'S SEAMS AS DATA, and the check of a workspace against an INCOMING build's seams.
 *
 * `configManifest` is pure over the registries. `configUpgradeCheck` reads this workspace's customizations
 * (stored setting rows, the defaults it follows, its form layouts) against a manifest from the build about to
 * be installed and lists, in words, what the incoming build touches. It writes nothing.
 */

import type { WorkspaceContext } from '../../context.js';
import { ok, err, type Result } from '../../result.js';
import {
  RETIRED_SETTINGS,
  SETTINGS,
  SETTING_DEFAULT_CHANGES,
  settingDef,
  valueFitsSchema,
  type SettingSchema,
  type SettingValue,
} from '../../settings/registry.js';
import { isMoneyPathSetting } from '../../settings/moneyPath.js';
import { presentationOf } from '../../settings/presentation.js';
import { settingInForce } from '../../settings/settings.js';
import { FORM_DEFS, isLockedGroup } from '../forms/defs.js';
import { admissibleStoredLayout } from '../forms/layouts.js';
import { CURRENT_FORMAT_VERSION } from './package.js';
import { TILL_PACKAGE_VERSION } from '../../version.js';

export interface ManifestSetting {
  key: string;
  default: SettingValue;
  schema: SettingSchema;
  moneyPath: boolean;
  portable: 'computer' | 'book' | null;
  askFirst: boolean;
}

export interface ManifestForm {
  entityKind: string;
  groups: { key: string; locked: boolean; fields: { key: string; alwaysRequired: boolean; requirable: boolean; prefill: readonly string[] | null }[] }[];
  retiredGroups: Record<string, string | null>;
  retiredFields: Record<string, string | null>;
}

export interface ConfigManifest {
  formatVersion: number;
  tillVersion: string;
  commit: string | null;
  settings: ManifestSetting[];
  retiredSettings: { key: string; successor: string | null }[];
  defaultChanges: { key: string; from: SettingValue; to: SettingValue }[];
  forms: ManifestForm[];
}

export function buildManifest(): ConfigManifest {
  return {
    formatVersion: CURRENT_FORMAT_VERSION,
    tillVersion: TILL_PACKAGE_VERSION,
    commit: process.env.TILL_COMMIT ?? null,
    settings: SETTINGS.map((s) => ({
      key: s.key,
      default: s.default,
      schema: s.schema,
      moneyPath: isMoneyPathSetting(s),
      portable: s.portable ?? null,
      askFirst: s.askFirst === true,
    })),
    retiredSettings: RETIRED_SETTINGS.map((r) => ({ key: r.key, successor: r.successor })),
    defaultChanges: SETTING_DEFAULT_CHANGES.map((c) => ({ key: c.key, from: c.from, to: c.to })),
    forms: FORM_DEFS.map((d) => ({
      entityKind: d.entityKind,
      groups: d.groups.map((g) => ({
        key: g.key,
        locked: isLockedGroup(g),
        fields: g.fields.map((f) => ({ key: f.key, alwaysRequired: f.alwaysRequired, requirable: f.requirable, prefill: f.prefill?.values ?? null })),
      })),
      retiredGroups: { ...d.retiredGroups },
      retiredFields: { ...d.retiredFields },
    })),
  };
}

export type ConfigManifestOk = { manifest: ConfigManifest };

export function configManifest(ctx: WorkspaceContext): Result<ConfigManifestOk> {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  return ok<ConfigManifestOk>({ manifest: buildManifest() });
}

type Text = { en: string; 'de-CH': string };

export interface UpgradeFinding {
  kind: 'retired_override' | 'default_moves' | 'value_refused' | 'form_member' | 'format';
  path: string;
  moneyPath: boolean;
  words: Text;
}

export type ConfigUpgradeCheckOk = { findings: UpgradeFinding[]; incoming: { tillVersion: string | null; formatVersion: number | null } };

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** What the incoming build (its `manifest`) touches among this workspace's customizations. Pure. */
export function configUpgradeCheck(ctx: WorkspaceContext, input: { manifest?: unknown }): Result<ConfigUpgradeCheckOk> {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const m = input.manifest;
  if (!isObj(m) || !Array.isArray(m.settings) || !Array.isArray(m.forms)) {
    return err('invalid_input', { field: 'manifest', reason: 'a manifest from config_manifest of the incoming build' });
  }
  const incoming = new Map<string, ManifestSetting>();
  for (const s of m.settings as unknown[]) if (isObj(s) && typeof s.key === 'string') incoming.set(s.key, s as unknown as ManifestSetting);
  const retired = new Map<string, string | null>();
  for (const r of Array.isArray(m.retiredSettings) ? (m.retiredSettings as unknown[]) : []) {
    if (isObj(r) && typeof r.key === 'string') retired.set(r.key, typeof r.successor === 'string' ? r.successor : null);
  }
  const findings: UpgradeFinding[] = [];
  const label = (key: string): Text => {
    const def = settingDef(key);
    return def === undefined ? { en: key, 'de-CH': key } : (presentationOf(key, def.label).label as Text);
  };
  for (const def of SETTINGS) {
    const inForce = settingInForce(ctx, def.key);
    const next = incoming.get(def.key);
    const l = label(def.key);
    const money = isMoneyPathSetting(def);
    if (next === undefined) {
      if (inForce.overridden) {
        const succ = retired.get(def.key) ?? null;
        findings.push({
          kind: 'retired_override',
          path: `settings.${def.key}`,
          moneyPath: money,
          words:
            succ === null
              ? { 'de-CH': `${l['de-CH']}: gibt es im Update nicht mehr, dein Wert entfällt`, en: `${l.en}: removed in the update, your value lapses` }
              : { 'de-CH': `${l['de-CH']}: heisst neu ${succ} (ab dem Update), dein Wert zieht mit`, en: `${l.en}: renamed to ${succ} in the update, your value moves with it` },
        });
      }
      continue;
    }
    if (!inForce.overridden && next.default !== def.default) {
      findings.push({
        kind: 'default_moves',
        path: `settings.${def.key}`,
        moneyPath: next.moneyPath === true || money,
        words:
          def.askFirst === true
            ? { 'de-CH': `${l['de-CH']}: neuer Vorschlag, die Frage bleibt offen`, en: `${l.en}: new suggestion, the question stays open` }
            : next.moneyPath === true || money
              ? { 'de-CH': `${l['de-CH']}: bleibt bei deinem bisherigen Wert`, en: `${l.en}: stays at your current value` }
              : { 'de-CH': `${l['de-CH']}: neuer Standard ${String(next.default)}`, en: `${l.en}: new default ${String(next.default)}` },
      });
    }
    if (inForce.overridden && isObj(next.schema) && !valueFitsSchema(next.schema as SettingSchema, inForce.value)) {
      findings.push({
        kind: 'value_refused',
        path: `settings.${def.key}`,
        moneyPath: money,
        words: { 'de-CH': `${l['de-CH']}: dein Wert passt im Update nicht mehr, der Standard gilt`, en: `${l.en}: your value no longer fits in the update, the default applies` },
      });
    }
  }
  for (const def of FORM_DEFS) {
    const stored = admissibleStoredLayout(ctx, def);
    if (stored === null) continue;
    const next = (m.forms as unknown[]).find((f) => isObj(f) && f.entityKind === def.entityKind) as ManifestForm | undefined;
    const used = [...stored.layout.order, ...stored.layout.hidden, ...stored.layout.required, ...Object.keys(stored.layout.prefill), ...(stored.layout.shown ?? [])];
    for (const member of new Set(used)) {
      const group = next?.groups.find((g) => g.key === member);
      const field = next?.groups.flatMap((g) => g.fields).find((f) => f.key === member);
      const lockedNow = group?.locked === true && stored.layout.hidden.includes(member);
      if (next === undefined || (group === undefined && field === undefined) || lockedNow) {
        findings.push({
          kind: 'form_member',
          path: `forms.${def.entityKind}.${member}`,
          moneyPath: false,
          words: { 'de-CH': `${def.label['de-CH']}: ${member} ändert sich im Update`, en: `${def.label.en}: ${member} changes in the update` },
        });
      }
    }
  }
  const fv = typeof m.formatVersion === 'number' ? m.formatVersion : null;
  if (fv !== null && fv < CURRENT_FORMAT_VERSION) {
    findings.push({ kind: 'format', path: 'format', moneyPath: false, words: { 'de-CH': 'Das Update liest neuere Pakete nicht', en: 'the update cannot read newer packages' } });
  }
  return ok<ConfigUpgradeCheckOk>({ findings, incoming: { tillVersion: typeof m.tillVersion === 'string' ? m.tillVersion : null, formatVersion: fv } });
}
