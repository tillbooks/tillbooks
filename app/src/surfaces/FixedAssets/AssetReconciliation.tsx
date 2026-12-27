/**
 * H07, Fixed Assets -> Reconciliation (`/asset-reconciliation`): the OP11 proof that the fixed-asset
 * sub-ledger equals the General-Ledger control accounts, to the Rappen (US-H07.2 / US-H07.3).
 *
 * A period / as-of selector drives an `asset_reconciliation_report`; the result is summary cards
 * (balanced vs drift account counts) and a dense table of control accounts (number, name, role,
 * sub-ledger total, GL balance, delta, status). Any account expands to its contributing assets
 * (drill-down). A "Run check" button calls the hard `asset_reconciliation_check` for the selected
 * period, surfacing the same balanced / drift answer period-close will see.
 *
 * D241 (area 11, row an-rec-drift-fix, Studio half): a drifting account names the entries that caused it (posted
 * straight on the control account with no asset movement, `driftEntries`), each one link to its journal entry, so
 * the difference is explained or corrected through an ordinary reversal there.
 *
 * Drift is a destructive status (glyph + label + the danger token, never colour alone: WCAG 2.2 AA),
 * and no new colour token is minted (design-canon: reuses --t-accent / --t-danger). This is a pure
 * read surface: it posts nothing. `whoami` gates the view as a convenience and fails open; the engine
 * is the real gate (the standing Studio rule).
 */
import { MonthField } from '../../components/MonthField';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, UNREADABLE_ANSWER, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { formatMoney, useT } from '../../i18n';
import { EmptyState, ErrorBanner, NoWorkspaceState, isRightRefusal } from '../../components/states';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { Status } from '../../components/Status';
import { useCalendarFormat } from '../../lib/format';
import { fillColumns } from '../../lib/fillColumns';
import './FixedAssets.css';
import { ASSET_SETTINGS_HREF } from './assetSettings';
import { AssetsRefused, useBackToAnlagen } from './AnlagenPage';
import { bookThisMonth } from '../../lib/bookDay';
import { entryHref } from '../../lib/addresses';

const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
// K-71: format through the shared `formatMoney` so de-CH thousands grouping is applied once, in one
// place. Sub-ledger and GL balances here are the workspace base currency and carry no per-row
// currency, so the base (CHF) is passed explicitly rather than assumed inside the formatter.
const money = (rappen: number): string => formatMoney(rappen, 'CHF');

interface ReconAsset {
  assetId: string;
  assetNumber: string;
  name: string;
  amountRappen: number;
}

interface ReconAccount {
  accountId: string;
  accountNumber: string;
  accountName: string;
  role: 'cost' | 'accumulated_depreciation';
  subLedgerRappen: number;
  glBalanceRappen: number;
  deltaRappen: number;
  status: 'balanced' | 'drift';
  assets: ReconAsset[];
  /** D241: the entries on this control account that no asset movement explains. */
  driftEntries: DriftEntry[];
}

export interface DriftEntry {
  entryId: string;
  date: string;
  accountId: string;
  amountRappen: number;
  /** The entry's own text, as the engine reads it (null when it has none). */
  description: string | null;
}

export function parseDriftEntries(rows: unknown): DriftEntry[] {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object' && typeof r.entryId === 'string' && r.entryId !== '')
    .map((r) => ({
      entryId: String(r.entryId),
      date: String(r.date ?? ''),
      accountId: String(r.accountId ?? ''),
      amountRappen: num(r.amountRappen),
      description: typeof r.description === 'string' && r.description !== '' ? r.description : null,
    }));
}

interface Report {
  cutOff: string;
  period: string | null;
  accounts: ReconAccount[];
  summary: { accountCount: number; balancedCount: number; driftCount: number; status: 'balanced' | 'drift' };
}

function parseAssets(rows: unknown): ReconAsset[] {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({
      assetId: String(r.assetId ?? ''),
      assetNumber: String(r.assetNumber ?? ''),
      name: String(r.name ?? ''),
      amountRappen: num(r.amountRappen),
    }));
}

function parseReport(body: unknown): Report | null {
  const o = body as Record<string, unknown>;
  if (o === null || typeof o !== 'object') return null;
  const rawAccounts = Array.isArray(o.accounts) ? o.accounts : [];
  const accounts: ReconAccount[] = rawAccounts
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({
      accountId: String(r.accountId ?? ''),
      accountNumber: String(r.accountNumber ?? ''),
      accountName: String(r.accountName ?? ''),
      role: r.role === 'accumulated_depreciation' ? 'accumulated_depreciation' : 'cost',
      subLedgerRappen: num(r.subLedgerRappen),
      glBalanceRappen: num(r.glBalanceRappen),
      deltaRappen: num(r.deltaRappen),
      status: r.status === 'drift' ? 'drift' : 'balanced',
      assets: parseAssets(r.assets),
      driftEntries: parseDriftEntries(r.driftEntries),
    }));
  const summary = (o.summary ?? {}) as Record<string, unknown>;
  return {
    cutOff: String(o.cutOff ?? ''),
    period: typeof o.period === 'string' ? o.period : null,
    accounts,
    summary: {
      accountCount: num(summary.accountCount),
      balancedCount: num(summary.balancedCount),
      driftCount: num(summary.driftCount),
      status: summary.status === 'drift' ? 'drift' : 'balanced',
    },
  };
}

/** Today's period `YYYY-MM`, the selector's default (the recon most often asked is "as at this month"). */
const thisPeriod = (): string => bookThisMonth();

type CheckState =
  | { kind: 'idle' }
  | { kind: 'running' }
  | { kind: 'balanced'; period: string }
  | { kind: 'drift'; period: string; accounts: number };

export function AssetReconciliation() {
  const t = useT();
  const back = useBackToAnlagen();
  const navigate = useNavigate();
  const cal = useCalendarFormat();
  const client = useClient();
  const workspaceId = useWorkspaceId();

  const [period, setPeriod] = useState(thisPeriod());
  const [report, setReport] = useState<Report | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<Err | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [check, setCheck] = useState<CheckState>({ kind: 'idle' });
  // Round 3 (new 4): the Beleg of a drift entry is its journal number, read from the engine (`get_entry`).
  const [entryNumbers, setEntryNumbers] = useState<ReadonlyMap<string, string>>(new Map());

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(null);
    setCheck({ kind: 'idle' });
    const res = await client.call('asset_reconciliation_report', { workspaceId, period });
    if (isErr(res.body)) {
      setFailed(res.body);
      setLoading(false);
      return;
    }
    const parsed = parseReport(res.body);
    if (parsed === null) {
      setFailed(UNREADABLE_ANSWER);
      setLoading(false);
      return;
    }
    setReport(parsed);
    setLoading(false);
  }, [client, workspaceId, period]);

  useEffect(() => {
    void load();
  }, [load]);

  const runCheck = useCallback(async () => {
    if (workspaceId === null) return;
    setCheck({ kind: 'running' });
    const res = await client.call('asset_reconciliation_check', { workspaceId, period });
    if (isErr(res.body)) {
      // The hard check returns the structured reconciliation_drift error on any non-zero delta.
      const raw = (res.body as unknown as { accounts?: unknown }).accounts;
      const accounts = Array.isArray(raw) ? raw.length : 0;
      setCheck({ kind: 'drift', period, accounts });
      return;
    }
    setCheck({ kind: 'balanced', period });
  }, [client, workspaceId, period]);

  const accounts = report?.accounts ?? [];

  useEffect(() => {
    if (workspaceId === null || expanded === null) return undefined;
    const open = accounts.find((a) => `${a.accountId}:${a.role}` === expanded);
    const ids = (open?.driftEntries ?? []).map((e) => e.entryId).filter((id) => !entryNumbers.has(id));
    if (ids.length === 0) return undefined;
    let live = true;
    void Promise.all(
      ids.map(async (id) => {
        const res = await client.call('get_entry', { workspaceId, entryId: id });
        const entry = isErr(res.body) ? undefined : (res.body as { entry?: { number?: unknown } } | null)?.entry;
        return [id, typeof entry?.number === 'string' ? entry.number : ''] as const;
      }),
    ).then((pairs) => {
      if (!live) return;
      setEntryNumbers((cur) => {
        const next = new Map(cur);
        for (const [id, label] of pairs) next.set(id, label);
        return next;
      });
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, workspaceId, expanded, report]);

  const roleLabel = useMemo(
    () => (role: ReconAccount['role']) =>
      role === 'cost' ? t('assets.reconciliation.role.cost') : t('assets.reconciliation.role.accum'),
    [t],
  );

  const keyOf = (a: ReconAccount): string => `${a.accountId}:${a.role}`;

  // Every figure is the engine's: sub-ledger, GL balance and delta render VERBATIM from
  // asset_reconciliation_report. Drift is flagged by the shared Status word (glyph plus word, K-22) and
  // the delta figure in danger ink, never by a filled red row (DESIGN.md: only the figure is tinted).
  // UI pass 25.11.2026 (pick A): a row opens below itself: first the entries that hit the GL without an asset
  // movement (the cause of a difference), then the contributing assets.
  const columns: DataTableColumn<ReconAccount>[] = [
    {
      key: 'account',
      header: t('assets.reconciliation.col.account'),
      fill: true,
      render: (a) => (
        <span title={`${a.accountNumber} ${a.accountName}`}>
          {`${a.accountNumber} ${a.accountName}`}
        </span>
      ),
    },
    { key: 'role', header: t('assets.reconciliation.col.role'), render: (a) => roleLabel(a.role) },
    { key: 'subLedger', header: t('assets.reconciliation.col.subLedger'), numeric: true, render: (a) => money(a.subLedgerRappen) },
    { key: 'gl', header: t('assets.reconciliation.col.gl'), numeric: true, render: (a) => money(a.glBalanceRappen) },
    {
      key: 'delta',
      header: t('assets.reconciliation.col.delta'),
      numeric: true,
      render: (a) => <span className={a.deltaRappen !== 0 ? 'fa-loss' : undefined}>{money(a.deltaRappen)}</span>,
    },
    {
      key: 'status',
      header: t('assets.reconciliation.col.status'),
      render: (a) => (
        <Status kind={a.status === 'drift' ? 'danger' : 'success'} label={t(`assets.reconciliation.status.${a.status}`)} />
      ),
    },
  ];

  // Round 3 (new 4): a drift entry reads Datum, Beleg (its journal number, a quiet button to the entry), Text and its
  // effect on the row's Differenz (the engine's GL amount with the Differenz's sign, so the line and the row agree),
  // each column as wide as its content. The engine offers no act that clears a drift entry from here: the entry is
  // corrected by an ordinary reversal on the journal entry, which the Beleg opens.
  const drill = (a: ReconAccount) => (
    <div className="fa-part-stack">
      {a.driftEntries.length > 0 && (
        <section aria-label={t('assets.reconciliation.driftEntries')}>
          <h3 className="fa-drawer-subtitle">{t('assets.reconciliation.driftEntries')}</h3>
          <div className="fa-recon-lines" style={{ gridTemplateColumns: fillColumns(4, 2, 'var(--fa-recon-fill-min)') }}>
            {a.driftEntries.map((e) => (
              <div className="fa-recon-drill-row" key={e.entryId}>
                <span>{cal.date(e.date)}</span>
                <Link
                  className="fa-ref fa-code"
                  to={entryHref(e.entryId)}
                  title={t('assets.reconciliation.driftEntry', { date: cal.date(e.date) })}
                >
                  {entryNumbers.get(e.entryId) || t('assets.ledger.openEntry')}
                </Link>
                <span className="fa-recon-fill" title={e.description ?? ''}>
                  {e.description ?? ''}
                </span>
                <span className="fa-num t-money fa-loss">{money(-e.amountRappen)}</span>
              </div>
            ))}
          </div>
        </section>
      )}
      {a.assets.length === 0 ? (
        <p className="fa-mute">{t('assets.reconciliation.noAssets')}</p>
      ) : (
        <div className="fa-recon-lines" style={{ gridTemplateColumns: fillColumns(3, 1, 'var(--fa-recon-fill-min)') }}>
          {a.assets.map((as) => (
            <div className="fa-recon-drill-row" key={as.assetId}>
              <span className="fa-code">{as.assetNumber}</span>
              <span className="fa-recon-fill" title={as.name}>
                {as.name}
              </span>
              <span className="fa-num t-money">{money(as.amountRappen)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  if (workspaceId === null) return <NoWorkspaceState body={t('assets.reconciliation.noWorkspace')} />;

  if (failed !== null && isRightRefusal(failed)) return <AssetsRefused title={t('assets.reconciliation.title')} back={back} error={failed} />;

  return (
    <div className="fa">
      <SurfaceHeader
        title={t('assets.reconciliation.title')}
        back={back}
        settingsHref={ASSET_SETTINGS_HREF}
        settingsContext={t('assets.settings.context')}
        help={<SurfaceHelp surface="FixedAssets" />}
        actions={
          <button
            type="button"
            className="btn btn--secondary"
            onClick={() => void runCheck()}
            disabled={loading || check.kind === 'running'}
          >
            {t('assets.reconciliation.runCheck')}
          </button>
        }
        toolbar={
          <>
            <label htmlFor="fa-recon-period">{t('assets.reconciliation.period')}</label>
            <MonthField id="fa-recon-period" value={period} onChange={(v) => setPeriod(v)} ariaLabel={t('assets.reconciliation.period')} />
          </>
        }
      />

      {check.kind === 'balanced' && (
        <div className="fa-recon-check fa-recon-ok" role="status">
          {t('assets.reconciliation.checkBalanced', { period: cal.month(check.period) })}
        </div>
      )}
      {check.kind === 'drift' && (
        <div className="fa-recon-check fa-recon-drift" role="alert">
          {t('assets.reconciliation.checkDrift', { period: cal.month(check.period), count: String(check.accounts) })}
        </div>
      )}

      {failed !== null && <ErrorBanner context="read" error={failed} message={t('assets.reconciliation.error.transport')} onRetry={() => void load()} />}

      {report !== null && (
        <div className="fa-recon-cards">
          <div className="fa-recon-card">
            <span className="fa-recon-card-num">{report.summary.balancedCount}</span>
            <span className="fa-recon-card-label">{t('assets.reconciliation.balancedCount')}</span>
          </div>
          <div className={`fa-recon-card ${report.summary.driftCount > 0 ? 'fa-recon-card-drift' : ''}`}>
            <span className="fa-recon-card-num">{report.summary.driftCount}</span>
            <span className="fa-recon-card-label">{t('assets.reconciliation.driftCount')}</span>
          </div>
          <div className="fa-recon-card">
            <span className="fa-recon-card-cutoff">{cal.date(report.cutOff)}</span>
            <span className="fa-recon-card-label">{t('assets.reconciliation.cutOff')}</span>
          </div>
        </div>
      )}

      {failed === null && (report !== null || loading) && (
        <DataTable
          columns={columns}
          rows={accounts}
          rowKey={keyOf}
          caption={t('assets.reconciliation.title')}
          loading={loading}
          expand={{
            render: (a) => drill(a),
            label: (a) => `${a.accountNumber} ${a.accountName}`,
            openKey: expanded,
            onOpenChange: setExpanded,
          }}
          emptyState={<EmptyState title={t('assets.reconciliation.empty.title')} hint={t('assets.reconciliation.empty.hint')} action={{ label: t('assets.register.new'), onClick: () => navigate('/assets') }} />}
        />
      )}

    </div>
  );
}

export default AssetReconciliation;
