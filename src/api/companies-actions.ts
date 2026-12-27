/**
 * `companies_overview` (firmen-u-1, spec A23 US-A23.15): one line per company the caller may open, with the money that says where
 * to go first: bank, open invoices, open bills, the result of the year and what waits.
 *
 * NO FIGURE OF ITS OWN. Each line is what `dashboard_tile` and `attention_summary` answer in that company, asked through the
 * registry with that company's id, so every gate of a call made there applies here: the seat and its rights, a blocked
 * action, a token bound to one company, the cost and payer masks. A figure the caller may not read is named in `notShown` of
 * that line and in no total. A company the caller may not open is not there, and nothing says that it exists: the list comes
 * from `list_workspaces`, the same roster as the switcher.
 *
 * NOT A GROUP STATEMENT. The totals add what the lines show, per currency, nothing converted and nothing between the
 * companies taken out. That is `group_report` and the consolidation.
 *
 * THE TRAIL. Read together with other companies, a company says so in its own log (`companies_read`), as often as its own
 * setting `access.overview_trail` wants. One company alone is what its own first page shows, and leaves no line; one page of
 * several companies does. All lines are written together, after the figures were read: either every company says so or
 * nobody got an answer. A trail that cannot be kept now (another process writes, an upgrade holds the book) refuses the read.
 *
 * WHAT A TOTAL HOLDS. Real companies only: a test or a demo company has its line, with its `kind`, and is in no total. A bank
 * figure that lacks money is never called complete: accounts in another currency stand in `leftOut`, and a total with such a
 * figure in it says `complete: false`.
 */

import type { ActionDef, ActionInput, ApiDeps, JsonSchema } from './registry.js';
import type { ActionKind } from './actionKind.js';
import type { WorkspaceContext } from '../core/context.js';
import { makeContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { err, ok } from '../core/result.js';
import { appendAuditLog } from '../core/ledger/auditLog.js';
import { fiscalYearOf } from '../core/ledger/periods.js';
import { getSetting } from '../core/settings/index.js';
import type { WorkspaceSummary } from '../core/setup/workspace.js';
import type { BankAccountFigure } from '../core/dashboards/kpis.js';
import { bookDayOf, bookToday } from '../core/time/day.js';

export interface CompaniesActionHelpers {
  depsAction(name: string, kind: ActionKind, summary: string, inputSchema: JsonSchema, call: (deps: ApiDeps, input: ActionInput) => Result): ActionDef;
  depsSchema(props: Record<string, unknown>, required: string[]): JsonSchema;
  getAction(name: string): ActionDef | undefined;
  STR: { readonly type: 'string' };
}

export const COMPANY_FIGURES = ['bank', 'receivables', 'payables', 'result', 'waiting'] as const;
type Figure = (typeof COMPANY_FIGURES)[number];
export const OVERVIEW_TRAIL_SETTING = 'access.overview_trail';
const MAX_COMPANIES = 100;
const DEFAULT_COMPANIES = 25;

const TILE_OF: Readonly<Record<Exclude<Figure, 'waiting'>, string>> = { bank: 'bank_balance', receivables: 'ar_aging', payables: 'ap_aging', result: 'result' };

interface Money {
  minor: number;
  overdueMinor?: number;
  asOf?: string;
  /** Bank only: false when an account has no statement balance yet or is in another currency, so the sum is not all the money. */
  complete?: boolean;
  /** Bank only: the money in other currencies, which is in no sum; one line per currency. */
  leftOut?: { currency: string; minor: number; accounts: number }[];
}

const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);

/** The company's year so far, in its own calendar. */
function yearSoFar(ctx: WorkspaceContext, start: string): { from: string; to: string } {
  const to = bookToday(ctx);
  return { from: `${fiscalYearOf(to, start)}-${start}`, to };
}

/** Whether this company still wants a line for this reading, by its own setting. */
function owesTrail(ctx: WorkspaceContext): boolean {
  const often = getSetting<string>(ctx, OVERVIEW_TRAIL_SETTING);
  if (often === 'off') return false;
  if (often === 'each') return true;
  const last = ctx.store.db
    .prepare("SELECT at FROM audit_log WHERE workspace_id = ? AND entity_kind = 'workspace' AND entity_id = ? AND action = 'companies_read' AND actor = ? ORDER BY rowid DESC LIMIT 1")
    .get(ctx.workspaceId, ctx.workspaceId, ctx.actor) as { at: string } | undefined;
  return last === undefined || bookDayOf(ctx, last.at) !== bookToday(ctx);
}

function writeTrail(ctx: WorkspaceContext): void {
  const at = ctx.clock.now();
  appendAuditLog({ store: ctx.store, workspaceId: ctx.workspaceId, ids: ctx.ids }, { entityKind: 'workspace', entityId: ctx.workspaceId, action: 'companies_read', actor: ctx.actor, at });
}

/** The accounts the bank figure leaves out, by currency: nothing is converted, and nothing is dropped without a word. */
function otherCurrencies(accounts: readonly BankAccountFigure[], base: string): { currency: string; minor: number; accounts: number }[] {
  const by = new Map<string, { currency: string; minor: number; accounts: number }>();
  for (const a of accounts) {
    if (a.currency === base) continue;
    const sum = by.get(a.currency) ?? { currency: a.currency, minor: 0, accounts: 0 };
    by.set(a.currency, { ...sum, minor: sum.minor + (a.bankMinor ?? a.bookedMinor), accounts: sum.accounts + 1 });
  }
  return [...by.values()].sort((a, b) => (a.currency < b.currency ? -1 : 1));
}

function overview(h: CompaniesActionHelpers, deps: ApiDeps, input: ActionInput): Result {
  const figures = (input.figures ?? [...COMPANY_FIGURES]) as Figure[];
  if (!Array.isArray(figures) || figures.length === 0 || figures.some((f) => !COMPANY_FIGURES.includes(f))) return err('invalid_input', { field: 'figures', allowed: [...COMPANY_FIGURES] });
  const limit = (input.limit ?? DEFAULT_COMPANIES) as number;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_COMPANIES) return err('invalid_input', { field: 'limit', max: MAX_COMPANIES });
  const asked = input.companies as unknown;
  if (asked !== undefined && (!Array.isArray(asked) || asked.some((id) => typeof id !== 'string'))) return err('invalid_input', { field: 'companies' });

  const call = (verb: string, args: ActionInput): Result => (h.getAction(verb) as ActionDef).run(deps, args);
  const roster = call('list_workspaces', {});
  if (!roster.ok) return roster;
  // An id the caller may not open and one that does not exist are the same here: neither is in the answer.
  const mine = (roster.workspaces as WorkspaceSummary[])
    .filter((w) => asked === undefined || (asked as string[]).includes(w.workspaceId))
    .sort((a, b) => a.name.localeCompare(b.name, 'de-CH') || (a.workspaceId < b.workspaceId ? -1 : 1));
  const from = typeof input.after === 'string' ? mine.findIndex((w) => w.workspaceId === input.after) + 1 : 0;
  if (typeof input.after === 'string' && from === 0) return err('invalid_input', { field: 'after' });
  const page = mine.slice(from, from + limit);

  const totals = new Map<string, Record<string, { minor: number; overdueMinor?: number; companies: number; complete?: boolean }>>();
  const kindOf = deps.store.db.prepare('SELECT kind FROM workspace WHERE id = ?');
  const read: WorkspaceContext[] = [];
  const companies = page.map((w) => {
    const ctx = makeContext(deps.store, { workspaceId: w.workspaceId, actor: deps.actor, clock: deps.clock, ids: deps.ids, ...(deps.identitySource === undefined ? {} : { identitySource: deps.identitySource }) });
    const range = yearSoFar(ctx, w.fiscalYearStart);
    const { kind } = kindOf.get(w.workspaceId) as { kind: string };
    const shown: Partial<Record<Figure, unknown>> = {};
    const notShown: Figure[] = [];
    const failed: { figure: Figure; error: string }[] = [];
    for (const figure of COMPANY_FIGURES.filter((f) => figures.includes(f))) {
      if (figure === 'waiting') {
        const s = call('attention_summary', { workspaceId: w.workspaceId, topLimit: 1 });
        if (!s.ok) failed.push({ figure, error: s.error });
        else if (s.total === null) notShown.push(figure);
        else shown.waiting = { count: s.total, topUrgency: (s.top as { urgency?: string }[])[0]?.urgency ?? null, complete: s.incomplete !== true };
        continue;
      }
      const t = call('dashboard_tile', { workspaceId: w.workspaceId, tile: TILE_OF[figure], from: range.from, to: range.to });
      if (!t.ok) {
        if (t.error === 'permission_denied' || t.error === 'forbidden') notShown.push(figure);
        else failed.push({ figure, error: t.error });
        continue;
      }
      const tile = t.tile as { ok: boolean; error?: string; valueRappen?: unknown; asOf?: string; complete?: boolean; accounts?: BankAccountFigure[]; detail?: { overdueMinor?: unknown } };
      const minor = num(tile.valueRappen);
      if (!tile.ok || minor === undefined) {
        failed.push({ figure, error: tile.error ?? 'no_figure' });
        continue;
      }
      const overdue = num(tile.detail?.overdueMinor);
      const leftOut = figure === 'bank' ? otherCurrencies(tile.accounts ?? [], w.baseCurrency) : [];
      const complete = tile.complete === undefined ? undefined : tile.complete && leftOut.length === 0;
      const money: Money = {
        minor,
        ...(overdue === undefined ? {} : { overdueMinor: overdue }),
        ...(figure === 'result' ? {} : { asOf: tile.asOf ?? range.to }),
        ...(complete === undefined ? {} : { complete }),
        ...(leftOut.length === 0 ? {} : { leftOut }),
      };
      shown[figure] = money;
      if (kind !== 'live') continue;
      const sums = totals.get(w.baseCurrency) ?? {};
      const sum: { minor: number; overdueMinor?: number; companies: number; complete?: boolean } = sums[figure] ?? { minor: 0, companies: 0 };
      sums[figure] = { minor: sum.minor + minor, companies: sum.companies + 1, ...(overdue === undefined ? {} : { overdueMinor: (sum.overdueMinor ?? 0) + overdue }), ...(complete === undefined ? {} : { complete: complete && sum.complete !== false }) };
      totals.set(w.baseCurrency, sums);
    }
    if (mine.length > 1 && Object.keys(shown).length > 0) read.push(ctx);
    return { workspaceId: w.workspaceId, name: w.name, kind, currency: w.baseCurrency, year: range, figures: shown, notShown, failed };
  });
  const owed = read.filter(owesTrail);
  if (owed.length > 0) deps.store.tx(() => owed.filter(owesTrail).forEach(writeTrail));
  const next = from + limit < mine.length ? (page.at(-1)?.workspaceId ?? null) : null;
  return ok({
    companies,
    count: mine.length,
    next,
    totals: [...totals].sort(([a], [b]) => (a < b ? -1 : 1)).map(([currency, sums]) => ({ currency, companies: companies.filter((c) => c.currency === currency && c.kind === 'live').length, figures: sums })),
  });
}

export function companiesActions(h: CompaniesActionHelpers): readonly ActionDef[] {
  return [
    h.depsAction(
      'companies_overview',
      'read',
      'All companies you may open on one page, a line each: bank (statement balance), receivables and payables (open, and overdueMinor of it), result of the running business year (year names its days) and waiting (what stands in Pendenzen), in the currency of that company. Every line is asked in that company with your own rights there: a figure you may not read is named in notShown, one that could not be worked out in failed, and neither is in a total, so never read a missing figure as zero. totals add the lines of this answer per currency; companies beside each sum says how many it holds. Nothing is converted and nothing between the companies is taken out: for a group statement use group_report. companies narrows it to some ids, figures to some figures; ordered by name, limit 1 to 100 (default 25), next is the id to pass as after for the rest. complete: false on a bank figure or its total means that money is missing in it: no bank account set up, an account without a statement balance, or accounts in another currency, named in leftOut. Archived companies are left out; a test or demo company has its line (kind) and is in no total. Read together with others, a company notes it in its own log, once a day per person by default (setting access.overview_trail). Changes no figure.',
      h.depsSchema(
        {
          companies: { type: 'array', items: h.STR },
          figures: { type: 'array', items: { type: 'string', enum: [...COMPANY_FIGURES] } },
          limit: { type: 'integer', minimum: 1, maximum: MAX_COMPANIES },
          after: h.STR,
        },
        [],
      ),
      (deps, input) => overview(h, deps, input),
    ),
  ];
}
