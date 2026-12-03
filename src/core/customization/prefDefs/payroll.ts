/**
 * The Lohn page (area 12, cluster Q) for one person: the owner's layout pick of 25.11.2026. The page gear
 * (`PageViewMenu`) sets it under "Seite zeigen als", Meine Einstellungen finds it by its own words (D212). The
 * engine reads none of it: `list_payroll_handoffs`, `payroll_year` and `list_payroll_net_pay_runs` answer the
 * same rows whatever a person's view is.
 */

import type { PrefArea, PrefDef } from './types.js';

const PAYROLL: PrefArea = { id: 'payroll', label: { en: 'Payroll', 'de-CH': 'Lohn' } };

export const PAYROLL_PREFS: readonly PrefDef[] = [
  {
    // The owner's pick (25.11.2026): A "Monate mit Zeile" by default, C "Monate links, Monat rechts" as the
    // alternative (D172: every behaviour a setting with a default).
    key: 'payroll.page_layout',
    schema: { type: 'enum', values: ['rows', 'split'] },
    default: 'rows',
    scope: 'person',
    area: PAYROLL,
    label: { en: 'Show page as', 'de-CH': 'Seite zeigen als' },
    description: {
      en: 'Months with rows (default): the wage months as a list, a month opens under its row with its four steps. Months left, month right: the year in four figures on top, the months on the left, the chosen month on the right.',
      'de-CH': 'Monate mit Zeile (Standard): Die Lohnmonate als Liste, ein Monat öffnet sich unter seiner Zeile mit seinen vier Schritten. Monate links, Monat rechts: Oben das Jahr in vier Zahlen, links die Monate, rechts der gewählte Monat.',
    },
    valueLabels: {
      rows: { en: 'Months with rows', 'de-CH': 'Monate mit Zeile' },
      split: { en: 'Months left, month right', 'de-CH': 'Monate links, Monat rechts' },
    },
  },
];
