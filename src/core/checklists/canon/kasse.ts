/**
 * D243 R02, the Kasse's two checklist templates (ka-close-month, ka-count-year-end), shipped product data. Each item
 * is a live check composed in `src/core/cash/count/checks.ts`; a book that never uses a Kasse passes them all.
 *
 * - `kasse_monat`: one calendar month of the Kassen: every day with movement closed (when the day close is in use),
 *   never a negative day-end balance (BVGer A-5892/2018 E. 3.1: a negative cash balance proves missing bookings),
 *   at least one count (ESTV MI 16 Ziff. 1.6.3: regular counts).
 * - `kasse_jahr`: the fiscal year end: the year-end count of every Kasse lies as a Beleg (its protocol PDF), and the
 *   year was never negative.
 */
import type { ChecklistTemplate } from '../types.js';

export const KASSE_MONAT_TEMPLATE_ID = 'kasse_monat';
export const KASSE_JAHR_TEMPLATE_ID = 'kasse_jahr';

export const KASSE_MONAT_TEMPLATE: ChecklistTemplate = {
  templateId: KASSE_MONAT_TEMPLATE_ID,
  kind: 'kasse_monat',
  label: 'Kasse Monat',
  description: 'Die Kassen eines Monats: Tage abgeschlossen, nie negativ, mindestens einmal gezählt.',
  periodKind: 'month',
  anchor: 'statements',
  items: [
    { itemId: 'cash_days_closed', title: 'Kassentage abgeschlossen', ownerKind: 'system', evidenceKind: 'check', check: 'cash_days_closed', deepLink: '/kasse', dueOffsetDays: 5 },
    { itemId: 'cash_never_negative', title: 'Kasse nie negativ', ownerKind: 'system', evidenceKind: 'check', check: 'cash_never_negative', deepLink: '/kasse', dueOffsetDays: 5 },
    { itemId: 'cash_counted', title: 'Kasse gezählt', ownerKind: 'system', evidenceKind: 'check', check: 'cash_counted', deepLink: '/kasse', dueOffsetDays: 5 },
  ],
};

export const KASSE_JAHR_TEMPLATE: ChecklistTemplate = {
  templateId: KASSE_JAHR_TEMPLATE_ID,
  kind: 'kasse_jahr',
  label: 'Kasse Jahresabschluss',
  description: 'Die Kassen am Jahresende: Kassensturzprotokoll als Beleg, nie negativ.',
  periodKind: 'year',
  anchor: 'statements',
  items: [
    { itemId: 'cash_year_end_counted', title: 'Kassensturzprotokoll zum Jahresende', ownerKind: 'system', evidenceKind: 'check', check: 'cash_year_end_counted', deepLink: '/kasse', dueOffsetDays: 30 },
    { itemId: 'cash_never_negative', title: 'Kasse nie negativ', ownerKind: 'system', evidenceKind: 'check', check: 'cash_never_negative', deepLink: '/kasse', dueOffsetDays: 30 },
  ],
};
