/**
 * ERSTE SCHRITTE, THE FIRST START (D280, the owner's layout pick of 17.12.2026: option C «Drei Türen»,
 * `docs/planning/artifacts/einrichtung-options.html`, frame `docs/ux/einrichtung-frame.md` S1 and S8).
 *
 * The first start stays today's screen for one person: a name, the Betriebsart, «Anlegen», the rarer doors as icons.
 * Option C adds two more icons beside them, «Eigener Server» and «TILL Cloud», each opening its form in place, and no
 * question about size: what a person enters tells TILL the rest. Once a SECOND company is entered (a book already
 * exists and a new name is typed), TILL offers the profile «Mehrere Firmen» (G23 standard package `gruppe`, D278,
 * named per D287 point 3) as a Vorschau; nothing is applied without the person.
 *
 * Both are settings with today's one-person path unchanged (D172, D278 no prison):
 *   - `setup.first_run_shape`: `doors` (the pick: today's screen plus the two icons) or `today` (the screen as it was
 *     before 17.12.2026, without them). Read from the open book when one exists; the very first start, with no book
 *     yet, shows the default.
 *   - `setup.profile_suggest`: `on` (the pick) or `off`. A one-person book never enters a second company, so it never
 *     sees the offer; it is a link beside «Anlegen», never a step and never a block.
 *
 * THE GUIDED START (the owner's pick of 23.12.2026, option B «Geführte Schritte», `docs/ux/start-r2-frame.md` §6): the
 * same screen with the agent on top, and after «Anlegen» three short steps in the same column (Daten, Bank, Fertig).
 *   - `setup.first_run_shape` gains `auto` (the new default: guided when TILL has no company yet, and for a further
 *     company when the open one was set up guided; an installation that had a company before keeps `doors`) and `steps`.
 *   - `setup.agent_row`: `shown`, `folded` (an icon beside the title) or `hidden`.
 *   - `setup.steps_after_create`: `offer` the steps, or `skip` them, straight to the Übersicht as before.
 *   - `setup.sources`: the programs step «Daten» offers, a list of adapter ids; empty is all of them.
 *
 * Policies a Treuhänder's template may carry, so all are portable.
 */

import type { SettingDef } from '../settings/registry.js';

const AREA = { id: 'SETUP', label: { en: 'Setup', 'de-CH': 'Einrichten' } } as const;

export const FIRST_RUN_SHAPE_KEY = 'setup.first_run_shape';
export const FIRST_RUN_SHAPES = ['auto', 'steps', 'doors', 'today'] as const;
export type FirstRunShape = (typeof FIRST_RUN_SHAPES)[number];

export const AGENT_ROW_KEY = 'setup.agent_row';
export const AGENT_ROWS = ['shown', 'folded', 'hidden'] as const;
export type AgentRowMode = (typeof AGENT_ROWS)[number];

export const STEPS_AFTER_CREATE_KEY = 'setup.steps_after_create';

export const SETUP_SOURCES_KEY = 'setup.sources';
/** The programs a company can come from: every migration adapter that is a program, never a bare file format. */
export const SETUP_SOURCES = ['abacus_abaconnect', 'banana_tsv', 'bexio_csv', 'cresus_csv', 'klara_csv', 'sage50_ch', 'topal'] as const;

/** The step pointers the guided start writes (`onboarding_progress.step`), so the next day opens where it stopped. */
export const GUIDED_STEPS = ['start_data', 'start_bank', 'start_done'] as const;
export const isGuidedStep = (step: unknown): boolean => typeof step === 'string' && (GUIDED_STEPS as readonly string[]).includes(step);

/** Why a `setup.sources` value is refused, or null: known programs, each once. */
export function setupSourcesProblem(value: unknown): string | null {
  if (typeof value !== 'string') return 'not a string';
  if (value === '') return null;
  const parts = value.split(',');
  const unknown = parts.find((p) => !(SETUP_SOURCES as readonly string[]).includes(p));
  if (unknown !== undefined) return `unknown program '${unknown}'`;
  return new Set(parts).size === parts.length ? null : 'a program is named twice';
}

export const PROFILE_SUGGEST_KEY = 'setup.profile_suggest';
/** The G23 standard package the offer opens (D278 `gruppe`, shown as «Mehrere Firmen», D287 point 3). */
export const PROFILE_GROUP_PACKAGE_ID = 'gruppe';

export const FIRST_RUN_SETTINGS: readonly SettingDef[] = [
  {
    key: FIRST_RUN_SHAPE_KEY,
    schema: { type: 'enum', values: FIRST_RUN_SHAPES },
    default: 'auto',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'First start', 'de-CH': 'Erster Start' },
    description: {
      en: 'auto (default): guided steps (company, data, bank, done) for the first company, and for a further one when the open company was set up that way; an installation that already had a company keeps its one screen. steps: always guided. doors: one screen, with your own server and TILL Cloud as icons. today: one screen without these two icons.',
      'de-CH': 'auto (Standard): Geführte Schritte (Firma, Daten, Bank, Fertig) für die erste Firma, und für eine weitere, wenn die offene Firma so eingerichtet wurde; eine Installation, die schon eine Firma hatte, behält ihren einen Bildschirm. steps: immer geführt. doors: ein Bildschirm, mit eigenem Server und TILL Cloud als Symbolen. today: ein Bildschirm ohne diese zwei Symbole.',
    },
  },
  {
    key: AGENT_ROW_KEY,
    schema: { type: 'enum', values: AGENT_ROWS },
    default: 'shown',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Your agent on the first start', 'de-CH': 'Dein Agent beim ersten Start' },
    description: {
      en: 'shown (default): the guided start opens with the row that connects your agent. folded: an icon beside the title opens it. hidden: neither. The cross on the row folds it for this browser only.',
      'de-CH': 'shown (Standard): Der geführte Start beginnt mit der Zeile, die deinen Agenten verbindet. folded: Ein Symbol neben dem Titel öffnet sie. hidden: weder noch. Das Kreuz an der Zeile klappt sie nur für diesen Browser ein.',
    },
  },
  {
    key: STEPS_AFTER_CREATE_KEY,
    schema: { type: 'enum', values: ['offer', 'skip'] },
    default: 'offer',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Steps after creating a company', 'de-CH': 'Schritte nach dem Anlegen' },
    description: {
      en: 'offer (default): the guided start goes on to data and bank, each of which can be left for later. skip: straight to the overview.',
      'de-CH': 'offer (Standard): Der geführte Start geht weiter zu Daten und Bank, beides kann warten. skip: direkt zur Übersicht.',
    },
  },
  {
    key: SETUP_SOURCES_KEY,
    schema: { type: 'string', maxLength: 200 },
    default: '',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Programs offered on the first start', 'de-CH': 'Programme beim ersten Start' },
    description: {
      en: 'The programs step «Daten» offers, as a comma-separated list of adapter ids from migration_list_source_adapters (abacus_abaconnect, banana_tsv, bexio_csv, cresus_csv, klara_csv, sage50_ch, topal). Empty (default): all of them. «Something else» always stands.',
      'de-CH': 'Die Programme, die der Schritt «Daten» anbietet, als Liste mit Kommas (abacus_abaconnect, banana_tsv, bexio_csv, cresus_csv, klara_csv, sage50_ch, topal). Leer (Standard): alle. «Etwas anderes» steht immer da.',
    },
  },
  {
    key: PROFILE_SUGGEST_KEY,
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Offer the profile for several companies', 'de-CH': 'Profil für mehrere Firmen vorschlagen' },
    description: {
      en: 'on (default): once a second company is entered, a link beside «Anlegen» opens the Vorschau of the profile «Mehrere Firmen»; nothing is applied without you. off: no offer.',
      'de-CH': 'on (Standard): Sobald eine zweite Firma eingetragen ist, öffnet ein Link neben «Anlegen» die Vorschau des Profils «Mehrere Firmen»; ohne dich wird nichts angewendet. off: kein Vorschlag.',
    },
  },
];
