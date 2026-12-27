/**
 * A46 K1 (US-A46.44 to .48): the group report, read only, through `groupReadGate`.
 *
 * The companies asked are the group's members during the period (both ends inclusive); the gate admits
 * each one on its own and drops the rest without naming them. Accounts are combined by number with every
 * differing name shown (`group.view_match` `number`, today's only value in K1). A company that left during the
 * period is read up to its last day in the group (US-A46.29), so nothing it booked after that day counts (one that left and
 * came back reads at the end of its last span: a balance, with what it booked in between); each column
 * names the days it `belonged` and the day its balances stand at (`asOf`). A total per row is given
 * only when every admitted company books in one currency; the translation for the view is K6's.
 */
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import type { GroupCtx } from './groupCtx.js';
import { isDate, memberSpans } from './structure.js';
import { idRefusal } from './resolve.js';


interface TbRow {
  account?: { number?: unknown; name?: unknown };
  closingMinor?: unknown;
}

export function groupReport(gctx: GroupCtx, input: { periodStart?: unknown; periodEnd?: unknown }): Result {
  const group = gctx.port.groupById(gctx.groupId);
  if (group === undefined) return idRefusal();
  const { periodStart, periodEnd } = input;
  if (!isDate(periodStart)) return err('invalid_input', { field: 'periodStart' });
  if (!isDate(periodEnd)) return err('invalid_input', { field: 'periodEnd' });
  if (periodEnd < periodStart) return err('invalid_input', { field: 'periodEnd' });

  const history = gctx.port.history(gctx.groupId);
  // The member set: every company the one membership rule (`memberSpans`, any holder's row in force) counts
  // on some day of the period, never the single latest row across holders (critic K1 r2 finding 1).
  const belonged = new Map(
    gctx.port
      .memberRows(gctx.groupId)
      .filter((m) => m.kind === 'instance')
      .map((m) => [m.companyWorkspaceId, memberSpans(history, m.companyWorkspaceId, periodStart, periodEnd)] as const)
      .filter(([, spans]) => spans.length > 0),
  );
  const companies = [...belonged.keys()];

  const opened = gctx.read({ groupId: gctx.groupId, actor: gctx.actor, identitySource: gctx.identitySource, companies, readers: ['balances'] });
  if (!opened.ok) return opened;
  const { admitted, hidden } = opened.answer;

  const columns: { company: string; baseCurrency: string; belonged: { from: string; to: string }[]; asOf: string }[] = [];
  const byNumber = new Map<string, { number: string; names: Set<string>; amounts: Record<string, number> }>();
  for (const member of admitted) {
    const spans = belonged.get(member.company)!;
    const asOf = spans.at(-1)!.to;
    const tb = member.balances({ periodStart, periodEnd: asOf });
    if (!tb.ok) return tb;
    columns.push({ company: member.company, baseCurrency: typeof tb.baseCurrency === 'string' ? tb.baseCurrency : '', belonged: spans, asOf });
    const rows = Array.isArray(tb.rows) ? (tb.rows as TbRow[]) : [];
    for (const r of rows) {
      const number = typeof r.account?.number === 'string' ? r.account.number : String(r.account?.number ?? '');
      const name = typeof r.account?.name === 'string' ? r.account.name : '';
      const amount = typeof r.closingMinor === 'number' ? r.closingMinor : 0;
      const line = byNumber.get(number) ?? { number, names: new Set<string>(), amounts: {} };
      if (name !== '') line.names.add(name);
      line.amounts[member.company] = (line.amounts[member.company] ?? 0) + amount;
      byNumber.set(number, line);
    }
  }
  const currencies = new Set(columns.map((c) => c.baseCurrency));
  const oneCurrency = currencies.size <= 1;
  const numbers = [...byNumber.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const rows = numbers.map((n) => {
    const line = byNumber.get(n)!;
    const total = Object.values(line.amounts).reduce((s, v) => s + v, 0);
    return { number: n, names: [...line.names].sort(), amounts: line.amounts, totalMinor: oneCurrency ? total : null };
  });
  return ok({
    groupId: gctx.groupId,
    period: { start: periodStart, end: periodEnd },
    currency: oneCurrency ? (columns[0]?.baseCurrency ?? group.currency) : null,
    columns,
    rows,
    hidden,
    totalsWithheld: oneCurrency ? null : 'mixed_currency',
    companiesRead: admitted.length,
  });
}
