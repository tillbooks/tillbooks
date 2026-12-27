/**
 * What the engine said about a booking it took all the same (`missingCostCentre`, `icWarnings` of `post_entry`): said once, in the
 * notice after booking. Whether it warns, refuses or stays silent are the settings `costing.missing_axis`, `group.ic_partner_on_line`
 * and `group.ic_manual_posting`.
 */
type Words = (key: string, values: Record<string, string>) => string;

export function bookingWarnings(answer: Record<string, unknown> | undefined, t: Words): string {
  const rows = (key: string): Record<string, unknown>[] => (Array.isArray(answer?.[key]) ? (answer[key] as Record<string, unknown>[]) : []);
  const ic = rows('icWarnings');
  const say = (key: string, accounts: unknown[]): string[] =>
    accounts.length === 0 ? [] : [t(`journal.warned.${key}`, { accounts: [...new Set(accounts.map(String))].join(', ') })];
  return [
    ...say('costCentre', rows('missingCostCentre').map((l) => l.accountNumber)),
    ...say('partner', ic.filter((w) => w.code === 'partner_missing').map((w) => w.account)),
    ...say('manual', ic.filter((w) => w.code === 'manual_posting').map((w) => w.account)),
  ].join(' ');
}
