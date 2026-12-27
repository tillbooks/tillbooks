/**
 * Which accounts the chart itself calls money: group 100 «Flüssige Mittel» of the Kontenrahmen KMU (1000 Kasse, 1020
 * Bankguthaben, 1045 cards, up to 1059; the group 106 of short-term securities and the 109 transfer accounts follow).
 * TILL's chart stores no group on the account: in the Kontenrahmen KMU the first digits of the number ARE the group,
 * and single accounts may be added or left out while the structure stays (Schulkontenrahmen KMU, kmu.admin.ch). So an
 * account a person adds (1021, 1025, 10201, "1020.EUR") is in the group by its own number, and a Forderung, its
 * Delkredere, a Vorrat or a Maschine never is. A number that says nothing ("Sonderkonto") is not known to be money.
 *
 * Pure, no imports: the engine (`banking/bankAccounts.ts`) and the Studio's picker read the same rule.
 */
export function isLiquidFundsAccount(account: { number: string; type: string }): boolean {
  return account.type === 'asset' && /^\s*10[0-5]\d/.test(account.number);
}
