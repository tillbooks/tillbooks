/**
 * Whether the six months of Art. 958 Abs. 3 OR (drawing up the accounts and submitting them to the organ in charge)
 * hold for a legal form.
 *
 * Sources (SR 220 as of 2026-10-01, SR 210 as of 2026-07-01): Art. 957 Abs. 1 Ziff. 2 OR puts every legal person under
 * the full duty; Abs. 2 takes out a Verein that need not be entered in the Handelsregister (Ziff. 2; Art. 61 Abs. 2 ZGB
 * says which must) and a Stiftung freed from an auditor (Ziff. 3; Art. 83b Abs. 2 ZGB). TILL holds neither fact, so each
 * is a question of its own in the settings. No setting frees a Genossenschaft: the law knows no exception for it.
 */

export const ASSOCIATION_SETTING = 'closing.association_must_register';
export const FOUNDATION_SETTING = 'closing.foundation_without_auditor';

export interface AccountsTermAnswers {
  readonly associationMustRegister: 'unknown' | 'yes' | 'no';
  readonly foundationWithoutAuditor: 'no' | 'yes';
}

/** `applies`: the law sets the day. `if_registered`: only for a Verein that must be entered, and nobody has said so. */
export type AccountsTerm = 'applies' | 'if_registered' | 'none';

export function accountsTermOf(legalForm: string | null, answers: AccountsTermAnswers): AccountsTerm {
  if (legalForm === 'genossenschaft') return 'applies';
  if (legalForm === 'stiftung') return answers.foundationWithoutAuditor === 'yes' ? 'none' : 'applies';
  if (legalForm !== 'verein' || answers.associationMustRegister === 'no') return 'none';
  return answers.associationMustRegister === 'yes' ? 'applies' : 'if_registered';
}
