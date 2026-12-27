/**
 * D215 point 3 (owner, 20.11.2026): A RULE'S NAME SAYS WHAT IT BOOKS, generated in the Studio from its legs.
 *
 *  - one leg, no Durchlaufkonto: "Auf 6940 Bankspesen" (the account's number and name);
 *  - several legs or a Durchlaufkonto: "Aufgeteilt auf 5 Konten", counting every account the booking touches:
 *    each leg's account, the Durchlaufkonto, and one VAT account per side the codes claim (Vorsteuer for an
 *    input or import code, Umsatzsteuer for an output code), so a payout through its clearing account with a sale
 *    and a fee says the five accounts its legs table shows;
 *  - an ignore rule: "Nicht buchen".
 *
 * `bank.rule_name = label` keeps the person's own label (else the counterparty), the D167 name. What a rule
 * MATCHES ("Hausbank, Geld raus, Text enthält «Übertrag»") is the second line of its entry in the rule dropdown.
 *
 * Pure words over existing data: no engine change, no verb (design pass, section 6, answer 1).
 */

type T = (key: string, params?: Record<string, string | number>) => string;

/** One leg of a rule as both the Bank model and the Pendenzen context hold it. */
export interface RuleShapeLeg {
  accountId: string;
  taxCode: string | null;
  /** The account's number and name as the rules read named them (used when the chart lacks the account). */
  accountNumber?: string;
  accountName?: string;
}

/** The parts of a rule its names are made of. */
export interface RuleShape {
  /** `legs` or `ignore`. */
  outcome: string;
  legs: readonly RuleShapeLeg[];
  viaAccountId: string | null;
  label: string | null;
  counterpartyLabel?: string | null;
  /** What the rule matches (second line of its dropdown entry); absent reads as any direction, any text. */
  direction?: 'in' | 'out' | null;
  matchText?: string | null;
}

/** An account by id, as the chart names it. */
export type AccountOf = (accountId: string) => { number: string; name: string } | undefined;

/** A tax code's kind (`input`, `import`, `output`, `zero`, `exempt`, ...), or undefined. */
export type TaxKindOf = (code: string) => string | undefined;

const VORSTEUER_KINDS: ReadonlySet<string> = new Set(['input', 'import']);
const UMSATZ_KINDS: ReadonlySet<string> = new Set(['output']);

/** "6940 Bankspesen": the number and the name, the number alone when the name is unknown. */
export function accountWords(account: AccountOf, leg: RuleShapeLeg): string {
  const a = account(leg.accountId);
  const number = a?.number ?? leg.accountNumber ?? '';
  const name = a?.name ?? leg.accountName ?? '';
  return [number, name].filter((x) => x !== '').join(' ') || leg.accountId;
}

/** How many accounts a booking by this rule touches (legs, Durchlaufkonto, one VAT account per side). */
export function accountCount(rule: Pick<RuleShape, 'legs' | 'viaAccountId'>, taxKind: TaxKindOf): number {
  const set = new Set<string>();
  for (const leg of rule.legs) {
    if (leg.accountId !== '') set.add(`a:${leg.accountId}`);
    const kind = leg.taxCode === null || leg.taxCode === '' ? undefined : taxKind(leg.taxCode);
    if (kind !== undefined && VORSTEUER_KINDS.has(kind)) set.add('vat:in');
    if (kind !== undefined && UMSATZ_KINDS.has(kind)) set.add('vat:out');
  }
  if (rule.viaAccountId !== null && rule.viaAccountId !== '') set.add(`a:${rule.viaAccountId}`);
  return set.size;
}

/** The name that says what the rule books: "Auf 6940 Bankspesen", "Aufgeteilt auf 5 Konten", "Nicht buchen". */
export function ruleEffectName(t: T, rule: RuleShape, account: AccountOf, taxKind: TaxKindOf): string {
  if (rule.outcome === 'ignore') return t('lines.rule.effectIgnore');
  const legs = rule.legs.filter((l) => l.accountId !== '');
  const first = legs[0];
  if (first === undefined) return rule.label ?? (rule.counterpartyLabel ?? '');
  if (legs.length === 1 && (rule.viaAccountId === null || rule.viaAccountId === '')) return t('lines.rule.effectOne', { account: accountWords(account, first) });
  return t('lines.rule.effectMany', { count: accountCount(rule, taxKind) });
}

/**
 * The rule's name by the person's setting (`bank.rule_name`): its own label first (`label_first`, the default since
 * 20.12.2026, also for a value not known; what it books is the dropdown's second line), what it books (`effect`), or its own label (`label`).
 */
export function ruleDisplayName(t: T, mode: string, rule: RuleShape, account: AccountOf, taxKind: TaxKindOf): string {
  if (mode !== 'effect') {
    const own = rule.label ?? (rule.counterpartyLabel !== null && rule.counterpartyLabel !== undefined && rule.counterpartyLabel !== '' ? rule.counterpartyLabel : '');
    if (own !== '') return own;
  }
  return ruleEffectName(t, rule, account, taxKind);
}

/**
 * D262 round 3, item 1 (`lines.account_room = spare`): a rule in a list's "Buchen auf" column. A rule that books one
 * account (no Durchlaufkonto) and is named by what it books shows that account as number and name, as an agent's
 * proposal does ("6200 Fahrzeugaufwand", the head already says "auf"). Every other rule, and `kept`, shows its name.
 */
export function ruleColumnWords(t: T, mode: string, rule: RuleShape, account: AccountOf, taxKind: TaxKindOf, room: 'spare' | 'kept'): { code: string | null; words: string } {
  // The row's column says where the money goes: under `label_first` (the dropdown's order) it still reads as `effect`.
  const name = ruleDisplayName(t, mode === 'label' ? 'label' : 'effect', rule, account, taxKind);
  if (room !== 'spare' || rule.outcome === 'ignore' || name !== ruleEffectName(t, rule, account, taxKind)) return { code: null, words: name };
  const legs = rule.legs.filter((l) => l.accountId !== '');
  const first = legs[0];
  if (first === undefined || legs.length !== 1 || (rule.viaAccountId !== null && rule.viaAccountId !== '')) return { code: null, words: name };
  const a = account(first.accountId);
  const number = a?.number ?? first.accountNumber ?? '';
  const accountName = a?.name ?? first.accountName ?? '';
  if (accountName === '') return { code: null, words: name };
  return { code: number !== '' ? number : null, words: accountName };
}

/**
 * The second line of a rule's dropdown entry: under `label_first` what it books ("Aufgeteilt auf 4 Konten"), the
 * conditions only on hover; otherwise what it matches, as before.
 */
export function ruleHintWords(t: T, mode: string, rule: RuleShape, account: AccountOf, taxKind: TaxKindOf): string {
  return mode === 'effect' || mode === 'label' ? ruleMatchWords(t, rule) : ruleEffectName(t, rule, account, taxKind);
}

/** What a rule matches, the second line of its dropdown entry: "Hausbank, Geld raus, Text enthält «Übertrag»". */
export function ruleMatchWords(t: T, rule: { counterpartyLabel?: string | null; direction?: 'in' | 'out' | null; matchText?: string | null }): string {
  const parts: string[] = [];
  if (rule.counterpartyLabel !== null && rule.counterpartyLabel !== undefined && rule.counterpartyLabel !== '') parts.push(rule.counterpartyLabel);
  if (rule.direction !== null && rule.direction !== undefined) parts.push(t(rule.direction === 'in' ? 'lines.rule.matchIn' : 'lines.rule.matchOut'));
  if (rule.matchText !== null && rule.matchText !== undefined && rule.matchText !== '') parts.push(t('lines.rule.matchText', { text: rule.matchText }));
  return parts.join(', ');
}
