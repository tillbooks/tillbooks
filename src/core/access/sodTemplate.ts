/**
 * D278 / US-A24.54: the five-pair template of `access.sod_rules`, in a leaf module so the settings registry can read
 * it without importing the access engine. Each pair names two rights (capability ids) or two action ids (verb
 * names, D281 decision 1), joined by `+`, pairs separated by commas:
 *
 *   1. supplier payment details and payment release (`set_creditor_payment_options` + `release_payment_batch`);
 *   2. supplier bill entry and approval (`create_vendor_bill` + `approve_vendor_bill`);
 *   3. posting and review sign-off (`post` + `review`);
 *   4. member management and payroll (`manage_members` + `hr.payroll`);
 *   5. settings and the agent dial (`manage_settings` + `manage_agent_dial`).
 *
 * The template is the setting's default and does nothing while `access.sod_mode` is `off` (today).
 */
export const SOD_RULES_TEMPLATE =
  'set_creditor_payment_options+release_payment_batch, create_vendor_bill+approve_vendor_bill, post+review, manage_members+hr.payroll, manage_settings+manage_agent_dial';
