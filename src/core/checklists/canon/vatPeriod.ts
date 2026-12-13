/**
 * The `vat_period` template: one MWST-Abrechnungsperiode from open books to a filed, locked, paid
 * return, as shipped product data (spec G22 §4).
 *
 * Ten items in journey order. Three are live system checks that nobody ticks (the ledger knows),
 * two are agent verb items whose evidence the engine binds by re-running the verb, three are human
 * sign-offs (the bridge review, the ePortal attestation with a date, the payment), one is the
 * `vat_mark_filed` lock read live off A03, and one (8b, leg 2) is the settlement posting the ledger
 * proves. The three items that may never be skipped are the computed
 * return, the lock and the payment: the canon can be waived consciously elsewhere, never there.
 *
 * DEADLINES. Items 7 to 9 carry the statutory rules (`vat_filing_60`, Art. 71 Abs. 1 MWSTG;
 * `vat_payment_60`, Art. 86 Abs. 1 MWSTG; both resolve by `vatStatutoryDueDate` in
 * `src/core/vat/dueDate.ts` under the workspace's `vat.due_rule` (default `earliest`), the one source, which cites the ESTV pages read
 * 12.12.2026; fedlex https://www.fedlex.admin.ch/eli/cc/2009/615/de#art_71 and #art_86). The 30/45/55-day interior
 * offsets are product pacing, not law, and items 1 to 3 inherit item 4's date so a fresh run never
 * opens with three overdue rows.
 *
 * ITEM 9 IS A HUMAN SIGN-OFF, decided after reading `src/core/vat/abrechnung.ts`: A07 posts nothing
 * (`markVatPeriodFiled` mints no entry), so there is no filed line and no bank link from which the
 * PAYMENT could be derived.
 *
 * ITEM 8b (leg 2, spec §10.7) is the MWST-Saldierung: A38's `vat_settlement_post` transfers the filed
 * period's balances on 2200, 1170 and 1171 to 2201, dated the period end, inside the hard-locked
 * period under the `source='vat_settlement'` carve-out. A posting row: the verb is the act, the probe
 * reads the `vat_settlement` row, and `vat_settlement_reverse` is its undo. Unconditional: a period
 * that has a return has a method, and under D129 Q3 a Saldo period settles too (through 3809).
 */

import type { ChecklistTemplate } from '../types.js';

export const VAT_PERIOD_TEMPLATE_ID = 'vat_period';

const VAT_PERIOD: ChecklistTemplate = {
  templateId: VAT_PERIOD_TEMPLATE_ID,
  kind: 'vat_period',
  label: 'MWST-Periode',
  description:
    'Eine MWST-Abrechnungsperiode von den offenen Büchern bis zur eingereichten, gesperrten und ' +
    'bezahlten Abrechnung: drei Prüfungen, die das System selbst erfüllt, die berechnete Abrechnung, ' +
    'die geprüfte Abstimmung, der eCH-0217-Export, die Bestätigung der Einreichung im ePortal, die ' +
    'Sperre der Periode und die Zahlung.',
  periodKind: 'vat_period',
  anchor: 'vat_return',
  items: [
    {
      itemId: 'no_drafts',
      title: 'Keine Entwürfe bis Periodenende',
      ownerKind: 'system',
      evidenceKind: 'check',
      check: 'no_drafts',
      deepLink: '/journal',
      dueLikeItemId: 'vat_return_computed',
    },
    {
      itemId: 'bank_reconciled',
      title: 'Bank abgestimmt',
      ownerKind: 'system',
      evidenceKind: 'check',
      check: 'bank_reconciled',
      deepLink: '/reconciliation',
      dueLikeItemId: 'vat_return_computed',
    },
    {
      itemId: 'tax_codes_complete',
      title: 'Steuercodes vollständig',
      ownerKind: 'system',
      evidenceKind: 'check',
      check: 'no_missing_tax_codes',
      deepLink: '/journal',
      dueLikeItemId: 'vat_return_computed',
    },
    {
      itemId: 'vat_return_computed',
      title: 'Abrechnung berechnet',
      ownerKind: 'agent',
      evidenceKind: 'verb_result',
      verb: 'vat_return',
      deepLink: '/mwst',
      // r-agent (12.12.2026): the agent prepares the period's open bank lines as Vorschläge, then reports.
      agentStep:
        'Prepare the period: read vat_period_checks {workspaceId: "{workspaceId}", periodStart: "{periodStart}", ' +
        'periodEnd: "{periodEnd}"}; openBankLines counts the bank lines dated inside the period that have no ' +
        'decision. List them with list_bank_inbox {workspaceId: "{workspaceId}", status: "open", from: "{periodStart}", ' +
        'to: "{periodEnd}"} and, for each line you can place, call book_bank_line as you would for any line: under ' +
        'the agent seat the post dial DRAFTS it as a Vorschlag for the owner, it never posts by itself. Leave a ' +
        'line you cannot place. Then read vat_period_checks again and report what is left: the open bank lines ' +
        'still without a Vorschlag, and withoutReceipt (bookings the return draws on that still need a receipt).',
      prerequisiteItemIds: ['no_drafts', 'bank_reconciled', 'tax_codes_complete'],
      dueOffsetDays: 30,
      undeletable: true,
    },
    {
      itemId: 'abstimmung_reviewed',
      title: 'Abstimmung geprüft',
      ownerKind: 'human',
      evidenceKind: 'signoff',
      signoffKind: 'abstimmung_reviewed',
      precondition: 'abstimmung_resolved',
      deepLink: '/mwst',
      prerequisiteItemId: 'vat_return_computed',
      dueOffsetDays: 45,
    },
    {
      itemId: 'ech0217_exported',
      title: 'eCH-0217 exportiert',
      ownerKind: 'agent',
      evidenceKind: 'verb_result',
      verb: 'vat_export_ech0217',
      deepLink: '/mwst',
      prerequisiteItemId: 'abstimmung_reviewed',
      dueOffsetDays: 55,
    },
    {
      itemId: 'eportal_filed',
      title: 'Im ESTV ePortal eingereicht',
      ownerKind: 'human',
      evidenceKind: 'filed_attestation',
      signoffKind: 'filed_attestation',
      deepLink: '/mwst',
      prerequisiteItemId: 'ech0217_exported',
      deadlineRule: 'vat_filing_60',
    },
    {
      itemId: 'period_locked',
      title: 'MWST-Periode sperren',
      ownerKind: 'human',
      evidenceKind: 'check',
      check: 'period_locked_vat_filed',
      verb: 'vat_mark_filed',
      deepLink: '/mwst',
      prerequisiteItemId: 'eportal_filed',
      deadlineRule: 'vat_filing_60',
      undeletable: true,
    },
    {
      itemId: 'vat_settled',
      title: 'MWST-Konten saldiert',
      ownerKind: 'human',
      evidenceKind: 'posting',
      verb: 'vat_settlement_post',
      reverseVerb: 'vat_settlement_reverse',
      verbInput: 'period',
      probe: 'vat_settlement_posted',
      deepLink: '/mwst',
      prerequisiteItemId: 'period_locked',
      deadlineRule: 'vat_payment_60',
    },
    {
      itemId: 'settlement_booked',
      title: 'Zahlung oder Gutschrift verbucht',
      ownerKind: 'human',
      evidenceKind: 'signoff',
      signoffKind: 'settlement_booked',
      requiresEvidenceRef: true,
      deepLink: '/reconciliation',
      prerequisiteItemId: 'period_locked',
      deadlineRule: 'vat_payment_60',
      undeletable: true,
    },
  ],
};

export const VAT_PERIOD_TEMPLATE: ChecklistTemplate = VAT_PERIOD;
