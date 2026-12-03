/**
 * THE EINRICHTEN HUB'S WORKSPACE SETTINGS (D172, owner pick of 02.12.2026): the business questions of "Dein
 * Betrieb", the steps a person set aside, who may answer for the person, and the MWST hint. Spread into `SETTINGS`
 * as ONE line (the `../settings/bookAreaSettings.ts` precedent). The person's view choices (show, layout, the
 * Übersicht row, the menu row, the next-step hint) are preferences, `../customization/prefDefs/setup.ts`.
 *
 * AN ANSWER IS A SETTING. Unanswered is a value of its own (`unanswered`, or `''` for a list), so a question can
 * stay open for good and nothing waits for it: setup is never a gate. Every key is audited like any setting.
 *
 * WHAT TRAVELS IN A CONFIGURATION PACKAGE (G23, D230). The answers to "Dein Betrieb", the steps set aside and the
 * club declaration describe THIS business and this book's progress (does it have staff, stock, a fiduciary, was it
 * on bexio, is it VAT-registered), so they are `portable: 'book'`: a package applied to another book must not
 * claim that book sells goods or has set its bank step aside. The policies (who may answer, the MWST hint's
 * thresholds and the turnover it reads) are portable, so a Treuhänder's template carries them.
 *
 * WHO ANSWERS. A person always. An agent's `settings_set` on a question key becomes ONE Vorschlag per answer that the
 * hub confirms together with one click, unless a person switched `setup.agent_may_answer` to `direct`
 * (`../settings/agentAccess.ts`, reason `setup_answer`). The MWST question and the switch itself are human-only:
 * an agent reads them and tells the person, never answers them.
 */

import type { SettingDef, SettingSchema } from '../settings/registry.js';
import { SETUP_QUESTIONS, UNANSWERED, type SetupQuestionDef } from './setupCatalog.js';

const AREA = { id: 'SETUP', label: { en: 'Setup', 'de-CH': 'Einrichten' } } as const;

/** The setting a person flips to let an agent answer the questions directly (default: as a Vorschlag). */
export const SETUP_AGENT_MAY_ANSWER_KEY = 'setup.agent_may_answer';
/** The steps a person set aside ("Brauche ich nicht"), a comma-separated list of step ids. */
export const SETUP_SKIPPED_STEPS_KEY = 'setup.skipped_steps';
/** The running year's turnover in CHF at which TILL raises the MWST hint (0: never). */
export const SETUP_VAT_HINT_KEY = 'setup.vat_hint_turnover';
export const SETUP_VAT_HINT_DEFAULT = 80000;
/** A declared non-profit club's hint: the club threshold is CHF 250'000 (MWSTG Art. 10 Abs. 2 lit. c), so the hint comes at 200'000. */
export const SETUP_VAT_HINT_VEREIN_KEY = 'setup.vat_hint_turnover_verein';
export const SETUP_VAT_HINT_VEREIN_DEFAULT = 200000;
/** A person's declaration that the book is a non-profit club (humanOnly): the only thing that selects the club threshold. */
export const SETUP_VAT_HINT_NONPROFIT_KEY = 'setup.vat_hint_nonprofit';
/**
 * Which turnover the MWST hint reads (critic B2, 02.12.2026). `fiscal_year` (default): the running fiscal year to
 * date OR the last completed one, so the hint holds through the months after the year that crossed the threshold
 * (the duty starts then). `rolling_12_months`: the last twelve months to today.
 */
export const SETUP_VAT_HINT_PERIOD_KEY = 'setup.vat_hint_period';
export const SETUP_VAT_HINT_PERIODS = ['fiscal_year', 'rolling_12_months'] as const;
export type SetupVatHintPeriod = (typeof SETUP_VAT_HINT_PERIODS)[number];

function schemaOf(q: SetupQuestionDef): SettingSchema {
  if (q.multi === true) return { type: 'string', maxLength: 64 };
  return { type: 'enum', values: [UNANSWERED, ...q.answers.map((a) => a.value)] };
}

function answersInWords(q: SetupQuestionDef, locale: 'en' | 'de-CH'): string {
  return q.answers.map((a) => a.label[locale]).join(', ');
}

const QUESTION_SETTINGS: readonly SettingDef[] = SETUP_QUESTIONS.map((q) => ({
  key: q.key,
  schema: schemaOf(q),
  default: q.multi === true ? '' : UNANSWERED,
  owningCapability: 'manage_settings' as const,
  dialCapability: 'customize' as const,
  area: AREA,
  label: { en: q.label.en, 'de-CH': q.label['de-CH'] },
  description:
    q.personOnly === true
      ? {
          en: `A question of the Einrichten page: ${answersInWords(q, 'en')}. Open until a person answers it; TILL never suggests an answer. Yes shows the VAT steps. Only a person can answer it.`,
          'de-CH': `Eine Frage der Seite Einrichten: ${answersInWords(q, 'de-CH')}. Offen, bis eine Person antwortet; TILL schlägt keine Antwort vor. Ja zeigt die MWST-Schritte. Nur eine Person kann sie beantworten.`,
        }
      : q.multi === true
        ? {
            en: `A question of the Einrichten page, several answers possible (${answersInWords(q, 'en')}). Empty: open. The answer adds or removes setup steps; nothing waits for it.`,
            'de-CH': `Eine Frage der Seite Einrichten, mehrere Antworten möglich (${answersInWords(q, 'de-CH')}). Leer: offen. Die Antwort fügt Schritte hinzu oder nimmt sie weg; nichts wartet darauf.`,
          }
        : {
            en: `A question of the Einrichten page: ${answersInWords(q, 'en')}. The answer adds or removes setup steps; open is allowed and nothing waits for it.`,
            'de-CH': `Eine Frage der Seite Einrichten: ${answersInWords(q, 'de-CH')}. Die Antwort fügt Schritte hinzu oder nimmt sie weg; offen ist erlaubt, nichts wartet darauf.`,
          },
  // An answer describes this business, never a policy another book should inherit (G23).
  portable: 'book' as const,
  ...(q.personOnly === true ? { humanOnly: true } : {}),
}));

export const SETUP_SETTINGS: readonly SettingDef[] = [
  ...QUESTION_SETTINGS,
  {
    key: SETUP_SKIPPED_STEPS_KEY,
    schema: { type: 'string', maxLength: 512 },
    default: '',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    // This book's progress through the hub, not a policy (G23).
    portable: 'book',
    area: AREA,
    label: { en: 'Steps set aside', 'de-CH': 'Beiseitegelegte Schritte' },
    description: {
      en: 'The setup steps this book does not need ("not needed" on the step), as step ids separated by commas. They leave the open count and stay findable under "Not relevant". Only a person sets the VAT steps aside. Empty (default): none.',
      'de-CH': 'Die Schritte, die dieses Buch nicht braucht («Brauche ich nicht» am Schritt), als Schritt-Kennungen mit Komma getrennt. Sie zählen nicht mehr als offen und bleiben unter «Nicht relevant» auffindbar. Die MWST-Schritte legt nur eine Person beiseite. Leer (Standard): keine.',
    },
  },
  {
    key: SETUP_AGENT_MAY_ANSWER_KEY,
    schema: { type: 'enum', values: ['proposal', 'direct'] },
    default: 'proposal',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: AREA,
    label: { en: 'The agent answers setup questions', 'de-CH': 'Der Agent beantwortet Einrichtungsfragen' },
    description: {
      en: 'proposal (default): what an agent answers on the Einrichten page arrives as proposals you confirm with one click. direct: its answers apply at once, under its dial, and the page marks them as the agent\'s. The VAT question stays yours either way. Only a person can change this.',
      'de-CH': 'proposal (Standard): Was ein Agent auf der Seite Einrichten beantwortet, kommt als Vorschläge, die du mit einem Klick bestätigst. direct: Seine Antworten gelten sofort, nach seinen Rechten, und die Seite zeigt sie als seine. Die MWST-Frage bleibt in jedem Fall deine. Nur eine Person kann das ändern.',
    },
  },
  {
    key: SETUP_VAT_HINT_KEY,
    schema: { type: 'integer', min: 0, max: 250000 },
    default: SETUP_VAT_HINT_DEFAULT,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    // Security review (02.12.2026): an agent that zeroes it would silence the MWST hint; only a person changes it.
    humanOnly: true,
    area: AREA,
    label: { en: 'VAT hint from a turnover of (CHF)', 'de-CH': 'MWST-Hinweis ab einem Umsatz von (CHF)' },
    description: {
      en: 'While the book is not registered for VAT, Pendenzen shows a hint once the running year\'s turnover reaches this amount; registration is due from CHF 100\'000 a year (CHF 250\'000 for non-profit sport and culture clubs and charities). 80000 (default); 0 shows no hint. Only a person can change it.',
      'de-CH': 'Solange das Buch nicht für die MWST registriert ist, zeigt Pendenzen einen Hinweis, sobald der Umsatz des laufenden Jahres diesen Betrag erreicht; die Pflicht beginnt bei CHF 100\'000 im Jahr (CHF 250\'000 für nicht gewinnorientierte Sport- und Kulturvereine und gemeinnützige Institutionen). 80000 (Standard); 0 zeigt keinen Hinweis. Nur eine Person kann das ändern.',
    },
  },
  {
    key: SETUP_VAT_HINT_VEREIN_KEY,
    schema: { type: 'integer', min: 0, max: 250000 },
    default: SETUP_VAT_HINT_VEREIN_DEFAULT,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    area: AREA,
    label: { en: 'VAT hint for a club from a turnover of (CHF)', 'de-CH': 'MWST-Hinweis für einen Verein ab einem Umsatz von (CHF)' },
    description: {
      en: 'The same hint for a book declared a non-profit club (the switch below): non-profit sport and culture clubs and charities register from CHF 250\'000 a year. 200000 (default); 0 shows no hint. Undeclared, the lower of this and the general value applies. Only a person can change it.',
      'de-CH': 'Derselbe Hinweis für ein Buch, das als gemeinnütziger Verein erklärt ist (der Schalter darunter): Nicht gewinnorientierte Sport- und Kulturvereine und gemeinnützige Institutionen sind ab CHF 250\'000 im Jahr pflichtig. 200000 (Standard); 0 zeigt keinen Hinweis. Ohne Erklärung gilt der tiefere dieses und des allgemeinen Werts. Nur eine Person kann das ändern.',
    },
  },
  {
    key: SETUP_VAT_HINT_PERIOD_KEY,
    schema: { type: 'enum', values: [...SETUP_VAT_HINT_PERIODS] },
    default: 'fiscal_year',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    // Like the threshold: an agent that narrowed the window could silence the MWST hint; only a person changes it.
    humanOnly: true,
    area: AREA,
    label: { en: 'Turnover the VAT hint reads', 'de-CH': 'Umsatz für den MWST-Hinweis' },
    description: {
      en: 'fiscal_year (default): the hint shows once the running fiscal year to date or the last completed fiscal year reaches the amount, so it stays through the start of the year after the one that crossed it. rolling_12_months: the last twelve months to today. Only a person can change it.',
      'de-CH': 'fiscal_year (Standard): Der Hinweis erscheint, sobald das laufende Geschäftsjahr bis heute oder das letzte abgeschlossene Geschäftsjahr den Betrag erreicht; er bleibt also auch zu Beginn des Jahres nach dem Jahr, das ihn überschritten hat. rolling_12_months: die letzten zwölf Monate bis heute. Nur eine Person kann das ändern.',
    },
  },
  {
    key: SETUP_VAT_HINT_NONPROFIT_KEY,
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    // Security review (02.12.2026): this, and never the menu areas an agent may switch, selects the higher club threshold.
    humanOnly: true,
    // A declaration about this legal entity, like the VAT question: it never travels to another book (G23).
    portable: 'book',
    area: AREA,
    label: { en: 'Non-profit club for the VAT hint', 'de-CH': 'Gemeinnütziger Verein für den MWST-Hinweis' },
    description: {
      en: 'Off (default): the general VAT hint applies. On: you declare the book a non-profit sport or culture club or a charity, and the club value applies. Only a person can change it.',
      'de-CH': 'Aus (Standard): Es gilt der allgemeine MWST-Hinweis. Ein: Du erklärst das Buch als nicht gewinnorientierten Sport- oder Kulturverein oder als gemeinnützige Institution, und es gilt der Wert für Vereine. Nur eine Person kann das ändern.',
    },
  },
];
