/**
 * Q04 (D242): the two Lohn checklists, shipped product data on the G22 engine.
 *
 * `lohn_monat` (lo-run-checklist): the month of a hand-off payroll. TILL computes no wage (decision l1), so
 * every step the payroll provider, the bank or an insurer's portal performs is a dated attestation (the
 * `filed_attestation` kind: the person says when it happened); the two steps TILL performs name their verb
 * (`payroll_handoff_export`, `wage_journal_post`). The entry and exit steps (lo-emp-register,
 * lo-emp-exit-docs) hang on a choice the engine derives: `no` while the setting is off (default), else from
 * the start and end dates in the month (`src/core/payroll/checklistDerive.ts`).
 *
 * `lohn_jahr`: the year. The Ausgleichskasse's Schlussabrechnung (always in), the Lohnausweise, and the
 * off-by-default steps: account 2270 balanced per insurer (lo-ye-2270, `payroll.check_2270`), the recipients'
 * own portals without a certified payroll program (lo-elm-manual, `payroll.checklist_elm_manual`), and the
 * subsequent ordinary assessment of people taxed at source (lo-qst-nov, `payroll.checklist_qst_nov`).
 */

import type { ChecklistTemplate, ChecklistTemplateItem } from '../types.js';
import { YES_NO } from './yearClose.js';

export const LOHN_MONAT_TEMPLATE_ID = 'lohn_monat';
export const LOHN_JAHR_TEMPLATE_ID = 'lohn_jahr';

const LOHN = '/personal';
const NEW_PERSON = { itemId: 'new_person', optionId: 'yes' } as const;
const EXIT = { itemId: 'person_left', optionId: 'yes' } as const;

const MONTH_ITEMS: readonly ChecklistTemplateItem[] = [
  {
    itemId: 'handoff_exported',
    title: 'Lohnstammdaten an das Lohnprogramm übergeben',
    ownerKind: 'human',
    evidenceKind: 'filed_attestation',
    signoffKind: 'filed_attestation',
    verb: 'payroll_handoff_export',
    deepLink: LOHN,
    dueOffsetDays: -5,
  },
  {
    itemId: 'payroll_run',
    title: 'Lohnlauf im Lohnprogramm abgeschlossen',
    ownerKind: 'human',
    evidenceKind: 'filed_attestation',
    signoffKind: 'filed_attestation',
    prerequisiteItemId: 'handoff_exported',
    dueOffsetDays: -3,
  },
  {
    itemId: 'wage_journal_posted',
    title: 'Lohnjournal gebucht',
    ownerKind: 'human',
    evidenceKind: 'filed_attestation',
    signoffKind: 'filed_attestation',
    verb: 'wage_journal_post',
    deepLink: LOHN,
    prerequisiteItemId: 'payroll_run',
    dueOffsetDays: 5,
  },
  {
    itemId: 'net_pay_paid',
    title: 'Nettolöhne bezahlt',
    ownerKind: 'human',
    evidenceKind: 'filed_attestation',
    signoffKind: 'filed_attestation',
    deepLink: '/payments',
    prerequisiteItemId: 'payroll_run',
    dueOffsetDays: 0,
  },
  {
    itemId: 'insurers_declared',
    title: 'Sozialversicherungen und Quellensteuer abgerechnet',
    ownerKind: 'human',
    evidenceKind: 'filed_attestation',
    signoffKind: 'filed_attestation',
    prerequisiteItemId: 'payroll_run',
    dueOffsetDays: 10,
  },
  {
    itemId: 'new_person',
    title: 'Neue Person im Monat?',
    ownerKind: 'system',
    evidenceKind: 'choice',
    derive: 'payroll_new_person',
    options: YES_NO,
    deepLink: LOHN,
  },
  {
    itemId: 'register_new_person',
    title: 'Neue Person anmelden: Ausgleichskasse, UVG, BVG, KTG',
    ownerKind: 'human',
    evidenceKind: 'filed_attestation',
    signoffKind: 'filed_attestation',
    deepLink: LOHN,
    prerequisiteItemId: 'new_person',
    includedWhen: NEW_PERSON,
    dueOffsetDays: 0,
  },
  {
    itemId: 'person_left',
    title: 'Austritt im Monat?',
    ownerKind: 'system',
    evidenceKind: 'choice',
    derive: 'payroll_exit',
    options: YES_NO,
    deepLink: LOHN,
  },
  {
    itemId: 'exit_documents',
    title: 'Austritt: Pensionskasse melden, Arbeitgeberbescheinigung ablegen, Lohnausweis ausstellen',
    ownerKind: 'human',
    evidenceKind: 'filed_attestation',
    signoffKind: 'filed_attestation',
    deepLink: LOHN,
    prerequisiteItemId: 'person_left',
    includedWhen: EXIT,
    dueOffsetDays: 10,
  },
];

export const LOHN_MONAT_TEMPLATE: ChecklistTemplate = {
  templateId: LOHN_MONAT_TEMPLATE_ID,
  kind: 'lohn_monat',
  label: 'Lohn: Monat',
  description: 'Der Lohnmonat mit externem Lohnprogramm: Stammdaten übergeben, Lohnlauf, Lohnjournal buchen, Nettolöhne bezahlen, abrechnen.',
  periodKind: 'month',
  anchor: 'statements',
  items: MONTH_ITEMS,
};

const AK_2270 = { itemId: 'check_2270_on', optionId: 'yes' } as const;
const ELM = { itemId: 'elm_manual_on', optionId: 'yes' } as const;
const QST = { itemId: 'source_tax_people', optionId: 'yes' } as const;

const YEAR_ITEMS: readonly ChecklistTemplateItem[] = [
  {
    itemId: 'lohnausweise_issued',
    title: 'Lohnausweise ausgestellt',
    ownerKind: 'human',
    evidenceKind: 'filed_attestation',
    signoffKind: 'filed_attestation',
    deepLink: LOHN,
    dueOffsetDays: 31,
  },
  {
    itemId: 'ak_final_booked',
    title: 'Schlussabrechnung der Ausgleichskasse gebucht',
    ownerKind: 'human',
    evidenceKind: 'filed_attestation',
    signoffKind: 'filed_attestation',
    deepLink: '/journal?account=2270',
    dueOffsetDays: 90,
  },
  {
    itemId: 'check_2270_on',
    title: 'Konto 2270 prüfen?',
    ownerKind: 'system',
    evidenceKind: 'choice',
    derive: 'payroll_check_2270',
    options: YES_NO,
  },
  {
    itemId: 'account_2270_balanced',
    title: 'Konto 2270 pro Versicherer ausgeglichen',
    ownerKind: 'human',
    evidenceKind: 'filed_attestation',
    signoffKind: 'filed_attestation',
    deepLink: '/journal?account=2270',
    prerequisiteItemIds: ['ak_final_booked', 'check_2270_on'],
    includedWhen: AK_2270,
    dueOffsetDays: 120,
  },
  {
    itemId: 'elm_manual_on',
    title: 'Ohne zertifiziertes Lohnprogramm?',
    ownerKind: 'system',
    evidenceKind: 'choice',
    derive: 'payroll_elm_manual',
    options: YES_NO,
  },
  {
    itemId: 'portals_declared',
    title: 'Lohndeklaration in den Portalen: Ausgleichskasse, Suva oder UVG-Versicherer, BVG, KTG, Quellensteuer',
    ownerKind: 'human',
    evidenceKind: 'filed_attestation',
    signoffKind: 'filed_attestation',
    prerequisiteItemId: 'elm_manual_on',
    includedWhen: ELM,
    dueOffsetDays: 30,
  },
  {
    itemId: 'source_tax_people',
    title: 'Quellensteuerpflichtige Personen?',
    ownerKind: 'system',
    evidenceKind: 'choice',
    derive: 'payroll_source_tax',
    options: YES_NO,
  },
  {
    itemId: 'qst_nov_checked',
    title: 'Nachträgliche ordentliche Veranlagung geprüft (über der Lohngrenze oder auf Antrag)',
    ownerKind: 'human',
    evidenceKind: 'filed_attestation',
    signoffKind: 'filed_attestation',
    deepLink: LOHN,
    prerequisiteItemId: 'source_tax_people',
    includedWhen: QST,
    dueOffsetDays: 90,
  },
];

export const LOHN_JAHR_TEMPLATE: ChecklistTemplate = {
  templateId: LOHN_JAHR_TEMPLATE_ID,
  kind: 'lohn_jahr',
  label: 'Lohn: Jahr',
  description: 'Das Lohnjahr: Lohnausweise, Schlussabrechnung der Ausgleichskasse, Konto 2270 und die Deklarationen.',
  periodKind: 'year',
  anchor: 'statements',
  items: YEAR_ITEMS,
};
