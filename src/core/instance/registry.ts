/**
 * D278.7, M01 US-M01.10: THE INSTANCE SETTINGS REGISTRY, beside the workspace registry and never inside it.
 *
 * An instance key holds for every company of the instance. It lives in `instance_setting` (`./schema.ts`), is
 * changed only by an instance admin through `instance_settings_set` / `_reset` (or the file holder, `till
 * instance`), is always human-only, and never travels in a workspace package. `settings_*` never resolves one: a
 * workspace verb answers `unknown_setting` for every `instance.*` key, because this list is not `SETTINGS`.
 *
 * A key is added here together with the story that builds its behaviour (D172: a key whose behaviour is not built
 * would be a setting that does nothing). Every default is today's behaviour (D278, "no prison").
 *
 * M01 US-M01.46 (lanes I53, I57): every key names its one `area` (whose read right reads it) and is a FULL-ADMIN key
 * unless it is marked `delegable: true` together with `delegableReason`, the one line saying why it cannot seat a
 * person, change sign-in or reachability, move a secret, a key or data outward, or touch another holder's reach. NONE
 * is marked: each key argued so far opened such a path. Marking one needs a spec and a critic of its own; the guard
 * test (`test/instance/instance-roles-guard.test.mjs`) pins the list empty.
 */
import { hasInvisible } from './text.js';

/** The five areas of the instance level (US-M01.46). `roles` has a read right only. */
export const INSTANCE_AREAS = ['people', 'companies', 'signin', 'operations', 'roles'] as const;
export type InstanceArea = (typeof INSTANCE_AREAS)[number];

/** What an instance key and an instance verb row both carry about who may write it. */
export interface InstanceDelegation {
  /** `true` only with `delegableReason`. Absent or false: a full-admin act (the default, lane I53). */
  readonly delegable?: boolean;
  readonly delegableReason?: string;
}

/** Why a delegation mark is malformed, or null. Asked at load for every key and every verb row. */
export function delegationProblem(area: InstanceArea | undefined, d: InstanceDelegation): string | null {
  if (d.delegable !== true) return d.delegableReason === undefined ? null : 'a delegableReason without delegable: true';
  if (typeof d.delegableReason !== 'string' || d.delegableReason.trim().length === 0) return 'delegable without its one-line reason';
  if (area === 'roles') return 'area roles is never delegable';
  return area === undefined ? 'delegable without an area' : null;
}

/** A localised text, the same shape the workspace registry uses. */
export interface InstanceText {
  readonly en: string;
  readonly 'de-CH': string;
}

/** The value shapes an instance key may take. `email_list`: lower-case e-mail addresses, no duplicates. */
export type InstanceSettingSchema =
  | { readonly type: 'boolean' }
  | { readonly type: 'enum'; readonly values: readonly string[] }
  | { readonly type: 'email_list'; readonly maxItems: number };

export type InstanceSettingValue = boolean | string | readonly string[];

export interface InstanceSettingDef extends InstanceDelegation {
  readonly key: string;
  /** Whose read right reads the key, and the panel it belongs to. */
  readonly area: InstanceArea;
  readonly schema: InstanceSettingSchema;
  readonly default: InstanceSettingValue;
  /** The story that owns the key, shown to an agent reading the list. */
  readonly story: string;
  readonly label: InstanceText;
  readonly description: InstanceText;
}

/** The longest e-mail address SMTP admits (RFC 5321 path limit). */
const EMAIL_MAX_LENGTH = 254;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/;

/**
 * Critic L4: the index of the first address, as the caller typed it, that holds a character nobody sees, or null.
 * Asked of what a WRITE sends, never of a stored value: a list an older TILL wrote stays in force (no lockout).
 */
export function invisibleAddress(schema: InstanceSettingSchema, value: unknown): number | null {
  if (schema.type !== 'email_list' || !Array.isArray(value)) return null;
  const index = value.findIndex((v) => typeof v === 'string' && hasInvisible(v));
  return index === -1 ? null : index;
}

/** The address rule of `instance.admins`, asked by the role verbs too: one shape, one bound. */
export function isEmailAddress(v: string): boolean {
  return v.length <= EMAIL_MAX_LENGTH && EMAIL_SHAPE.test(v);
}

export const INSTANCE_ADMINS_KEY = 'instance.admins';
/** US-M01.52 (lane I66): may a person name an agent as instance admin at all? */
export const AGENT_ADMINS_KEY = 'instance.agent_admins';
/** US-M01.52 (lanes I59, I66): which entries keep the instance administered after a served write. */
export const SERVED_ADMIN_FLOOR_KEY = 'instance.served_admin_floor';
/** US-M01.52: does an instance write need a reason? */
export const REQUIRE_REASON_KEY = 'instance.require_reason';
/** US-M01.48 (lane I40): what happens to the entries a removed full admin gave. */
export const UNASSIGN_GIVEN_KEY = 'instance.unassign_given';
/** Is an agent on `till mcp` (a process of its own) told to the Studio of the same book? (26.12.2026) */
export const AGENT_PRESENCE_LOCAL_KEY = 'instance.agent_presence_local_processes';

export const INSTANCE_SETTINGS: readonly InstanceSettingDef[] = [
  {
    key: INSTANCE_ADMINS_KEY,
    area: 'roles',
    schema: { type: 'email_list', maxItems: 50 },
    // Today: no served person is an instance admin; the file holder is one by the trust boundary.
    default: [],
    story: 'M01 US-M01.9',
    label: { en: 'Instance admins', 'de-CH': 'Instanz-Admins' },
    description: {
      en: 'The e-mail addresses of the people who hold the instance decisions on this server. Empty (default): only whoever holds the file (the local install, the till instance command) is one. An agent is one only when a person names it, and it only reads. An instance admin holds no seat in any company by that fact.',
      'de-CH': 'Die E-Mail-Adressen der Personen, die auf diesem Server die Instanz-Entscheide treffen. Leer (Standard): nur wer die Datei hält (die lokale Installation, der Befehl till instance). Ein Agent ist es nur, wenn eine Person ihn nennt, und er liest nur. Ein Instanz-Admin hat dadurch in keiner Firma einen Platz.',
    },
  },
  {
    key: AGENT_ADMINS_KEY,
    area: 'roles',
    schema: { type: 'enum', values: ['person_named', 'never'] },
    // Today (D304 point 3): an agent is one only when a person names it, and it only reads.
    default: 'person_named',
    story: 'M01 US-M01.52',
    label: { en: 'Agents as instance admins', 'de-CH': 'Agenten als Instanz-Admin' },
    description: {
      en: 'person_named (default): a person may name an agent as instance admin, and the agent only reads. never: no agent can be named, and one named before reads nothing until this is switched back; its entry stays.',
      'de-CH': 'person_named (Standard): eine Person darf einen Agenten als Instanz-Admin nennen, und er liest nur. never: kein Agent kann genannt werden, und ein früher genannter liest nichts, bis der Wert zurückgestellt wird; sein Eintrag bleibt.',
    },
  },
  {
    key: SERVED_ADMIN_FLOOR_KEY,
    area: 'roles',
    schema: { type: 'enum', values: ['bound_person', 'any_entry'] },
    // Today (lane I59): a served admin's write keeps an admin a person holds now.
    default: 'bound_person',
    story: 'M01 US-M01.52',
    label: { en: 'Last instance admin', 'de-CH': 'Letzter Instanz-Admin' },
    description: {
      en: 'What a signed-in instance admin must leave behind. bound_person (default): at least one open-ended instance admin who has already signed in. any_entry: an address nobody has used yet is enough. Whoever holds the file is not bound by it.',
      'de-CH': 'Was ein angemeldeter Instanz-Admin zurücklassen muss. bound_person (Standard): mindestens einen unbefristeten Instanz-Admin, der sich schon angemeldet hat. any_entry: eine Adresse genügt, die noch niemand benutzt hat. Wer die Datei hält, ist nicht daran gebunden.',
    },
  },
  {
    key: REQUIRE_REASON_KEY,
    area: 'roles',
    schema: { type: 'enum', values: ['optional', 'roles', 'all'] },
    // Today (D304 point 2): a reason may be given and is recorded, never required.
    default: 'optional',
    story: 'M01 US-M01.52',
    label: { en: 'Reason for instance changes', 'de-CH': 'Grund bei Instanz-Änderungen' },
    description: {
      en: 'optional (default): a reason may be given and is recorded. roles: every act only a full instance admin may do needs one, for example giving a role or changing an instance setting, and so does a person who gives up their own role. all: every instance change of a person needs one; today that is the same set.',
      'de-CH': 'optional (Standard): ein Grund darf angegeben werden und wird festgehalten. roles: jede Handlung, die nur ein voller Instanz-Admin darf, braucht einen, etwa eine Rolle vergeben oder eine Instanz-Einstellung ändern, und auch wer die eigene Rolle abgibt, nennt einen. all: jede Instanz-Änderung einer Person braucht einen; heute ist das dieselbe Menge.',
    },
  },
  {
    key: UNASSIGN_GIVEN_KEY,
    area: 'roles',
    schema: { type: 'enum', values: ['keep', 'close'] },
    // Today: an entry outlives the admin who gave it, as a member stays when the inviting owner leaves.
    default: 'keep',
    story: 'M01 US-M01.48',
    label: { en: 'Roles given by a removed admin', 'de-CH': 'Vergebene Rollen eines entfernten Admins' },
    description: {
      en: 'keep (default): the roles a removed instance admin gave stay, marked in the list. close: they end together with that admin, an agent that admin named included; another person who is an open-ended instance admin stays.',
      'de-CH': 'keep (Standard): die Rollen, die ein entfernter Instanz-Admin vergeben hat, bleiben und sind in der Liste markiert. close: sie enden zusammen mit diesem Admin, auch ein von diesem Admin genannter Agent; eine andere Person, die unbefristet Instanz-Admin ist, bleibt.',
    },
  },
  {
    key: AGENT_PRESENCE_LOCAL_KEY,
    area: 'operations',
    schema: { type: 'boolean' },
    // On: a local install sees the agent its person connected by the command line. Nothing is written to the book.
    default: true,
    story: 'M00 stdio agent presence (docs/planning/2026-12-26-stdio-agent-presence.md)',
    label: { en: 'See agents connected by the command line', 'de-CH': 'Agenten an der Befehlszeile erkennen' },
    description: {
      en: 'On (default): an agent connected through till mcp on this computer keeps a small file in the TILL support folder while it runs, and the Studio that has the same book open shows it as connected. Nothing is written to the book. Off: no such file is written or read, and only an agent that speaks to the Studio directly counts.',
      'de-CH': 'Ein (Standard): ein Agent, der auf diesem Computer über till mcp verbunden ist, führt während seiner Laufzeit eine kleine Datei im TILL-Supportordner, und das Studio mit demselben Buch zeigt ihn als verbunden. Ins Buch wird nichts geschrieben. Aus: es wird keine solche Datei geschrieben oder gelesen, und nur ein Agent zählt, der direkt mit dem Studio spricht.',
    },
  },
];

const BY_KEY: ReadonlyMap<string, InstanceSettingDef> = new Map(INSTANCE_SETTINGS.map((d) => [d.key, d]));

export function instanceSettingDef(key: string): InstanceSettingDef | undefined {
  return BY_KEY.get(key);
}

/** Why `value` does not fit `schema`, or null when it does. Pure; the caller names the key. */
export function instanceValueProblem(schema: InstanceSettingSchema, value: unknown): { reason: string; index?: number } | null {
  switch (schema.type) {
    case 'boolean':
      return typeof value === 'boolean' ? null : { reason: 'not_boolean' };
    case 'enum':
      return typeof value === 'string' && schema.values.includes(value) ? null : { reason: 'not_allowed' };
    case 'email_list': {
      if (!Array.isArray(value)) return { reason: 'not_a_list' };
      if (value.length > schema.maxItems) return { reason: 'too_many' };
      const seen = new Set<string>();
      for (let i = 0; i < value.length; i += 1) {
        const entry: unknown = value[i];
        if (typeof entry !== 'string' || !isEmailAddress(entry)) return { reason: 'not_an_email', index: i };
        if (entry !== entry.trim().toLowerCase()) return { reason: 'not_normalised', index: i };
        if (seen.has(entry)) return { reason: 'duplicate', index: i };
        seen.add(entry);
      }
      return null;
    }
  }
}

/**
 * The value a caller sent, in its stored form: an e-mail list trimmed, lower-cased and de-duplicated in the order
 * given (a person typing `Anna@Muster.ch ` means `anna@muster.ch`). Anything else is returned as it came, and
 * `instanceValueProblem` judges it.
 */
export function normaliseInstanceValue(schema: InstanceSettingSchema, value: unknown): unknown {
  if (schema.type !== 'email_list' || !Array.isArray(value)) return value;
  const out: unknown[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') {
      out.push(entry);
      continue;
    }
    const v = entry.trim().toLowerCase();
    if (seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

// Load-time assertion: every default fits its own schema, and every key is unique and `instance.`-prefixed.
for (const def of INSTANCE_SETTINGS) {
  if (!/^instance\.[a-z][a-z0-9_]*$/.test(def.key)) throw new Error(`instance setting ${def.key}: a key is instance.<name>`);
  if (!INSTANCE_AREAS.includes(def.area)) throw new Error(`instance setting ${def.key}: a key names one area`);
  const delegation = delegationProblem(def.area, def);
  if (delegation !== null) throw new Error(`instance setting ${def.key}: ${delegation}`);
  if (instanceValueProblem(def.schema, def.default) !== null) throw new Error(`instance setting ${def.key}: the default does not fit its schema`);
}
if (BY_KEY.size !== INSTANCE_SETTINGS.length) throw new Error('instance settings: a key is listed twice');
