/**
 * What a restored company may bring along for THIS COMPUTER (restore critic K2, 22.12.2026; ruling S32).
 *
 * A setting with `portable: 'computer'` says what TILL may read, run or reach on the computer it stands on: which folder it
 * empties, whether it reads an environment variable for a token, how often an agent may ask a shop. A person set it for their
 * computer; a backup is a file somebody may have sent. So a restored value may be as strict as this computer's default or
 * stricter, never more open. What was more open stays out, the default holds, and the answer names it (`settingsLeftOut`);
 * dropping all of them would have loosened the strict ones (no paste page, no agent previews), which is no better.
 *
 * No setting (an invariant): a value read from the same file could not answer whether the file may be believed. A person
 * sets the value again on this computer, which is the act that was missing. `env_copy` copies a book of this very ledger and
 * an agent's restore takes the settings from the source book on this install, so both keep what a person set here.
 */
import { settingDef } from './registry.js';

/** The value that may land, or `undefined`: the default holds. */
type Landing = (value: unknown, byDefault: unknown) => unknown;

/** How long an answer is kept or how long TILL waits: a shorter time asks a server more often than the default here (critic B4). */
const atLeastDefault: Landing = (value, byDefault) => (typeof value === 'number' && value >= Number(byDefault) ? value : undefined);
/** `daily` is the default of both checks that repeat; only `weekly` asks less often. */
const weeklyOrDefault: Landing = (value) => (value === 'weekly' ? value : undefined);
/** A path, or an opening whose default is the closed state: only a person at this computer names it. */
const onlyHere: Landing = () => undefined;
/** Two states and open is the default, so whatever is stored is that or stricter. */
const openByDefault: Landing = (value) => (value === 'off' ? value : undefined);
/** A limit: a lower one stands, a higher one falls back to the default. */
const atMostDefault: Landing = (value, byDefault) => (typeof value === 'number' && value <= Number(byDefault) ? value : undefined);
/** A list of folders: the bundle may take folders off the default list, never add one. */
const onlyFromDefault: Landing = (value, byDefault) => {
  const parts = (v: unknown): string[] => String(v).split(';').map((p) => p.trim()).filter((p) => p.length > 0);
  // `~/a/` is the folder `~/a` (critic B3).
  const known = parts(byDefault).map((p) => p.replace(/(?<!\/)\/+$/, ''));
  if (typeof value !== 'string') return undefined;
  const kept = parts(value).filter((p) => known.includes(p.replace(/(?<!\/)\/+$/, '')));
  return kept.length === parts(value).length ? value : kept.join(';');
};

/** Every `portable: 'computer'` key, each with its rule. A key missing here fails a test, and until then stays out. */
export const COMPUTER_SETTING_LANDING: Readonly<Record<string, Landing>> = {
  'secrets.allow_keychain': openByDefault,
  'secrets.allow_keychain_other': onlyHere,
  'secrets.allow_op': openByDefault,
  'secrets.allow_env': onlyHere,
  'secrets.allow_dotenv': onlyHere,
  'secrets.paste_page': openByDefault,
  'secrets.paste_page_minutes': atMostDefault,
  'files.source_roots': onlyFromDefault,
  'files.belegeingang_folder': onlyHere,
  'mail.mbox_client_guard': onlyHere,
  // `off` is stricter than the default `ask`; `on` sends a request nobody at this computer agreed to.
  'releases.update_check': openByDefault,
  'releases.update_interval': weeklyOrDefault,
  // On is the default and asks nothing by itself; `off` from a backup would silence a warning nobody here silenced.
  'releases.warnings': onlyHere,
  'releases.warnings_unaffected': onlyHere,
  // Whether TILL replaces its own program is decided at this computer: a backup brings neither `off` nor a shorter wait.
  'releases.repair_install': onlyHere,
  'releases.repair_quiet_minutes': onlyHere,
  'releases.repair_answer_seconds': onlyHere,
  'shop.scope_check_interval': weeklyOrDefault,
  'shop.scope_check_retry_minutes': atLeastDefault,
  'shop.taxonomy.cache_days': atLeastDefault,
  'shop.taxonomy.agent_searches_per_hour': atMostDefault,
  'shop.preview.store_read_minutes': atLeastDefault,
  'shop.preview.agent_previews_per_hour': atMostDefault,
};

/**
 * What a stored row of `key` becomes in a restored company: `valueJson` to write (null: none, the default holds) and
 * `leftOut`, whether that is more than a repeated default falling away, so a person has to hear of it.
 */
export function landComputerSetting(key: string, valueJson: string): { valueJson: string | null; leftOut: boolean } {
  const def = settingDef(key);
  if (def?.portable !== 'computer') return { valueJson, leftOut: false };
  let value: unknown;
  try {
    value = JSON.parse(valueJson);
  } catch {
    return { valueJson: null, leftOut: true };
  }
  const lands = COMPUTER_SETTING_LANDING[key]?.(value, def.default);
  if (lands === undefined) return { valueJson: null, leftOut: value !== def.default };
  return { valueJson: lands === value ? valueJson : JSON.stringify(lands), leftOut: lands !== value };
}
