/**
 * A04, the opening-balance step's two settings (D172: every behaviour a setting with a sensible default).
 * Kept in its own module and spread into `SETTINGS` as ONE line (the `KREDITOREN_SETTINGS` precedent), so
 * the parallel builds do not collide over the tail of the registry.
 *
 * WHAT `ledger.opening_difference_account` DECIDES, AND WHAT IT DOES NOT. An opening set that does not tie out is REFUSED (`unbalanced`),
 * never plugged: OR Art. 958c Abs. 1 Ziff. 2 wants the position complete and the gap visible, so booking a
 * difference always takes a caller who names the clarification account (`differenceAccount`). This setting
 * changes none of that. It names the account the refusal RECOMMENDS (`differenceAccountHint`) and the one the
 * opening-balance page offers first when a difference is left; the person still picks it, on screen, before
 * the preview. KMU 9100 Eröffnungsbilanz is the default because it is the engine's existing rule
 * (`OPENING_CONTRA_ACCOUNT_NUMBER`) and the account A19's bank opening balance books against, so a book that
 * uses both keeps one clearing account rather than two lines of equity.
 *
 * `ledger.opening_accounts_listed` decides which accounts are OFFERED, never which may be booked: what the post takes on
 * which day is `set_opening_balances`'s own rule and no setting moves it.
 */

import type { SettingDef } from '../settings/registry.js';

/** The setting key, read by `setOpeningBalances`'s refusal and by the Studio's difference picker. */
export const OPENING_DIFFERENCE_ACCOUNT_SETTING = 'ledger.opening_difference_account';

/** Which accounts `get_opening_draft` offers for typing an opening position. */
export const OPENING_ACCOUNTS_LISTED_SETTING = 'ledger.opening_accounts_listed';

const AREA = { id: 'A04', label: { en: 'Opening balances', 'de-CH': 'Eröffnungsbilanz' } } as const;

export const OPENING_SETTINGS: readonly SettingDef[] = [
  {
    key: OPENING_DIFFERENCE_ACCOUNT_SETTING,
    schema: { type: 'string', maxLength: 8 },
    default: '9100',
    owningCapability: 'post',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Account for an opening difference', 'de-CH': 'Konto für eine Eröffnungsdifferenz' },
    description: {
      en: '9100 (default, KMU Eröffnungsbilanz): an opening balance sheet that does not tie out is refused, and this is the account the refusal suggests and the page offers first for booking the difference explicitly. Another account number: that account is suggested instead. A difference is never booked unless you pick the account.',
      'de-CH': '9100 (Standard, KMU Eröffnungsbilanz): Eine Eröffnungsbilanz, die nicht aufgeht, wird abgelehnt; dieses Konto schlägt die Ablehnung vor, und die Seite bietet es zuerst an, um die Differenz ausdrücklich zu buchen. Eine andere Kontonummer: Dieses Konto wird vorgeschlagen. Eine Differenz wird nie gebucht, ohne dass du das Konto wählst.',
    },
  },
  {
    key: OPENING_ACCOUNTS_LISTED_SETTING,
    schema: { type: 'enum', values: ['by_day', 'balance_sheet', 'all'] },
    default: 'by_day',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    area: AREA,
    label: { en: 'Accounts offered for the opening', 'de-CH': 'Konten für die Eröffnung' },
    description: {
      en: 'by_day (default): on the first day of a business year the accounts of the balance sheet, on any other day income and expense as well, because a book that starts in the middle of the year brings the result so far. balance_sheet: always the balance sheet only. all: always every account. This decides what is offered, not what can be booked: income and expense on the first day of a business year are refused either way.',
      'de-CH': 'by_day (Standard): am ersten Tag eines Geschäftsjahrs die Konten der Bilanz, an jedem anderen Tag auch Ertrag und Aufwand, weil ein Buch, das mitten im Jahr beginnt, das bisherige Ergebnis mitbringt. balance_sheet: immer nur die Bilanz. all: immer alle Konten. Das bestimmt, was angeboten wird, nicht was gebucht werden kann: Ertrag und Aufwand am ersten Tag eines Geschäftsjahrs werden so oder so abgelehnt.',
    },
  },
];
