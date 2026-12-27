/**
 * Accounts, the chart-of-accounts surface (spec A01 §6).
 *
 * A grouped, searchable table bucketed by leading-digit group (Aktiven, Passiven, Eigenkapital,
 * Ertrag, Aufwand) with the year's Soll, Haben and Saldo per account and its entries below the row
 * (`AccountTable`), an AccountDrawer overlay for create/edit, and the Kostenstellen on the other
 * side of the switch. The search in the head row narrows both. Renders the five canonical states (loading, empty, error, success,
 * permission-denied) off the shared F1 primitives.
 *
 * The Archive-XOR-Delete affordance is exclusive per row: an account that carries postings offers
 * Archive; one that never did offers a confirm-gated Delete. The two never appear together, so the
 * operator cannot choose wrong (spec §6, US-A01.4).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { usePageParams } from '../../lib/addressState';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { formatDate, useT } from '../../i18n';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { HeadSearch } from '../../components/HeadSearch';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { Segmented } from '../../components/Segmented';
import { useHeaderFilter, type HeaderColumn } from '../../components/HeaderFilter';
import { TableGear, useColumnChoice } from '../../components/TableList';
import {
  EmptyState,
  ErrorBanner,
  NoWorkspaceState,
  PermissionDenied,
  Skeleton,
} from '../../components/states';
import type { Err } from '../../lib/client';
import { useCan, CAP } from '../../lib/capabilities';
import { usePref } from '../../lib/prefs';
import { PageViewMenu } from '../../components/PageViewMenu';
import { EntryDrawer } from '../Journal/EntryDrawer';
import { useClearingOffers } from '../BankAccounts/useClearingOffers';
import { AccountDrawer } from './AccountDrawer';
import { AccountConfirm } from './AccountConfirm';
import { CostCenterTable } from './CostCenterTable';
import { AccountTable, accountRow, type ListRow } from './AccountTable';
import { hasAmount, readYearFigures, type FiguresRead } from './figures';
import { placeOf, type PlaceRules } from './place';
import { usePhone } from './usePhone';
import {
  idemKey,
  matchesSearch,
  type Account,
  type CostCenter,
  type VatCode,
} from './model';

type DrawerState = { mode: 'create' } | { mode: 'edit'; account: Account } | null;

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export function Accounts() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  /**
   * THE PADLOCK (A24, F5 retrofit). Every write on this surface is `manage_chart`, so its
   * affordances are ABSENT for an actor the engine would refuse, never shown-then-rejected: the
   * pattern Contacts and Customization keep. `useCan` fails open while `whoami` is unresolved,
   * deliberately: the engine's `ctxAction` gate is the one that decides.
   */
  const canManageChart = useCan(CAP.manageChart);

  const [accounts, setAccounts] = useState<Account[]>([]);
  const [costCenters, setCostCenters] = useState<CostCenter[]>([]);
  const [vatCodes, setVatCodes] = useState<VatCode[]>([]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Err | null>(null);
  const [denied, setDenied] = useState(false);

  const [search, setSearch] = useState('');
  const [creatingCostCenter, setCreatingCostCenter] = useState(false);
  // Which side of the switch is open lives in the address, so a link and the way back land on it.
  const [params, setParams] = usePageParams();
  const view = params.get('view') === 'cost-centers' ? 'costCenters' : 'accounts';
  const [figuresRead, setFiguresRead] = useState<FiguresRead>({ state: 'none' });
  const [rowClick] = usePref<'edit' | 'entries'>('accounts.row_click');
  const [archivedPref] = usePref<'filter' | 'line'>('accounts.archived');
  const [emptyPref] = usePref<'folded' | 'shown'>('accounts.empty');
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const phone = usePhone();
  // The entry behind a line opens in place, as on the Kontoblatt; only its reversal is a write.
  const canPost = useCan(CAP.post);
  const [entryId, setEntryId] = useState<string | null>(null);

  const [drawer, setDrawer] = useState<DrawerState>(null);
  const [pendingDelete, setPendingDelete] = useState<Account | null>(null);
  const [rowError, setRowError] = useState<Err | null>(null);
  /** Accounts whose delete was refused: their row offers Archive from then on. */
  const [kept, setKept] = useState<ReadonlySet<string>>(new Set());

  const loadedFor = useRef<string | null>(null);
  // Only the newest read may land: a late answer would show another company's balances, or undo a change on screen.
  const latest = useRef(0);
  const load = useCallback(async () => {
    const turn = (latest.current += 1);
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    // A read after a change keeps the rows (and what is open or folded) on screen; only the first shows the skeleton.
    if (loadedFor.current !== workspaceId) setLoading(true);
    setError(null);
    setDenied(false);

    const [accountsResp, costCentersResp, vatResp, figures] = await Promise.all([
      // Archived accounts always come along: a group's sum holds their balances, shown or not.
      client.call('list_accounts', { workspaceId, includeArchived: true }),
      client.call('list_cost_centers', { workspaceId, includeArchived: true }),
      client.call('vat_codes', { workspaceId }),
      readYearFigures(client, workspaceId),
    ]);

    if (turn !== latest.current) return;

    if (isErr(accountsResp.body)) {
      if (accountsResp.body.error === 'permission_denied' || accountsResp.status === 403) {
        setDenied(true);
      } else {
        setError(accountsResp.body);
      }
      setLoading(false);
      return;
    }

    setAccounts(asArray<Account>(accountsResp.body.accounts));
    setCostCenters(
      isErr(costCentersResp.body) ? [] : asArray<CostCenter>(costCentersResp.body.costCenters),
    );
    // `taxCodes` is the engine's real key (pinned by test/vat/tax-codes-fixture.test.mjs); reading
    // `vatCodes` rendered this dropdown empty against a live engine while jsdom stayed green.
    setVatCodes(isErr(vatResp.body) ? [] : asArray<VatCode>(vatResp.body.taxCodes));
    setFiguresRead(figures);
    loadedFor.current = workspaceId;
    setLoading(false);
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  // A42 §18: the mark on an account with a rest, where the company set it so. Read again with every read of the accounts.
  const rests = useClearingOffers({ workspaceId, title: t('account.title'), place: 'account', wanted: figuresRead.state === 'ready', version: accounts, reload: load });

  const figures = figuresRead.state === 'ready' ? figuresRead.figures : null;

  // A column stands only where it says something; the heads offer the same ones.
  const hasState = !phone && accounts.some((account) => account.archived === true || account.icAccount === true);
  const hasOpening = !phone && figures !== null && [...figures.byAccount.values(), ...(figures.priorYears === null ? [] : [figures.priorYears])].some((f) => f.openingMinor !== 0);

  const searchedAccounts = useMemo(
    () => accounts.filter((account) => matchesSearch(account, search)).map((account): ListRow => accountRow(account, figures)),
    [accounts, search, figures],
  );
  const searchedCostCenters = useMemo(
    () => costCenters.filter((costCenter) => matchesSearch({ number: costCenter.code, name: costCenter.name }, search)),
    [costCenters, search],
  );

  /** The columns the heads sort and filter by; one without a column on screen (the state, a figure) is not offered. */
  const accountHead = useMemo((): HeaderColumn<ListRow>[] => {
    const states = (account: Account) => [
      t(account.archived === true ? 'account.archived' : 'account.active'),
      ...(account.icAccount === true ? [t('account.icAccount')] : []),
    ];
    const amount = (key: string, label: string, field: 'openingMinor' | 'debitMinor' | 'creditMinor' | 'closingMinor'): HeaderColumn<ListRow> => ({
      key,
      label,
      kind: 'amount',
      align: 'end',
      value: (row) => (row.kind === 'account' ? { minor: row.sums[field], currency: figures?.currency ?? '' } : null),
    });
    return [
      {
        key: 'konto',
        label: t('account.konto'),
        kind: 'account',
        value: (row) => (row.kind === 'account' ? { number: row.account.number, name: row.account.name } : null),
      },
      ...(hasState
        ? [{ key: 'state', label: t('account.state'), kind: 'category' as const, value: (row: ListRow) => (row.kind === 'account' ? states(row.account) : null) }]
        : []),
      ...(hasOpening ? [amount('opening', t('account.opening'), 'openingMinor')] : []),
      ...(figures !== null && !phone ? [amount('debit', t('account.debit'), 'debitMinor'), amount('credit', t('account.credit'), 'creditMinor')] : []),
      ...(figures !== null ? [amount('balance', t('account.balance'), 'closingMinor')] : []),
    ];
  }, [t, figures, phone, hasState, hasOpening]);
  const costCenterHead = useMemo(
    (): HeaderColumn<CostCenter>[] => [
      { key: 'code', label: t('costCenter.code'), kind: 'text', value: (row) => row.code },
      { key: 'name', label: t('costCenter.name'), kind: 'text', value: (row) => row.name },
      { key: 'state', label: t('account.state'), kind: 'category', value: (row) => t(row.archived === true ? 'account.archived' : 'account.active') },
    ],
    [t],
  );
  const accountColumns = useColumnChoice({ id: 'accounts', columns: accountHead, rowNames: ['konto'], off: phone, listed: view === 'accounts' && !loading });
  const hasArchivedCenter = costCenters.some((costCenter) => costCenter.archived === true);
  const costCenterColumns = useColumnChoice({
    id: 'accounts.costCenters',
    columns: costCenterHead.filter((c) => c.key !== 'state' || hasArchivedCenter),
    rowNames: ['name'],
    listed: view === 'costCenters' && !loading,
  });
  const accountList = useHeaderFilter(searchedAccounts, accountColumns.of(accountHead), { id: 'accounts', clears: accountColumns.has, defaultSort: { key: 'konto', dir: 'asc' } });
  const costCenterList = useHeaderFilter(searchedCostCenters, costCenterColumns.of(costCenterHead), { id: 'accounts.costCenters', clears: costCenterColumns.has, defaultSort: { key: 'code', dir: 'asc' } });
  const stateFilterInReach = hasState && accountColumns.has('state') && accountList.view.enabled;
  const rules: PlaceRules = {
    figures: figures !== null,
    archived: archivedPref,
    stateFilterSet: stateFilterInReach && accountList.view.filterOf('state').trim() !== '',
    stateFilterInReach,
    foldEmpty:
      emptyPref === 'folded' &&
      search.trim() === '' &&
      !(accountList.view.enabled && accountList.view.activeCount > 0) &&
      // A book without any amount yet shows its chart: folding it would leave an empty page.
      figures !== null &&
      [...figures.byAccount.values()].some(hasAmount),
    fresh,
  };
  const ruled = (row: ListRow) => (row.kind === 'account' ? placeOf(row.account, row.sums, rules) : 'hidden');
  // Where archived accounts are all there is to show (one was searched for, or no other exists), the page says so with
  // their line: «nothing found» would be false, and the table keeps no heads, so no Status filter, without a row.
  const onlyArchived = accountList.rows.every((row) => ruled(row) === 'hidden');
  const placeOfRow = (row: ListRow) => (onlyArchived ? 'archived' : ruled(row));
  const onPage = accountList.rows.filter((row) => placeOfRow(row) !== 'hidden');
  // Each choice only where it has two sides: settings to edit and entries to read, an archived account, amounts to lack.
  const viewChoices = [
    ...(figures !== null && canManageChart ? ['accounts.row_click'] : []),
    ...(accounts.some((account) => account.archived === true) ? ['accounts.archived'] : []),
    ...(figures !== null ? ['accounts.empty'] : []),
  ];
  const shownCostCenters = costCenterList.rows.filter(
    // With the heads' filters switched off (`tables.header_filter`) nothing else could bring them back.
    (row) => row.archived !== true || !costCenterList.view.enabled || (costCenterColumns.has('state') && costCenterList.view.filterOf('state') !== ''),
  );

  async function archiveAccount(account: Account) {
    setRowError(null);
    const resp = await client.call('archive_account', {
      workspaceId,
      accountId: account.id,
    });
    if (isErr(resp.body)) setRowError(resp.body);
    else void load();
  }

  async function confirmDeleteAccount() {
    if (pendingDelete === null || workspaceId === null) return;
    setRowError(null);
    const resp = await client.call('delete_account', {
      workspaceId,
      accountId: pendingDelete.id,
      idempotencyKey: idemKey('acc-del'),
    });
    setPendingDelete(null);
    if (isErr(resp.body) && resp.body.error === 'account_in_use') setKept((was) => new Set([...was, pendingDelete.id]));
    if (isErr(resp.body)) setRowError(resp.body);
    else void load();
  }

  // No workspace: a setup-first empty state, never a ctx call with a blank tenant.
  if (workspaceId === null) {
    return <NoWorkspaceState body={t('account.noWorkspaceHint')} />;
  }

  if (denied) {
    return <PermissionDenied />;
  }

  // A remembered filter whose heads are switched off (`tables.header_filter`) narrows nothing.
  const narrowed = (list: { enabled: boolean; activeCount: number }) => search.trim() !== '' || (list.enabled && list.activeCount > 0);
  const clear = (list: { clearAll: () => void }) => () => {
    setSearch('');
    list.clearAll();
  };

  // The one page header (B2): title, help and the single primary action, sticky and rendered in
  // every state so the title stops being copy-pasted into each early return.
  const header = (
    <SurfaceHeader
      title={t('account.title')}
      titleAside={
        figures === null || view !== 'accounts' ? undefined : (
          <span className="acc-window t-num">
            {t('account.window', { from: formatDate(figures.from), to: formatDate(figures.to), currency: figures.currency })}
          </span>
        )
      }
      hints={
        figures === null || figures.reconciles
          ? undefined
          : [
              {
                key: 'mismatch',
                title: t('account.mismatch'),
                action: (
                  <Link className="btn btn--secondary btn--sm" to={`/reports?${new URLSearchParams({ report: 'trial', from: figures.from, to: figures.to }).toString()}`}>
                    {t('account.trialBalance')}
                  </Link>
                ),
              },
            ]
      }
      help={<SurfaceHelp surface="Accounts" />}
      actions={
        <>
          <HeadSearch value={search} onChange={setSearch} label={t('account.search')} />
          {view === 'accounts' && viewChoices.length > 0 ? (
            <PageViewMenu keys={viewChoices} allHref="/my-settings?area=accounts" />
          ) : (
            !loading && (view === 'costCenters' ? costCenters.length > 0 : accounts.length > 0 && !phone) && <TableGear />
          )}
          {canManageChart && (
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => (view === 'accounts' ? setDrawer({ mode: 'create' }) : setCreatingCostCenter(true))}
            >
              {t(view === 'accounts' ? 'account.new' : 'costCenter.new')}
            </button>
          )}
        </>
      }
      toolbar={
        loading || error !== null ? undefined : (
          <Segmented
            label={t('account.title')}
            value={view}
            options={[
              { value: 'accounts', label: t('account.title'), count: onPage.length },
              { value: 'costCenters', label: t('costCenter.title'), count: shownCostCenters.length },
            ]}
            onChange={(next) => setParams(next === 'costCenters' ? { view: 'cost-centers' } : {}, { replace: true })}
          />
        )
      }
    />
  );

  if (loading) {
    return (
      <div className="accounts">
        {header}
        <Skeleton rows={6} height={40} />
      </div>
    );
  }

  if (error !== null) {
    return (
      <div className="accounts">
        {header}
        <ErrorBanner error={error} onRetry={() => void load()} />
      </div>
    );
  }

  return (
    <div className="accounts">
      {header}

      {rowError !== null && <ErrorBanner error={rowError} {...(rowError.error === 'account_in_use' ? { message: t('account.err.inUse') } : {})} />}
      {figuresRead.state === 'failed' && view === 'accounts' && <ErrorBanner error={figuresRead.error} onRetry={() => void load()} context="read" />}

      {/* A search that matches nothing is NOT an empty chart of accounts: saying "no accounts yet"
          while the workspace holds the whole KMU chart misreports state, and offering "new account"
          as the way out is the wrong action. Split the two, and give the filtered case the action
          that actually helps. */}
      {view === 'costCenters' ? (
        <CostCenterTable
          workspaceId={workspaceId}
          costCenters={shownCostCenters}
          head={costCenterList.view}
          hasState={hasArchivedCenter}
          of={costCenterColumns.of}
          narrowed={narrowed(costCenterList.view)}
          onClear={clear(costCenterList.view)}
          creating={creatingCostCenter}
          onCreating={setCreatingCostCenter}
          canManage={canManageChart}
          onChanged={() => void load()}
        />
      ) : onPage.length === 0 && narrowed(accountList.view) ? (
        <EmptyState
          title={t('account.noMatch')}
          filtered={{ onClear: clear(accountList.view), clearLabel: t('account.clearSearch') }}
        />
      ) : onPage.length === 0 ? (
        <EmptyState
          title={t('account.empty')}
          hint={t('account.emptyHint')}
          /* The CTA is the same write the head button makes: offering it to an actor who cannot
             create would be the shown-then-rejected shape on the one screen with nothing else on it. */
          {...(canManageChart
            ? { action: { label: t('account.new'), onClick: () => setDrawer({ mode: 'create' }) } }
            : {})}
        />
      ) : (
        <AccountTable
          workspaceId={workspaceId}
          members={onPage}
          head={accountList.view}
          hasState={hasState}
          hasOpening={hasOpening}
          of={accountColumns.of}
          foldOf={(row) => {
            const place = placeOfRow(row);
            return place === 'empty' || place === 'archived' ? place : null;
          }}
          figures={figures}
          // A search or a filter asks for accounts, and this line is none.
          priorYears={figures === null || narrowed(accountList.view) ? null : figures.priorYears}
          rowClick={rowClick}
          canManage={canManageChart}
          phone={phone}
          onEdit={(account) => setDrawer({ mode: 'edit', account })}
          onArchive={(account) => void archiveAccount(account)}
          onDelete={setPendingDelete}
          kept={kept}
          onOpenEntry={setEntryId}
          rests={rests}
          mayBook={canPost}
        />
      )}

      {drawer !== null && (
        <AccountDrawer
          mode={drawer.mode}
          workspaceId={workspaceId}
          vatCodes={vatCodes}
          account={drawer.mode === 'edit' ? drawer.account : undefined}
          onClose={() => setDrawer(null)}
          onSaved={(createdId) => {
            if (createdId !== undefined) setFresh((prev) => new Set(prev).add(createdId));
            void load();
          }}
        />
      )}

      {entryId !== null && (
        <EntryDrawer key={entryId} mode="view" entryId={entryId} canPost={canPost} onClose={() => setEntryId(null)} onWritten={() => void load()} />
      )}

      {pendingDelete !== null && (
        <AccountConfirm
          title={t('account.confirm.title')}
          message={t('account.confirm.delete')}
          confirmLabel={t('account.delete')}
          onConfirm={confirmDeleteAccount}
          onCancel={() => setPendingDelete(null)}
        />
      )}
      {rests.toast}
    </div>
  );
}
