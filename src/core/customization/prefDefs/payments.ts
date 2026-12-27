/**
 * D213 (R19 of the MCP-first audit), the PAYMENTS area: whether the Studio asks once more before a payment
 * posts. It lived in the browser's `localStorage` (`till-payment-confirm:<workspaceId>`, P9 and D38), so it
 * did not follow the person to another device and nothing could read it. It is a preference now, still per
 * workspace (a bookkeeper who stops the dialog on a test workspace has not stopped it on a client's book).
 *
 * D38 STILL HOLDS: the value decides whether a dialog appears, never what posts. The intent token is
 * attached by the request builders with no parameter for it (`intent-is-not-presentational.test.ts`).
 *
 * Not in `AGENT_MAY_SET_PREFS` (`./agentAccess.ts`): the dialog is the person's own last look before money
 * moves, so an agent may not switch it off for them (R5, `prefs_set { forPerson }`).
 */

import type { PrefArea, PrefDef } from './types.js';

const PAYMENTS: PrefArea = { id: 'payments', label: { en: 'Payments', 'de-CH': 'Zahlungen' } };

export const PAYMENTS_PREFS: readonly PrefDef[] = [
  {
    key: 'payments.confirm_post',
    schema: { type: 'boolean' },
    default: true,
    scope: 'workspace',
    area: PAYMENTS,
    label: { en: 'Ask before a payment posts', 'de-CH': 'Vor dem Buchen einer Zahlung nachfragen' },
    description: {
      en: 'Shows a confirmation with the amount before a payment is recorded or allocated.',
      'de-CH': 'Zeigt vor dem Erfassen oder Zuteilen einer Zahlung eine Bestätigung mit dem Betrag.',
    },
  },
  {
    key: 'payments.planning_start_account',
    schema: { type: 'enum', values: ['first_account', 'all_accounts'] },
    default: 'first_account',
    scope: 'workspace',
    area: PAYMENTS,
    label: { en: 'Payment planning starts with', 'de-CH': 'Zahlungsplanung beginnt mit' },
    description: {
      en: 'Which balance the planning page shows first. Payments are always proposed for one account.',
      'de-CH': 'Welchen Stand die Planung zuerst zeigt. Zahlungen schlägt sie immer für ein Konto vor.',
    },
    valueLabels: {
      first_account: { en: 'The first account', 'de-CH': 'Dem ersten Konto' },
      all_accounts: { en: 'All accounts', 'de-CH': 'Allen Konten' },
    },
  },
];
