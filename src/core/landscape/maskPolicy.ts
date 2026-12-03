/**
 * D253: HOW A MASKED COPY MASKS, four workspace settings (D172) with a per-copy override.
 *
 *   copies.mask_scope     all_text (default) | name_patterns
 *   copies.stored_files   drop (default) | keep_pseudonymize | keep
 *   copies.pseudonym_key  value (default) | row
 *   copies.ahv_numbers    blank (default) | synthetic
 *
 * D253 rebuild (D259): ported from the stopped branch; a GOVERNED SEAT (an agent, a plugin call) copies with the most
 * protective of the default and the book's setting per field (`forGovernedSeat`) and may not override at all, so a
 * setting loosened in the source book cannot be the way round the human-only rule either (paper critic M6).
 *
 * WHOSE SETTING. A copy masks a BOOK, so the value in force is the copied book's own: each copied workspace's
 * `workspace_setting` row in the SOURCE ledger (the registry default when it has none). An instance copy of several
 * books that disagree takes the more protective value of each key (the order below), and says so. A per-copy
 * override on the copy request wins over the setting; an override that differs from the value in force needs a
 * reason (`maskingReason`), and the copy's host-level audit record names the policy, every override and the reason.
 */

import type Database from 'better-sqlite3';

import { settingDef, valueFitsSchema } from '../settings/registry.js';
import type { AhvMode, PseudonymKey } from './pseudonyms.js';

export const COPY_MASK_SCOPES = ['all_text', 'name_patterns'] as const;
export const COPY_STORED_FILES = ['drop', 'keep_pseudonymize', 'keep'] as const;
export const COPY_PSEUDONYM_KEYS = ['value', 'row'] as const;
export const COPY_AHV_NUMBERS = ['blank', 'synthetic'] as const;

export type MaskScope = (typeof COPY_MASK_SCOPES)[number];
export type StoredFilesPolicy = (typeof COPY_STORED_FILES)[number];

export interface CopyMaskPolicy {
  readonly maskScope: MaskScope;
  readonly storedFiles: StoredFilesPolicy;
  readonly pseudonymKey: PseudonymKey;
  readonly ahvNumbers: AhvMode;
}

/** The registry keys, one per field of the policy. */
export const COPY_MASK_SETTING_KEYS: Readonly<Record<keyof CopyMaskPolicy, string>> = {
  maskScope: 'copies.mask_scope',
  storedFiles: 'copies.stored_files',
  pseudonymKey: 'copies.pseudonym_key',
  ahvNumbers: 'copies.ahv_numbers',
};

export const DEFAULT_COPY_MASK_POLICY: CopyMaskPolicy = { maskScope: 'all_text', storedFiles: 'drop', pseudonymKey: 'value', ahvNumbers: 'blank' };

/** The values of each field, most protective first (the instance-copy rule when books disagree). */
const PROTECTIVE_ORDER: { readonly [K in keyof CopyMaskPolicy]: readonly CopyMaskPolicy[K][] } = {
  maskScope: ['all_text', 'name_patterns'],
  storedFiles: ['drop', 'keep_pseudonymize', 'keep'],
  // `row` gives two equal values two fakes, so a copy shows less of which records share a value.
  pseudonymKey: ['row', 'value'],
  ahvNumbers: ['blank', 'synthetic'],
};

const FIELDS = Object.keys(COPY_MASK_SETTING_KEYS) as (keyof CopyMaskPolicy)[];

/** The override fields on the copy request (`env_copy` / `env_create` policy=copy). */
export const COPY_MASK_OVERRIDE_FIELDS: Readonly<Record<keyof CopyMaskPolicy, string>> = {
  maskScope: 'maskScope',
  storedFiles: 'storedFiles',
  pseudonymKey: 'pseudonymKey',
  ahvNumbers: 'ahvNumbers',
};

export const MASKING_REASON_MAX = 500;

/**
 * D253 m3 (privacy critic r2): the four `copies.*` settings are human-only, so an agent seat cannot change them; a
 * per-copy override must not be the way round. A request that overrides any field to a value LESS protective than
 * that field's most protective value (`PROTECTIVE_ORDER[0]`: all_text, drop, row, blank) asks for less masking than a
 * copy can give, and the A24 boundary resolves it to the owner-only `landscape.retain_secrets`, the sub-gate the
 * secret-retaining override already sits behind (`access/actionCapabilities.ts`), held by the owner only, so a member
 * who is not the owner cannot lift a field either. A more protective override, or none, stays on `landscape.manage`.
 * Read from the input alone, because the capability is decided before the books are read. On a local, unprovisioned
 * book the boundary grants the local actor everything, the agent included, so the copy itself refuses a governed seat
 * (`lessProtectiveThanSettings`, `masking_override_needs_a_person` in `copy.ts`): that is the lock an agent meets.
 */
export function asksLessProtectiveMasking(input: Record<string, unknown>): boolean {
  return FIELDS.some((f) => {
    const raw = input[COPY_MASK_OVERRIDE_FIELDS[f]];
    if (raw === undefined || raw === null) return false;
    return raw !== (PROTECTIVE_ORDER[f] as readonly unknown[])[0];
  });
}

/** The value of `key` stored for `workspaceId` in a ledger file's db, or the registry default. */
function storedSetting(db: Database.Database, workspaceId: string, key: string): string {
  const def = settingDef(key);
  if (def === undefined) throw new Error(`maskPolicy: '${key}' is not in the settings registry`);
  let row: { value_json: string } | undefined;
  try {
    row = db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(workspaceId, key) as { value_json: string } | undefined;
  } catch {
    row = undefined; // a ledger without the settings table: the default applies
  }
  if (row !== undefined) {
    try {
      const v: unknown = JSON.parse(row.value_json);
      if (valueFitsSchema(def.schema, v)) return v as string;
    } catch {
      // a stored value that does not parse reads as the default, as `getSetting` reads it
    }
  }
  return def.default as string;
}

export type PolicySource = 'setting' | 'override' | 'most_protective_of_books';

export interface ResolvedMaskPolicy {
  readonly policy: CopyMaskPolicy;
  /** Where each field's value came from. */
  readonly sources: Readonly<Record<keyof CopyMaskPolicy, PolicySource>>;
  /** The settings in force before any override (what an override is measured against). */
  readonly settings: CopyMaskPolicy;
  /** The fields the request overrode to a value other than the setting. */
  readonly overridden: readonly (keyof CopyMaskPolicy)[];
  readonly reason: string | null;
}

export type ResolveError = { readonly error: 'invalid_input'; readonly detail: Record<string, unknown> };

/**
 * Resolve the policy of one copy from the source books' settings and the request's overrides. `workspaceIds` are
 * the SOURCE workspaces copied. Pure over the given db (read only).
 */
export function resolveCopyMaskPolicy(
  db: Database.Database,
  workspaceIds: readonly string[],
  input: Record<string, unknown>,
): ResolvedMaskPolicy | ResolveError {
  const settings: Record<string, string> = {};
  const sources: Record<string, PolicySource> = {};
  for (const f of FIELDS) {
    const key = COPY_MASK_SETTING_KEYS[f];
    const values = new Set(workspaceIds.map((ws) => storedSetting(db, ws, key)));
    if (values.size === 0) values.add(settingDef(key)?.default as string);
    const order = PROTECTIVE_ORDER[f] as readonly string[];
    settings[f] = order.find((v) => values.has(v)) ?? (DEFAULT_COPY_MASK_POLICY[f] as string);
    sources[f] = values.size > 1 ? 'most_protective_of_books' : 'setting';
  }
  const chosen: Record<string, string> = { ...settings };
  const overridden: (keyof CopyMaskPolicy)[] = [];
  for (const f of FIELDS) {
    const raw = input[COPY_MASK_OVERRIDE_FIELDS[f]];
    if (raw === undefined || raw === null) continue;
    const allowed = PROTECTIVE_ORDER[f] as readonly string[];
    if (typeof raw !== 'string' || !allowed.includes(raw)) {
      return { error: 'invalid_input', detail: { field: COPY_MASK_OVERRIDE_FIELDS[f], allowed: [...allowed] } };
    }
    if (raw !== settings[f]) {
      chosen[f] = raw;
      sources[f] = 'override';
      overridden.push(f);
    }
  }
  const reasonRaw = input['maskingReason'];
  const reason = typeof reasonRaw === 'string' ? reasonRaw.trim() : '';
  if (reason.length > MASKING_REASON_MAX) return { error: 'invalid_input', detail: { field: 'maskingReason', maxLength: MASKING_REASON_MAX } };
  if (overridden.length > 0 && reason.length === 0) {
    return {
      error: 'invalid_input',
      detail: {
        field: 'maskingReason',
        reason: 'an_override_of_the_masking_settings_needs_a_reason',
        overridden: overridden.map((f) => COPY_MASK_OVERRIDE_FIELDS[f]),
      },
    };
  }
  // Code critic r1 minor 2: the `name_patterns` path keys its fakes on the row (the sanitizer before D253), so the
  // policy it records says so, whatever the keying setting reads.
  if (chosen['maskScope'] === 'name_patterns') chosen['pseudonymKey'] = 'row';
  return {
    policy: chosen as unknown as CopyMaskPolicy,
    sources: sources as Record<keyof CopyMaskPolicy, PolicySource>,
    settings: settings as unknown as CopyMaskPolicy,
    overridden,
    reason: overridden.length > 0 ? reason : null,
  };
}

/**
 * D253 m3: the fields a resolved policy overrides to a value LESS protective than the setting in force (later in
 * `PROTECTIVE_ORDER`). A governed seat (an agent, a plugin call) may not ask for these: the settings are human-only,
 * so the override that would lift one is the person's too (`copy.ts`, `masking_override_needs_a_person`).
 */
export function lessProtectiveThanSettings(r: ResolvedMaskPolicy): (keyof CopyMaskPolicy)[] {
  return r.overridden.filter((f) => {
    const order = PROTECTIVE_ORDER[f] as readonly string[];
    return order.indexOf(r.policy[f] as string) > order.indexOf(r.settings[f] as string);
  });
}

/** The copy's audit detail: the policy, where each value came from, the overrides and their reason. */
export function maskingAuditDetail(r: ResolvedMaskPolicy): Record<string, unknown> {
  return {
    masking: {
      ...r.policy,
      sources: r.sources,
      ...(r.overridden.length > 0 ? { overrides: Object.fromEntries(r.overridden.map((f) => [COPY_MASK_OVERRIDE_FIELDS[f], { setting: r.settings[f], copy: r.policy[f] }])), reason: r.reason } : {}),
    },
  };
}

/**
 * Paper critic M6: the policy a governed seat copies with, per field the more protective of the default and the
 * books' own setting (a book set to `row` keeps `row`; a book loosened to `keep` still drops files for an agent).
 */
export function forGovernedSeat(r: ResolvedMaskPolicy): ResolvedMaskPolicy {
  const policy: Record<string, string> = {};
  for (const f of FIELDS) {
    const order = PROTECTIVE_ORDER[f] as readonly string[];
    const a = order.indexOf(DEFAULT_COPY_MASK_POLICY[f] as string);
    const b = order.indexOf(r.settings[f] as string);
    policy[f] = order[Math.min(a, b)] as string;
  }
  return { ...r, policy: policy as unknown as CopyMaskPolicy, overridden: [], reason: null };
}

/** Whether a copy request names any masking override field. */
export function namesMaskingOverride(input: Record<string, unknown>): boolean {
  return FIELDS.some((f) => input[COPY_MASK_OVERRIDE_FIELDS[f]] !== undefined && input[COPY_MASK_OVERRIDE_FIELDS[f]] !== null) || input['maskingReason'] !== undefined;
}
