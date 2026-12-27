/**
 * A46 K2: `group_get` answers the group's depth, its group keys and the K2 master data (the Konzern chart in force,
 * the mappings, the partner rows and the group rates), so the Studio and an agent read the group in one call. A
 * mapping or a partner row of a company the caller may not see is left out (the report's door, `namingRule`); a
 * K2 read answers at every depth, so lowering the depth keeps every row readable (US-A46.1). The Konzern chart is
 * answered only to a caller who sees every company of the group (`chartHidden` otherwise, US-A46.62).
 */
import { ok } from '../result.js';
import type { Result } from '../result.js';
import type { GroupCtx } from './groupCtx.js';
import { groupGet, namingRule } from './structure.js';
import { groupAccountsAnswer, mappingsAnswer } from './chart.js';
import { partnersAnswer } from './partner.js';
import { ratesAnswer } from './fx.js';
import { groupSetting } from './settings.js';

/** The group keys `group_get` answers, in the order Einstellungen › Gruppe shows them. */
export const GROUP_KEYS_SHOWN = ['group.depth', 'group.chart_source', 'group.fx_rate_types', 'group.fx_shared_rates', 'group.search', 'group.ic_tolerance_minor', 'group.ic_tolerance_currency', 'group.agent_managers'] as const;

export function groupOverview(gctx: GroupCtx, input: { asOf?: unknown }): Result {
  const base = groupGet(gctx, input);
  if (!base.ok) return base;
  const mappings = mappingsAnswer(gctx.port.mappings(gctx.groupId));
  const partners = partnersAnswer(gctx.port.partners(gctx.groupId));
  const rule = namingRule(gctx, [...mappings.map((m) => m.companyWorkspaceId), ...partners.flatMap((p) => [p.companyWorkspaceId, p.partnerCompanyId])]);
  const { ok: _ok, ...rest } = base;
  // The Konzern chart is group data, but its first rows were copied from a company's chart (names and numbers,
  // `group_chart_set`), and no row records its source. So it is answered only to a caller who sees EVERY company
  // the group has ever had (the hidden count over all of them is 0); anyone else gets `chartHidden: true` and not
  // one account, so a partial viewer never learns a company's account names through the copy (US-A46.62, Read).
  const seesAll = base.hidden === 0;
  return ok({
    ...rest,
    depth: groupSetting(gctx, 'group.depth'),
    settings: Object.fromEntries(GROUP_KEYS_SHOWN.map((k) => [k, groupSetting(gctx, k)])),
    ...(seesAll ? { accounts: groupAccountsAnswer(gctx) } : { chartHidden: true }),
    mappings: mappings.filter((m) => rule.named(m.companyWorkspaceId)),
    partners: partners.filter((p) => rule.named(p.companyWorkspaceId) && rule.named(p.partnerCompanyId)),
    rates: ratesAnswer(gctx.port.rates(gctx.groupId)),
  });
}
