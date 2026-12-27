/**
 * The Projekterfolg panel (B03 §6): the P&L card, the budget-vs-actual comparison and the drill
 * table, mounted on the B00 project detail (no route of its own; this directory is a component
 * library the Projects surface shares, the `Vat/` shape).
 *
 * A PURE READ over `costing_project_pl` / `costing_budget_vs_actual` / `costing_drilldown`:
 * everything renders from the engine's recomputed figures, nothing is derived in the browser
 * beyond formatting (P11 `formatMoney`, tabular numerals).
 *
 * THE PADLOCK (A24): the layer gates on `costing.read`, SEPARATE from the project master data
 * around it (the revDSG pay-data gate, spec §3), so a denial renders the shared PermissionDenied
 * padlock panel INSIDE the panel while the rest of the project page stays intact (US-B03.6). The
 * parent additionally pre-hides
 * the panel via `useCan(CAP.costingRead)` (never shown-then-rejected); the engine decides.
 *
 * HONESTY STATES, never colour alone: "Budget überschritten" on overrun is the warn Status word,
 * "Kein Kostensatz hinterlegt" when the cost basis degrades (an entry captured without a
 * cost-rate snapshot) and the unattributable-components hint (exactly when the engine names one;
 * none today, the A17/D02 project references are landed) are dim notes, and margin % reads "–"
 * (never 0) when there is no revenue.
 *
 * Round 2 (D137): the basis and the drill component are Segmented controls, the bespoke toggle
 * buttons are gone (K-11); the overrun is a Status word and the notes carry no dingbat (K-22); the
 * drill is the shared list (D311: it reads every page, sorts and filters) with its own skeleton (K-34); a failed read says so (K-35); dates
 * read TT.MM.JJJJ (K-38); every figure outside the table is `.t-money` (tabular, never wrapped).
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import type { Err } from '../../lib/client';
import { useT, formatMoney, type I18n } from '../../i18n';
import { formatCalendar } from '../../lib/format';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Segmented } from '../../components/Segmented';
import { Select } from '../../components/Select';
import { formatMinutes } from '../Time/model';
import { Status } from '../../components/Status';
import { DataTable } from '../../components/DataTable';
import { SignedAmount } from '../../components/SignedAmount';
import { useAllRows, useTableList, type TableColumn } from '../../components/TableList';
import { ErrorBanner, PermissionDenied, Skeleton } from '../../components/states';
import { PageExplain } from '../../components/PageExplain';

/** The card payload, exactly as `costing_project_pl` answers (spec §0 camelCase Minor names). */
export interface ProjectPl {
  currency: string;
  basis: 'bill' | 'cost';
  basisDegraded: boolean;
  revenueMinor: number;
  costMinor: number;
  costBreakdown: {
    timeMinor: number;
    expensesMinor: number;
    purchasesMinor: number;
    accruedPurchasesMinor: number;
    /** Optional so an older payload without the two newer components still renders. */
    expenseClaimsMinor?: number;
    journalMinor?: number;
    goodsMinor?: number;
  };
  /** US-J02.9: goods taken for the project whose cost the store does not know. Absent while goods are not kept on projects. */
  goodsWithoutCost?: { itemName: string; qty: number }[];
  committedMinor: number;
  marginMinor: number;
  marginBp: number | null;
  timeMinutes: number;
  unattributableComponents: string[];
}

export interface BudgetVsActual {
  budgeted: boolean;
  currency: string;
  budgetMinor?: number;
  budgetHours?: number;
  costToDateMinor: number;
  hoursToDate: number;
  remainingMinor?: number;
  consumedBp?: number | null;
  overBudget?: boolean;
}

interface DrillRow {
  id: string;
  sourceKind: string;
  amountMinor: number;
  startedAt?: string;
  minutes?: number;
  status?: string;
  number?: string | null;
  issueDate?: string | null;
  billDate?: string | null;
  description?: string | null;
  notes?: string | null;
  qty?: number;
  movedOn?: string;
  /** Units whose cost the store does not know: nothing is counted for them. */
  qtyWithoutCost?: number;
  itemName?: string;
  cursor?: string;
}

/** What a row of the drill comes from, in words. */
function sourceLabel(t: I18n['t'], kind: string): string {
  return kind === 'time_entry'
    ? t('costing.drill.timeEntry')
    : kind === 'invoice_line'
      ? t('costing.drill.invoiceLine')
      : kind === 'vendor_bill'
        ? t('costing.drill.vendorBill')
        : kind === 'po_line'
          ? t('costing.drill.poLine')
          : kind === 'stock_movement'
            ? t('costing.drill.stockMovement')
            : kind === 'goods_from_purchase'
              ? t('costing.drill.goodsFromPurchase')
              : t('costing.drill.creditNoteLine');
}

const dayOf = (row: DrillRow): string => row.startedAt ?? row.issueDate ?? row.billDate ?? row.movedOn ?? '';
const detailOf = (row: DrillRow): string =>
  row.sourceKind === 'time_entry' ? formatMinutes(row.minutes ?? 0) : (row.number ?? row.description ?? row.itemName ?? '');
/** Units whose cost the store does not know: the row says «-» and counts nothing. */
const unknownCost = (row: DrillRow): boolean => row.qtyWithoutCost !== undefined && row.qtyWithoutCost === row.qty;
const drillKey = (row: DrillRow): string => row.cursor ?? row.id;

const DRILL_COMPONENTS = ['time', 'expenses', 'purchases', 'accrued_purchases', 'expense_claims', 'journal', 'goods', 'revenue'] as const;
type DrillComponent = (typeof DRILL_COMPONENTS)[number];

export interface ProjectProfitabilityProps {
  workspaceId: string;
  projectId: string;
  /**
   * Whether the budget-vs-actual card shows (default on). The opened project in the Projekte list shows the budget
   * once, in its own block (UI pass 25.11.2026, defect D2: two readers of one fact), so it passes false.
   */
  budget?: boolean;
  /** D247: the status slice of the hours, the one the project's budget reads (`projects.budget_counts_open`). */
  includeOpenTime?: boolean;
}

function marginPct(marginBp: number | null): string | null {
  if (marginBp === null) return null;
  return `${(marginBp / 100).toFixed(1)}%`;
}

/** A money figure in ink; a negative one carries its minus in the danger colour (DESIGN Money, N7). */
function SignedMoney({ minor, currency }: { minor: number; currency: string }) {
  const text = formatMoney(minor, currency);
  const at = minor < 0 ? text.indexOf('-') : -1;
  if (at < 0) return <span className="t-money">{text}</span>;
  return (
    <span className="t-money">
      {text.slice(0, at)}
      <span className="costing-minus">-</span>
      {text.slice(at + 1)}
    </span>
  );
}

export function ProjectProfitability({ workspaceId, projectId, budget: showBudget = true, includeOpenTime }: ProjectProfitabilityProps) {
  const t = useT();
  const client = useClient();

  const [loading, setLoading] = useState(true);
  const [denied, setDenied] = useState(false);
  const [error, setError] = useState<Err | null>(null);
  const [pl, setPl] = useState<ProjectPl | null>(null);
  const [budget, setBudget] = useState<BudgetVsActual | null>(null);
  const [basis, setBasis] = useState<'bill' | 'cost'>('bill');

  const [drillComponent, setDrillComponent] = useState<DrillComponent>('time');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setDenied(false);
    const [plResp, budgetResp] = await Promise.all([
      client.call('costing_project_pl', { workspaceId, projectId, basis, ...(includeOpenTime === undefined ? {} : { includeOpenTime }) }),
      client.call('costing_budget_vs_actual', { workspaceId, projectId }),
    ]);
    if (isErr(plResp.body)) {
      if (plResp.body.error === 'permission_denied' || plResp.status === 403) setDenied(true);
      else setError(plResp.body);
      setLoading(false);
      return;
    }
    setPl(plResp.body as unknown as ProjectPl);
    setBudget(isErr(budgetResp.body) ? null : (budgetResp.body as unknown as BudgetVsActual));
    setLoading(false);
  }, [client, workspaceId, projectId, basis, includeOpenTime]);

  useEffect(() => {
    void load();
  }, [load]);

  // `costing_drilldown` pages by cursor: every page is read before a sorted or filtered list shows.
  const readDrill = useCallback(
    async ({ cursor }: { offset: number; cursor: string | null }) => {
      const resp = await client.call('costing_drilldown', {
        workspaceId,
        projectId,
        component: drillComponent,
        basis,
        ...(cursor === null ? {} : { cursor }),
        ...(includeOpenTime === undefined ? {} : { includeOpenTime }),
      });
      if (isErr(resp.body)) return resp.body;
      return { rows: (resp.body.rows as DrillRow[] | undefined) ?? [], cursor: (resp.body.nextCursor as string | null | undefined) ?? null };
    },
    [client, workspaceId, projectId, drillComponent, basis, includeOpenTime],
  );
  const drill = useAllRows<DrillRow>(readDrill);

  // Every amount of the drill is in the workspace base currency, the one the card answers in (`computed.baseCurrency`);
  // a revenue row's own `currency` is its document's and is not what `amountMinor` counts.
  const currency = pl?.currency ?? '';
  const drillColumns = useMemo<TableColumn<DrillRow>[]>(
    () => [
      {
        key: 'date',
        header: t('costing.drill.date'),
        kind: 'date',
        value: (row) => dayOf(row).slice(0, 10),
        render: (row) => formatCalendar(dayOf(row)),
      },
      { key: 'source', header: t('costing.drill.source'), kind: 'category', value: (row) => sourceLabel(t, row.sourceKind) },
      {
        key: 'detail',
        header: t('costing.drill.detail'),
        // Class j: the drill's one text column takes the spare and the shrink (a long description ends in an
        // ellipsis), so the four columns fit a 390px phone instead of scrolling their frame.
        fill: '4ch',
        value: detailOf,
      },
      {
        key: 'amount',
        header: t('costing.drill.amount'),
        kind: 'amount',
        value: (row) => (unknownCost(row) ? null : { minor: row.amountMinor, currency }),
        // SignedAmount leaves the currency out where the head names it, as in every list.
        render: (row) => (unknownCost(row) ? '-' : <SignedAmount minor={row.amountMinor} currency={currency} plus={false} spaced />),
      },
    ],
    [t, currency],
  );
  const list = useTableList<DrillRow>({
    id: 'costing-drill',
    // A filter names the bookings of one project's one component.
    headId: `costing-drill.${projectId}.${drillComponent}`,
    name: t('costing.drill.title'),
    columns: drillColumns,
    rows: drill.rows,
    rowKey: drillKey,
    loads: drill.loads,
  });

  if (denied) {
    return (
      <section className="costing" aria-label={t('costing.tab.title')}>
        <h3 className="costing-title">{t('costing.tab.title')}</h3>
        <PermissionDenied body={t('costing.denied')} />
      </section>
    );
  }

  if (loading || pl === null) {
    return (
      <section className="costing" aria-label={t('costing.tab.title')}>
        <h3 className="costing-title">{t('costing.tab.title')}</h3>
        {error !== null ? (
          <ErrorBanner error={error} onRetry={() => void load()} context="read" />
        ) : (
          <Skeleton rows={3} height={28} />
        )}
      </section>
    );
  }

  const uncosted = pl.goodsWithoutCost ?? [];
  const isEmpty = pl.revenueMinor === 0 && pl.costMinor === 0 && uncosted.length === 0;
  const pct = marginPct(pl.marginBp);

  return (
    <section className="costing" aria-label={t('costing.tab.title')}>
      <div className="costing-head">
        <h3 className="costing-title">
          {t('costing.tab.title')}
          <SurfaceHelp surface="Costing" />
        </h3>
        <Segmented
          options={(['bill', 'cost'] as const).map((b) => ({ value: b, label: t(`costing.basis.${b}`) }))}
          value={basis}
          onChange={setBasis}
          label={t('costing.basis.label')}
        />
      </div>

      {error !== null && <ErrorBanner error={error} onRetry={() => void load()} context="read" />}
      {isEmpty && <p className="costing-empty">{t('costing.empty')}</p>}

      <dl className="costing-figures">
        <div>
          <dt>{t('costing.card.revenue')}</dt>
          <dd className="t-money">{formatMoney(pl.revenueMinor, pl.currency)}</dd>
        </div>
        <div>
          <dt>{t('costing.card.cost')}</dt>
          <dd className="t-money">{formatMoney(pl.costMinor, pl.currency)}</dd>
        </div>
        <div>
          <dt>{t('costing.card.margin')}</dt>
          <dd>
            <SignedMoney minor={pl.marginMinor} currency={pl.currency} />
          </dd>
        </div>
        <div>
          <dt>{t('costing.card.marginPct')}</dt>
          <dd className="t-num">{pct ?? t('costing.noMarginPct')}</dd>
        </div>
      </dl>

      <dl className="costing-breakdown">
        <div>
          <dt>{t('costing.component.time')}</dt>
          <dd className="t-money">{formatMoney(pl.costBreakdown.timeMinor, pl.currency)}</dd>
        </div>
        <div>
          <dt>{t('costing.component.expenses')}</dt>
          <dd className="t-money">{formatMoney(pl.costBreakdown.expensesMinor, pl.currency)}</dd>
        </div>
        <div>
          <dt>{t('costing.component.purchases')}</dt>
          <dd className="t-money">{formatMoney(pl.costBreakdown.purchasesMinor, pl.currency)}</dd>
        </div>
        <div>
          <dt>{t('costing.component.accrued_purchases')}</dt>
          <dd className="t-money">{formatMoney(pl.costBreakdown.accruedPurchasesMinor, pl.currency)}</dd>
        </div>
        {(pl.costBreakdown.expenseClaimsMinor ?? 0) !== 0 && (
          <div>
            <dt>{t('costing.component.expense_claims')}</dt>
            <dd className="t-money">{formatMoney(pl.costBreakdown.expenseClaimsMinor ?? 0, pl.currency)}</dd>
          </div>
        )}
        {(pl.costBreakdown.journalMinor ?? 0) !== 0 && (
          <div>
            <dt>{t('costing.component.journal')}</dt>
            <dd className="t-money">{formatMoney(pl.costBreakdown.journalMinor ?? 0, pl.currency)}</dd>
          </div>
        )}
        {((pl.costBreakdown.goodsMinor ?? 0) !== 0 || uncosted.length > 0) && (
          <div>
            <dt>{t('costing.component.goods')}</dt>
            <dd className="t-money costing-hinted">
              {formatMoney(pl.costBreakdown.goodsMinor ?? 0, pl.currency)}
              {uncosted.length > 0 && <PageExplain of="goodsWithoutCost" values={{ goods: uncosted.map((g) => `${g.qty} ${g.itemName}`).join(', ') }} />}
            </dd>
          </div>
        )}
        {pl.committedMinor > 0 && (
          <div>
            <dt>{t('costing.component.committed')}</dt>
            <dd className="t-money">{formatMoney(pl.committedMinor, pl.currency)}</dd>
          </div>
        )}
      </dl>
      {pl.unattributableComponents.length > 0 && <p className="costing-hint"><PageExplain of="costUnattributed" /></p>}
      {basis === 'cost' && pl.basisDegraded && (
        <p className="costing-hint" role="status">
          <PageExplain of="costRateMissing" />
        </p>
      )}

      {showBudget && budget !== null && budget.budgeted && (
        <div className="costing-budget">
          <h4 className="costing-subtitle">{t('costing.budget.title')}</h4>
          <dl className="costing-figures">
            <div>
              <dt>{t('costing.budget.budget')}</dt>
              <dd className="t-money">{formatMoney(budget.budgetMinor ?? 0, budget.currency)}</dd>
            </div>
            <div>
              <dt>{t('costing.budget.costToDate')}</dt>
              <dd className="t-money">{formatMoney(budget.costToDateMinor, budget.currency)}</dd>
            </div>
            <div>
              <dt>{t('costing.budget.remaining')}</dt>
              <dd className="t-money">{formatMoney(budget.remainingMinor ?? 0, budget.currency)}</dd>
            </div>
            {budget.consumedBp !== null && budget.consumedBp !== undefined && (
              <div>
                <dt>{t('costing.budget.consumed')}</dt>
                <dd className="t-num">{(budget.consumedBp / 100).toFixed(1)}%</dd>
              </div>
            )}
          </dl>
          {budget.overBudget === true && (
            <p className="costing-over" role="status">
              <Status kind="warn" label={t('costing.budget.overBudget')} />
            </p>
          )}
        </div>
      )}

      <div className="costing-drill">
        <div className="costing-drill-head">
          <h4 className="costing-subtitle">{t('costing.drill.title')}</h4>
          {/* Five sources never fit as segments in the Projekterfolg track (N2): the shared Select, opening below. */}
          <Select
            value={drillComponent}
            onChange={(v) => setDrillComponent(v as DrillComponent)}
            options={DRILL_COMPONENTS.filter((c) => c !== 'goods' || pl.costBreakdown.goodsMinor !== undefined).filter((c) => c !== 'expense_claims' || (pl.costBreakdown.expenseClaimsMinor ?? 0) !== 0 || drillComponent === c).filter((c) => c !== 'journal' || (pl.costBreakdown.journalMinor ?? 0) !== 0 || drillComponent === c).map((c) => ({ value: c, label: t(`costing.component.${c}`) }))}
            ariaLabel={t('costing.drill.component')}
          />
        </div>
        <DataTable
          list={list}
          caption={t('costing.drill.aria')}
          loading={drill.loading}
          skeletonRows={2}
          emptyState={<p className="costing-drill-empty">{t('costing.drill.empty')}</p>}
        />
      </div>
    </section>
  );
}
