/**
 * A46 K2, Verwaltung › Gruppe (`/konzern`): the Konzern chart, the mapping of each company's accounts, the group
 * rates, the seat's own MWST map and the check before a run, in the layout of D298 A «Meine Firma, Gruppe als
 * Leiste»: the group as a bar of companies above, tabs with counts, rows that open below themselves.
 *
 * - The bar picks a company (its mapping, and for the open company its MWST map) or the group (the chart, the rates,
 *   the check). The open company leads (A «Meine Firma»).
 * - Outside a group, or in a group at `off`, the page is its empty state and calls no group verb (D278).
 * - A partial viewer reads no chart: `group_get` answers `chartHidden` and the tab says so (US-A46.62).
 * - Companies are named from the person's own workspace list; a member the person cannot open shows its short id.
 * - THE PERMISSION GATE HERE IS A CONVENIENCE: the engine is the gate, and its refusal shows in the banner.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { CAP } from '../../lib/capabilities';
import { formatDate, formatPrefsNow, parseDateAs, useT } from '../../i18n';
import { EmptyState, ErrorBanner, NoWorkspaceState, Skeleton } from '../../components/states';
import { DataTable } from '../../components/DataTable';
import { TableGear, useTableList, type TableColumn } from '../../components/TableList';
import { SignedAmount } from '../../components/SignedAmount';
import { Select } from '../../components/Select';
import { DateField } from '../../components/DateField';
import { PageViewMenu } from '../../components/PageViewMenu';
import { usePref } from '../../lib/prefs';
import { LockGlyph } from '../../components/states/glyphs';
import { PermissionDenied } from '../../components/states/PermissionDenied';
import { Segmented } from '../../components/Segmented';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { IconButton } from '../../components/IconButton';
import { Tabs } from '../../components/Tabs';
import { useKonzernSeat, depthAtLeast, type SeatFacts, type VatMapRow } from './useKonzernSeat';
import { todayIso } from '../Checklists/model';
import './Konzern.css';

const GROUP_BAR = '*group';
const newKey = (): string => crypto.randomUUID();

interface GroupAccount {
  number: string;
  nameDe: string;
  type: string;
  icRole: string | null;
  archived: boolean;
}
interface Mapping {
  companyWorkspaceId: string;
  accountNumber: string;
  validFrom: string | null;
  groupAccountNumber: string | null;
  excluded: boolean;
}
interface Rate {
  baseCurrency: string;
  quoteCurrency: string;
  asOf: string;
  period: string;
  rate: string;
}
interface Member {
  companyWorkspaceId: string;
  member: boolean;
}
interface Overview {
  group: { name: string; currency: string };
  members: Member[];
  /** How many companies of the group this reader may not see (they are left out of `members`). */
  hidden?: number;
  accounts?: GroupAccount[];
  chartHidden?: boolean;
  mappings: Mapping[];
  rates: Rate[];
}
interface Finding {
  company: string;
  code: string;
  accountNumber: string;
  groupAccountNumber?: string;
  amountMinor?: number;
  reason?: string;
}
interface CompanyAccount {
  id: string;
  number: string;
  name: string;
  icAccount?: boolean;
}

/** The mapping in force for an account today: the latest start not after it (`effectiveGroupAccount`, A46). */
function mappingInForce(mappings: readonly Mapping[], company: string, accountNumber: string, today: string): Mapping | null {
  let best: Mapping | null = null;
  for (const m of mappings) {
    if (m.companyWorkspaceId !== company || m.accountNumber !== accountNumber || (m.validFrom ?? '') > today) continue;
    if (best === null || (m.validFrom ?? '') > (best.validFrom ?? '')) best = m;
  }
  return best;
}

/** Mirrors of `src/core/group/chart.ts` (held by test/style/studio-mirrors-engine-enums.test.mjs). */
const GROUP_ACCOUNT_TYPES = ['asset', 'liability', 'equity', 'income', 'expense'] as const;
const GROUP_IC_ROLES = ['receivable', 'payable', 'income', 'expense'] as const;

/** The gear of the tab Prüfung. */
const CHECK_VIEW_KEYS = ['konzern.check_group_column', 'konzern.check_empty_date'];

export function Konzern() {
  const t = useT();
  const navigate = useNavigate();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const seatRead = useKonzernSeat(workspaceId);
  const seat = seatRead.seat;

  const [overview, setOverview] = useState<Overview | null>(null);
  const [overviewError, setOverviewError] = useState<Err | null>(null);
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const [bar, setBar] = useState<string | null>(null);
  const [tab, setTab] = useState<string>('mapping');
  const [check, setCheck] = useState<{ findings: Finding[]; periodEnd: string; hidden: number; refusal: Err | null } | null>(null);
  const findings = check === null || check.refusal !== null ? null : check.findings;
  const [accounts, setAccounts] = useState<CompanyAccount[] | null>(null);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((n) => n + 1), []);

  const groupOff = seatRead.groupOff;
  const groupId = seat?.groupId ?? null;
  const shownGroupId = groupId ?? groupOff?.groupId ?? null;

  useEffect(() => {
    if (shownGroupId === null) return;
    let live = true;
    void client.call('group_get', { groupId: shownGroupId }).then((res) => {
      if (!live) return;
      if (isErr(res.body)) {
        setOverviewError(res.body);
        setOverview(null);
        return;
      }
      setOverviewError(null);
      setOverview(res.body as unknown as Overview);
    });
    void client.call('list_workspaces', {}).then((res) => {
      if (!live || isErr(res.body)) return;
      const list = (res.body as { workspaces?: { workspaceId: string; name: string }[] }).workspaces ?? [];
      setNames(new Map(list.map((w) => [w.workspaceId, w.name])));
    });
    return () => {
      live = false;
    };
  }, [client, shownGroupId, tick]);

  const company = bar ?? workspaceId;
  const onGroup = company === GROUP_BAR;

  // The open company's accounts, for the mapping tab (read in that company's own seat, by the person's rights there).
  useEffect(() => {
    if (onGroup || company === null || seat === null) return;
    let live = true;
    setAccounts(null);
    void client.call('list_accounts', { workspaceId: company }).then((res) => {
      if (!live) return;
      setAccounts(isErr(res.body) ? [] : ((res.body as { accounts?: CompanyAccount[] }).accounts ?? []));
    });
    return () => {
      live = false;
    };
  }, [client, company, onGroup, seat, tick]);

  useEffect(() => {
    if (groupId === null || !onGroup) return;
    let live = true;
    void client.call('group_check', { groupId }).then((res) => {
      if (!live) return;
      // A refused check judged nothing: it is never shown as «no findings».
      const body = isErr(res.body) ? {} : (res.body as { findings?: Finding[]; periodEnd?: string; hidden?: number });
      setCheck({ findings: body.findings ?? [], periodEnd: body.periodEnd ?? todayIso(), hidden: body.hidden ?? 0, refusal: isErr(res.body) ? res.body : null });
    });
    return () => {
      live = false;
    };
  }, [client, groupId, onGroup, tick]);

  const nameOf = useCallback((id: string) => names.get(id) ?? id.slice(0, 8), [names]);

  const write = useCallback(
    async (verb: string, input: Record<string, unknown>) => {
      const res = await client.call(verb, { ...input, idempotencyKey: newKey() });
      if (isErr(res.body)) {
        setWriteError(res.body);
        return false;
      }
      setWriteError(null);
      refresh();
      seatRead.reload();
      return true;
    },
    [client, refresh, seatRead],
  );

  // Only ever from «aus» to the first level: somebody else may have switched the group on meanwhile, deeper, and a plain
  // write of `view` would take it back. So the depth is read again at the click, and one click is one act.
  const switching = useRef(false);
  const switchOn = async (id: string) => {
    if (switching.current) return;
    switching.current = true;
    try {
      const now = await client.call('group_get', { groupId: id });
      if (isErr(now.body)) {
        setWriteError(now.body);
        return;
      }
      const depth = (now.body as { settings?: Record<string, string> }).settings?.['group.depth'];
      if (depth === undefined || depth === 'off') {
        await write('group_setting_set', { groupId: id, key: 'group.depth', value: 'view' });
        return;
      }
      setWriteError(null);
      refresh();
      seatRead.reload();
    } finally {
      switching.current = false;
    }
  };

  if (workspaceId === null) return <NoWorkspaceState body={t('konzern.noWorkspace')} />;

  const headerWith = (view: ReactNode) => (
    <SurfaceHeader
      title={t('konzern.title')}
      subtitle={seat === null ? undefined : overview?.group.name}
      help={<SurfaceHelp surface="Konzern" />}
      actions={
        seat !== null ? (
          <>
            {view}
            <IconButton icon="settings" context={t('konzern.settingsHint')} name={t('konzern.settings')} onClick={() => navigate('/konzern-einstellungen')} />
          </>
        ) : undefined
      }
    />
  );
  const header = headerWith(<TableGear />);

  // The company is in a group that is switched off (`group.depth` off): say so, name it, and let the person who may
  // switch it on. `view` is the first level; the deeper ones are chosen in the group's settings.
  if (!seatRead.loading && seat === null && groupOff !== null) {
    const count = overview?.members.filter((m) => m.member).length ?? 0;
    return (
      <div className="konzern">
        {header}
        {writeError !== null && <ErrorBanner error={writeError} />}
        {overviewError !== null && <ErrorBanner error={overviewError} context="read" onRetry={refresh} />}
        {overview === null && overviewError === null && <Skeleton rows={3} />}
        {overview !== null && (
          <EmptyState
            title={t('konzern.off')}
            hint={(overview.hidden ?? 0) > 0 ? overview.group.name : t(count === 1 ? 'konzern.offGroup.one' : 'konzern.offGroup.other', { name: overview.group.name, n: count })}
            {...(groupOff.canSwitchOn
              ? { action: { label: t('konzern.switchOn'), onClick: () => void switchOn(groupOff.groupId) } }
              : {})}
          />
        )}
      </div>
    );
  }

  // Refused or failed, the page does not know whether this company is in a group, and must not say it is in none.
  if (seatRead.error !== null) {
    return (
      <div className="konzern">
        {header}
        <ErrorBanner error={seatRead.error} context="read" onRetry={seatRead.reload} />
      </div>
    );
  }

  if (!seatRead.loading && seat === null) {
    return (
      <div className="konzern">
        {header}
        <EmptyState title={t('konzern.noGroup')} hint="" action={{ label: t('konzern.toSettings'), to: '/settings' }} />
      </div>
    );
  }

  // A reader without group.view learns no group id (§4.1d): the seat's own MWST map is all this page shows them.
  if (seat !== null && groupId === null) {
    return (
      <div className="konzern">
        {header}
        {writeError !== null && <ErrorBanner error={writeError} />}
        <Tabs tabs={[{ id: 'vat', label: t('konzern.tab.vat', { count: seatRead.vatMap.length }) }]} activeId="vat" onChange={() => undefined} label={t('konzern.tab.label')}>
          <VatTab seat={seat} rows={seatRead.vatMap} nameOf={nameOf} write={write} workspaceId={workspaceId} />
        </Tabs>
      </div>
    );
  }

  const memberIds = overview?.members.filter((m) => m.member).map((m) => m.companyWorkspaceId) ?? [];
  const companies = [workspaceId, ...memberIds.filter((c) => c !== workspaceId)];
  const barOptions = [...companies.map((c) => ({ value: c, label: nameOf(c) })), { value: GROUP_BAR, label: t('konzern.bar.group') }];

  const tabs = onGroup
    ? [
        { id: 'chart', label: t('konzern.tab.chart', { count: overview?.accounts?.length ?? 0 }) },
        { id: 'rates', label: t('konzern.tab.rates', { count: overview?.rates.length ?? 0 }) },
        { id: 'check', label: t('konzern.tab.check', { count: findings === null ? '' : findings.length }).trim() },
      ]
    : [
        { id: 'mapping', label: t('konzern.tab.mapping', { count: overview?.mappings.filter((m) => m.companyWorkspaceId === company).length ?? 0 }) },
        // Without group.view the depth is not answered: the seat's own map shows, and the engine judges each write.
        ...(company === workspaceId && seat !== null && (seat.depth === undefined || depthAtLeast(seat.depth, 'intercompany'))
          ? [{ id: 'vat', label: t('konzern.tab.vat', { count: seatRead.vatMap.length }) }]
          : []),
      ];
  const activeTab = tabs.some((x) => x.id === tab) ? tab : (tabs[0]?.id ?? 'mapping');

  let body: ReactNode = null;
  if (overviewError !== null) body = <ErrorBanner error={overviewError} context="read" onRetry={refresh} />;
  else if (activeTab === 'chart') body = <ChartTab overview={overview} write={write} groupId={groupId ?? ''} onMapping={() => setBar(workspaceId)} />;
  else if (activeTab === 'rates') body = <RatesTab rates={overview?.rates ?? null} write={write} groupId={groupId ?? ''} />;
  else if (activeTab === 'check' && check?.refusal != null)
    body =
      check.refusal.error === 'permission_denied' ? (
        <PermissionDenied body={t('konzern.check.denied')} />
      ) : (
        <ErrorBanner error={check.refusal} context="read" onRetry={refresh} />
      );
  else if (activeTab === 'check')
    body = (
      <CheckTab
        findings={findings}
        hidden={check?.hidden ?? 0}
        chartHidden={overview === null ? null : overview.chartHidden === true}
        periodEnd={check?.periodEnd ?? todayIso()}
        chart={overview?.accounts ?? []}
        mappings={overview?.mappings ?? []}
        openCompany={workspaceId}
        nameOf={nameOf}
        write={write}
        groupId={groupId ?? ''}
        onChart={() => setTab('chart')}
      />
    );
  else if (activeTab === 'vat') body = <VatTab seat={seat!} rows={seatRead.vatMap} nameOf={nameOf} write={write} workspaceId={workspaceId} />;
  else
    body = (
      <MappingTab
        company={company!}
        accounts={accounts}
        mappings={overview?.mappings.filter((m) => m.companyWorkspaceId === company) ?? null}
        chart={overview?.accounts ?? []}
        write={write}
        groupId={groupId ?? ''}
      />
    );

  return (
    <div className="konzern">
      {activeTab === 'check' ? headerWith(<PageViewMenu keys={CHECK_VIEW_KEYS} allHref="/my-settings?area=konzern" icon="customize" name={t('konzern.check.view')} />) : header}
      <div className="konzern-bar">
        {barOptions.length <= 5 ? (
          <Segmented options={barOptions} value={company ?? workspaceId} onChange={(v) => setBar(v)} label={t('konzern.bar.label')} />
        ) : (
          <Select value={company ?? workspaceId} onChange={(v) => setBar(v)} options={barOptions} ariaLabel={t('konzern.bar.label')} />
        )}
      </div>
      {writeError !== null && <ErrorBanner error={writeError} />}
      <Tabs tabs={tabs} activeId={activeTab} onChange={setTab} label={t('konzern.tab.label')}>
        {body}
      </Tabs>
    </div>
  );
}

type Write = (verb: string, input: Record<string, unknown>) => Promise<boolean>;

const NONE: readonly never[] = [];
const chartKey = (r: GroupAccount): string => r.number;
const mappingKey = (r: MappingRow): string => r.accountNumber;
const rateKey = (r: Rate): string => `${r.baseCurrency}${r.quoteCurrency}${r.asOf}`;
const vatKey = (r: VatMapRow): string => `${r.partnerCompanyId}${r.senderCode}${r.senderRateBp}`;

function ChartTab({ overview, write, groupId, onMapping }: { overview: Overview | null; write: Write; groupId: string; onMapping: () => void }) {
  const t = useT();
  const [open, setOpen] = useState<string | null>(null);
  const [draft, setDraft] = useState({ number: '', name: '', type: 'asset' as string });
  const columns = useMemo<TableColumn<GroupAccount>[]>(
    () => [
      { key: 'number', header: t('konzern.col.number'), name: true, render: (r) => <span className="t-num">{r.number}</span> },
      { key: 'name', name: true, fill: true, header: t('konzern.col.name'), value: (r) => r.nameDe },
      { key: 'type', header: t('konzern.col.type'), kind: 'category', value: (r) => t(`konzern.type.${r.type}`) },
      { key: 'icRole', header: t('konzern.col.icRole'), kind: 'category', value: (r) => (r.icRole === null ? null : t(`konzern.icRole.${r.icRole}`)) },
    ],
    [t],
  );
  const list = useTableList<GroupAccount>({ id: 'konzern-chart', columns, rows: overview?.accounts ?? NONE, rowKey: chartKey, loads: 'all' });
  if (overview?.chartHidden === true) {
    return <EmptyState title={t('konzern.chart.hidden')} action={{ label: t('konzern.chart.toMapping'), onClick: onMapping }} />;
  }
  const rows = overview?.accounts ?? null;
  if (rows !== null && rows.length === 0) {
    return <EmptyState title={t('konzern.chart.empty')} action={{ label: t('konzern.chart.create'), onClick: () => void write('group_chart_set', { groupId }) }} />;
  }
  return (
    <>
      <form
        className="form-line"
        onSubmit={(e) => {
          e.preventDefault();
          void write('group_account_set', { groupId, number: draft.number.trim(), nameDe: draft.name.trim(), type: draft.type }).then((done) => {
            if (done) setDraft({ number: '', name: '', type: draft.type });
          });
        }}
      >
        <input className="field konzern-num" aria-label={t('konzern.col.number')} placeholder={t('konzern.col.number')} value={draft.number} onChange={(e) => setDraft({ ...draft, number: e.target.value })} />
        <input className="field" aria-label={t('konzern.col.name')} placeholder={t('konzern.col.name')} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        <Select value={draft.type} onChange={(v) => setDraft({ ...draft, type: v })} options={GROUP_ACCOUNT_TYPES.map((x) => ({ value: x, label: t(`konzern.type.${x}`) }))} ariaLabel={t('konzern.col.type')} />
        <button type="submit" className="btn btn--secondary" disabled={draft.number.trim() === '' || draft.name.trim() === ''}>
          {t('konzern.add')}
        </button>
      </form>
      <DataTable
        list={list}
        loading={rows === null}
        caption={t('konzern.chart.caption')}
        expand={{
          openKey: open,
          onOpenChange: setOpen,
          label: (r) => t('konzern.openRow', { label: r.number }),
          render: (r) => (
            <div className="konzern-open">
              <Select
                value={r.icRole ?? ''}
                onChange={(v) => void write('group_account_set', { groupId, number: r.number, icRole: v === '' ? null : v })}
                options={[{ value: '', label: t('konzern.icRole.none') }, ...GROUP_IC_ROLES.map((x) => ({ value: x, label: t(`konzern.icRole.${x}`) }))]}
                ariaLabel={t('konzern.col.icRole')}
              />
            </div>
          ),
        }}
        emptyState={<EmptyState title={t('konzern.chart.empty')} action={{ label: t('konzern.chart.create'), onClick: () => void write('group_chart_set', { groupId }) }} />}
      />
    </>
  );
}

interface MappingRow {
  accountNumber: string;
  name: string;
  mapping: Mapping | null;
}

function MappingTab({
  company,
  accounts,
  mappings,
  chart,
  write,
  groupId,
}: {
  company: string;
  accounts: CompanyAccount[] | null;
  mappings: Mapping[] | null;
  chart: GroupAccount[];
  write: Write;
  groupId: string;
}) {
  const t = useT();
  const [open, setOpen] = useState<string | null>(null);
  // What the check would name, without the balances: no group account in force, or the intercompany flag and the
  // group account's role disagree. A hidden or empty chart judges nothing.
  const needs = useCallback(
    (accountNumber: string): boolean => {
      const live = chart.filter((a) => !a.archived);
      if (live.length === 0) return false;
      const m = mappingInForce(mappings ?? [], company, accountNumber, todayIso());
      if (m?.excluded === true) return false;
      const target = live.find((a) => a.number === (m?.groupAccountNumber ?? accountNumber));
      if (target === undefined) return true;
      return (accounts?.find((a) => a.number === accountNumber)?.icAccount === true) !== (target.icRole !== null);
    },
    [accounts, chart, company, mappings],
  );
  const rows = useMemo<MappingRow[] | null>(() => {
    if (accounts === null || mappings === null) return null;
    const inForce = (number: string): Mapping | null => mappingInForce(mappings, company, number, todayIso());
    const fromAccounts = accounts.map((a) => ({ accountNumber: a.number, name: a.name, mapping: inForce(a.number) }));
    const known = new Set(accounts.map((a) => a.number));
    const onlyMapped = [...new Set(mappings.filter((m) => !known.has(m.accountNumber)).map((m) => m.accountNumber))].map((number) => ({ accountNumber: number, name: '', mapping: inForce(number) }));
    const need = new Set(fromAccounts.filter((r) => needs(r.accountNumber)).map((r) => r.accountNumber));
    return [...fromAccounts, ...onlyMapped].sort(
      (a, b) => Number(need.has(b.accountNumber)) - Number(need.has(a.accountNumber)) || a.accountNumber.localeCompare(b.accountNumber),
    );
  }, [accounts, company, mappings, needs]);
  const target = (r: MappingRow): string => {
    // No group account at all: the cell stays empty, it does not repeat the account's own number.
    if (r.mapping?.excluded === true) return t('konzern.mapping.excluded');
    if (r.mapping?.groupAccountNumber != null) return r.mapping.groupAccountNumber;
    return chart.length > 0 && !chart.some((a) => !a.archived && a.number === r.accountNumber) ? '' : t('konzern.mapping.same');
  };
  const columns: TableColumn<MappingRow>[] = [
    { key: 'number', header: t('konzern.col.number'), name: true, value: (r) => r.accountNumber, render: (r) => <span className="t-num">{r.accountNumber}</span> },
    { key: 'name', name: true, fill: true, header: t('konzern.col.name') },
    { key: 'target', header: t('konzern.col.groupAccount'), kind: 'category', value: target },
    { key: 'from', header: t('konzern.col.validFrom'), kind: 'date', value: (r) => r.mapping?.validFrom ?? null, render: (r) => r.mapping?.validFrom ?? '' },
  ];
  // What needs a mapping stands first until a head is clicked.
  const list = useTableList<MappingRow>({ id: 'konzern-mapping', columns, rows: rows ?? NONE, rowKey: mappingKey, loads: 'all' });
  const EXCLUDE = '*excluded';
  return (
    <DataTable
      list={list}
      loading={rows === null}
      caption={t('konzern.mapping.caption')}
      expand={{
        openKey: open,
        onOpenChange: setOpen,
        label: (r) => t('konzern.openRow', { label: r.accountNumber }),
        render: (r) => (
          <div className="konzern-open">
            <Select
              value={r.mapping === null ? '' : r.mapping.excluded ? EXCLUDE : (r.mapping.groupAccountNumber ?? '')}
              onChange={(v) =>
                void write('account_mapping_set', {
                  groupId,
                  companyWorkspaceId: company,
                  accountNumber: r.accountNumber,
                  // A change corrects the row in force, under its own date; an undated write would be overruled by it.
                  ...(r.mapping?.validFrom == null ? {} : { validFrom: r.mapping.validFrom }),
                  ...(v === EXCLUDE ? { excluded: true } : { groupAccountNumber: v === '' ? null : v }),
                })
              }
              options={[
                { value: '', label: t('konzern.mapping.same') },
                ...chart.filter((a) => !a.archived).map((a) => ({ value: a.number, label: `${a.number} ${a.nameDe}` })),
                { value: EXCLUDE, label: t('konzern.mapping.excluded') },
              ]}
              ariaLabel={t('konzern.col.groupAccount')}
            />
          </div>
        ),
      }}
      emptyState={<EmptyState title={t('konzern.mapping.empty')} action={{ label: t('konzern.mapping.toChart'), to: '/accounts' }} />}
    />
  );
}

function RatesTab({ rates, write, groupId }: { rates: Rate[] | null; write: Write; groupId: string }) {
  const t = useT();
  const [draft, setDraft] = useState({ base: 'EUR', quote: 'CHF', asOf: '', period: 'day', rate: '' });
  const columns = useMemo<TableColumn<Rate>[]>(
    () => [
      { key: 'pair', header: t('konzern.col.pair'), name: true, value: (r) => `${r.baseCurrency}/${r.quoteCurrency}` },
      { key: 'asOf', header: t('konzern.col.asOf'), kind: 'date', value: (r) => r.asOf, render: (r) => r.asOf },
      { key: 'period', header: t('konzern.col.period'), kind: 'category', value: (r) => t(`konzern.period.${r.period}`) },
      { key: 'rate', header: t('konzern.col.rate'), kind: 'number', value: (r) => Number(r.rate), render: (r) => <span className="t-num">{r.rate}</span> },
    ],
    [t],
  );
  const sorted = useMemo(() => (rates === null ? null : [...rates].sort((a, b) => b.asOf.localeCompare(a.asOf))), [rates]);
  const list = useTableList<Rate>({ id: 'konzern-rates', columns, rows: sorted ?? NONE, rowKey: rateKey, loads: 'all', defaultSort: { key: 'asOf', dir: 'desc' } });
  return (
    <>
      <form
        className="form-line"
        onSubmit={(e) => {
          e.preventDefault();
          void write('group_rate_set', { groupId, baseCurrency: draft.base.trim(), quoteCurrency: draft.quote.trim(), asOf: draft.asOf, period: draft.period, rate: draft.rate.trim() }).then((done) => {
            if (done) setDraft({ ...draft, rate: '' });
          });
        }}
      >
        <input className="field konzern-ccy" aria-label={t('konzern.rate.base')} value={draft.base} onChange={(e) => setDraft({ ...draft, base: e.target.value.toUpperCase() })} />
        <input className="field konzern-ccy" aria-label={t('konzern.rate.quote')} value={draft.quote} onChange={(e) => setDraft({ ...draft, quote: e.target.value.toUpperCase() })} />
        <DateField draft ariaLabel={t('konzern.col.asOf')} value={draft.asOf || null} onChange={(iso) => setDraft({ ...draft, asOf: iso ?? '' })} />
        <Select value={draft.period} onChange={(v) => setDraft({ ...draft, period: v })} options={['day', 'month'].map((p) => ({ value: p, label: t(`konzern.period.${p}`) }))} ariaLabel={t('konzern.col.period')} />
        <input className="field konzern-num" inputMode="decimal" aria-label={t('konzern.col.rate')} placeholder={t('konzern.col.rate')} value={draft.rate} onChange={(e) => setDraft({ ...draft, rate: e.target.value })} />
        <button type="submit" className="btn btn--secondary" disabled={draft.asOf === '' || draft.rate.trim() === ''}>
          {t('konzern.add')}
        </button>
      </form>
      <DataTable
        list={list}
        loading={sorted === null}
        caption={t('konzern.rate.caption')}
        emptyState={<EmptyState title={t('konzern.rate.empty')} action={{ label: t('konzern.rate.first'), onClick: () => document.querySelector<HTMLInputElement>('.konzern-ccy')?.focus() }} />}
      />
    </>
  );
}

const NARROW = '(max-width: 600px)';

function useNarrowScreen(): boolean {
  const [narrow, setNarrow] = useState(() => window.matchMedia?.(NARROW).matches === true);
  useEffect(() => {
    const query = window.matchMedia?.(NARROW);
    if (query === undefined) return;
    const onChange = () => setNarrow(query.matches);
    query.addEventListener?.('change', onChange);
    return () => query.removeEventListener?.('change', onChange);
  }, []);
  return narrow;
}

/** What one company's findings need from that company: its account names, and whether this person may map there. */
interface CompanyFacts {
  names: Map<string, string>;
  /** Accounts carrying the intercompany flag. */
  flagged: Set<string>;
  canMap: boolean;
  /** The account list could not be read: the flags are unknown, so nothing is offered. */
  failed: boolean;
}

/**
 * The check before a run. A finding's row opens below itself with the fix: the group account and the date it counts
 * from, then «Zuordnen» (`account_mapping_set`, the same verb as the mapping tab; `group.managers` to see the list,
 * `manage_chart` in that company to write, else the padlock).
 */
function CheckTab({
  findings,
  hidden,
  chartHidden,
  periodEnd,
  chart,
  mappings,
  openCompany,
  nameOf,
  write,
  groupId,
  onChart,
}: {
  findings: Finding[] | null;
  /** Companies the check left out because this person may not read them. */
  hidden: number;
  /** Null while the group is still being read: an open row waits for it. */
  chartHidden: boolean | null;
  periodEnd: string;
  chart: GroupAccount[];
  mappings: Mapping[];
  openCompany: string;
  nameOf: (id: string) => string;
  write: Write;
  groupId: string;
  onChart: () => void;
}) {
  const t = useT();
  const client = useClient();
  const [open, setOpen] = useState<string | null>(null);
  const [facts, setFacts] = useState<Map<string, CompanyFacts>>(new Map());
  const [attempt, setAttempt] = useState(0);
  const narrow = useNarrowScreen();
  const [groupColumn] = usePref<string>('konzern.check_group_column');
  const companies = [...new Set((findings ?? []).map((f) => f.company))].sort().join(' ');
  useEffect(() => {
    if (companies === '') return;
    let live = true;
    for (const company of companies.split(' ')) {
      const facts = (accounts: CompanyAccount[], canMap: boolean, failed: boolean): CompanyFacts => ({
        failed,
        names: new Map(accounts.map((x) => [x.number, x.name])),
        flagged: new Set(accounts.filter((x) => x.icAccount === true).map((x) => x.number)),
        canMap,
      });
      void Promise.all([client.call('list_accounts', { workspaceId: company }), client.call('whoami', { workspaceId: company })])
        .then(([list, who]) => {
          if (!live) return;
          const accounts = isErr(list.body) ? [] : ((list.body as { accounts?: CompanyAccount[] }).accounts ?? []);
          // A failed `whoami` allows: the engine is the gate (CapabilitiesProvider's own rule).
          const canMap = isErr(who.body) || ((who.body as { capabilities?: string[] }).capabilities?.includes(CAP.manageChart) ?? true);
          setFacts((old) => new Map(old).set(company, facts(accounts, canMap, isErr(list.body))));
        })
        .catch(() => {
          if (live) setFacts((old) => new Map(old).set(company, facts([], true, true)));
        });
    }
    return () => {
      live = false;
    };
  }, [client, companies, attempt]);

  const live = chart.filter((a) => !a.archived);
  const groupName = (number: string): string => `${number} ${live.find((a) => a.number === number)?.nameDe ?? ''}`.trim();
  const keyOf = (r: Finding): string => `${r.company}${r.code}${r.accountNumber}${r.reason ?? ''}`;
  // Empty where the engine only repeats the account's own number: there is no group account to show.
  const groupOf = (r: Finding): string =>
    r.groupAccountNumber !== undefined && (r.code === 'ic_role_mismatch' || r.groupAccountNumber !== r.accountNumber) ? groupName(r.groupAccountNumber) : '';
  const withGroup = groupColumn === 'always' || (findings ?? []).some((r) => groupOf(r) !== '');
  const accountName = (r: Finding): string => facts.get(r.company)?.names.get(r.accountNumber) ?? '';
  const allColumns: TableColumn<Finding>[] = [
    { key: 'company', header: t('konzern.col.company'), name: true, value: (r) => nameOf(r.company) },
    { key: 'code', header: t('konzern.col.finding'), kind: 'category', value: (r) => t(`konzern.finding.${r.code}`) },
    {
      key: 'account',
      header: t('konzern.col.number'),
      value: (r) => `${r.accountNumber} ${accountName(r)}`.trim(),
      render: (r) => (
        <>
          <span className="t-num">{r.accountNumber}</span> {accountName(r)}
        </>
      ),
    },
    // «Immer» keeps it although no line has one: an empty column would otherwise fold away.
    { key: 'groupAccount', header: t('konzern.col.groupAccount'), kind: 'category', value: (r) => groupOf(r) || null, ...(groupColumn === 'always' ? { meanwhile: 'shown' as const } : {}) },
    {
      key: 'amount',
      header: t('konzern.col.amount'),
      kind: 'amount',
      value: (r) => (r.amountMinor === undefined ? null : { minor: r.amountMinor, currency: 'CHF' }),
      render: (r) => (r.amountMinor === undefined ? '' : <SignedAmount minor={r.amountMinor} currency="CHF" plus={false} spaced />),
    },
  ];
  const columns = withGroup ? allColumns : allColumns.filter((c) => c.key !== 'groupAccount');
  // Whether a finding's company account carries the flag: the reason says it, else the account does.
  const flaggedOf = (r: Finding): boolean => (r.reason === 'flag_without_role' ? true : r.reason === 'role_without_flag' ? false : (facts.get(r.company)?.flagged.has(r.accountNumber) ?? false));
  // The sentence about every balance only where every company was read.
  const leftOut = hidden === 0 ? null : hidden === 1 ? t('konzern.check.hiddenOne') : t('konzern.check.hidden', { count: hidden });
  // On a phone: one cell holds the firm, the finding and the account (and a mismatch's group account), the
  // amount stands beside it. Both fit the screen.
  const cell = (key: string, r: Finding): ReactNode => {
    const column = columns.find((c) => c.key === key);
    return column?.render?.(r) ?? (column?.value?.(r) as ReactNode);
  };
  const shown: TableColumn<Finding>[] = !narrow
    ? columns
    : [
        {
          key: 'company',
          header: t('konzern.col.finding'),
          name: true,
          value: (r) => `${nameOf(r.company)} ${t(`konzern.finding.${r.code}`)} ${r.accountNumber}`,
          render: (r) => (
            <>
              <span className="konzern-under">{cell('company', r)}</span>
              <span className="konzern-under">{cell('code', r)}</span>
              {/* Two accounts in one cell: each says which it is. */}
              <span className="konzern-under">
                {groupOf(r) !== '' && `${t('konzern.col.number')} `}
                {cell('account', r)}
              </span>
              {groupOf(r) !== '' && <span className="konzern-under">{`${t('konzern.col.groupAccount')} ${groupOf(r)}`}</span>}
            </>
          ),
        },
        ...columns.filter((c) => c.key === 'amount'),
      ];
  // A phone's one cell is its own list: what a person arranged on a wide screen says nothing about it.
  const list = useTableList<Finding>({ id: narrow ? 'konzern-check-phone' : 'konzern-check', columns: shown, rows: findings ?? NONE, rowKey: keyOf, loads: 'all', configurable: !narrow });
  return (
    <div className="konzern-check">
    {leftOut !== null && (findings?.length ?? 0) > 0 && (
      <p className="konzern-locked" role="note">
        <LockGlyph className="konzern-lock" /> {leftOut}
      </p>
    )}
    <DataTable
      list={list}
      loading={findings === null}
      caption={t('konzern.check.caption')}
      expand={{
        openKey: open,
        onOpenChange: setOpen,
        label: (r) => t('konzern.openRow', { label: r.accountNumber }),
        render: (r) => {
          if (chartHidden === null) return null;
          if (chartHidden) return <p className="konzern-open konzern-locked">{t('konzern.chart.hidden')}</p>;
          if (facts.get(r.company)?.failed === true) {
            return (
              <div className="konzern-open">
                <span className="konzern-locked" role="alert">{t('konzern.check.noAccounts')}</span>
                <button type="button" className="btn btn--secondary" onClick={() => setAttempt((n) => n + 1)}>
                  {t('konzern.check.retry')}
                </button>
              </div>
            );
          }
          const since = mappingInForce(mappings, r.company, r.accountNumber, periodEnd)?.validFrom ?? null;
          return (
          <FindingFix
            key={`${keyOf(r)}${since ?? ''}`}
            // Only the accounts that clear this finding: a flagged account needs one with a role, any other one without.
            targets={live.filter((a) => (a.icRole !== null) === flaggedOf(r))}
            since={since}
            until={periodEnd}
            canMap={facts.get(r.company)?.canMap}
            accountsLink={r.reason === 'role_without_flag' && r.company === openCompany}
            onChart={onChart}
            onAssign={(groupAccountNumber, validFrom) =>
              write('account_mapping_set', {
                groupId,
                companyWorkspaceId: r.company,
                accountNumber: r.accountNumber,
                groupAccountNumber,
                ...(validFrom === null ? {} : { validFrom }),
              }).then((done) => {
                if (done) setOpen(null);
              })
            }
          />
          );
        },
      }}
      emptyState={<EmptyState title={t('konzern.check.clean')} hint={leftOut ?? t('konzern.check.cleanHint')} action={{ label: t('konzern.check.toChart'), onClick: onChart }} />}
    />
    </div>
  );
}

/**
 * The open finding. The date starts at the start of the mapping already in force (empty: from the start), and can
 * be neither earlier, which that mapping would overrule, nor after the check's day, which the check would not see.
 */
function FindingFix({
  targets,
  since,
  until,
  canMap,
  accountsLink,
  onChart,
  onAssign,
}: {
  targets: GroupAccount[];
  since: string | null;
  until: string;
  canMap: boolean | undefined;
  accountsLink: boolean;
  onChart: () => void;
  onAssign: (groupAccountNumber: string, validFrom: string | null) => Promise<unknown>;
}) {
  const t = useT();
  const [account, setAccount] = useState('');
  const [from, setFrom] = useState<string | null>(since);
  const [pending, setPending] = useState(false);
  const reasonId = useId();
  const [emptyDate] = usePref<string>('konzern.check_empty_date');
  // Empty means "from the start" only while no mapping with a start date is in force.
  const optional = since === null;
  const [unreadable, setUnreadable] = useState(false);
  const fits = (date: string | null): boolean => (date === null ? since === null : date <= until && (since === null || date >= since));
  const dateFits = !unreadable && fits(from);
  if (canMap === undefined) return null;
  if (!canMap) {
    return (
      <div className="konzern-open">
        <LockGlyph className="konzern-lock" />
        <span className="konzern-locked">{t('konzern.check.padlock')}</span>
      </div>
    );
  }
  return (
    <form
      className="konzern-open"
      // Any typing clears the mark: an emptied field hands on no new value that could.
      onInput={() => setUnreadable(false)}
      onSubmit={(e) => {
        e.preventDefault();
        // What the person typed decides, not the last value the field handed on: it hands on nothing for a text
        // that is no date, and on Enter the new value arrives after this event.
        const typed = e.currentTarget.querySelector<HTMLInputElement>('.date-field__input')?.value.trim() ?? '';
        const date = typed === '' ? null : parseDateAs(typed, formatPrefsNow().dateFormat);
        setUnreadable(typed !== '' && date === null);
        if (account === '' || (typed !== '' && date === null) || !fits(date) || pending) return;
        setFrom(date);
        setPending(true);
        void onAssign(account, date).finally(() => setPending(false));
      }}
    >
      {targets.length === 0 ? (
        <button type="button" className="btn btn--secondary" onClick={onChart}>
          {t('konzern.check.toChart')}
        </button>
      ) : (
        <>
          <Select
            value={account}
            onChange={setAccount}
            options={targets.map((a) => ({ value: a.number, label: `${a.number} ${a.nameDe}` }))}
            placeholder={t('konzern.col.groupAccount')}
            ariaLabel={t('konzern.col.groupAccount')}
          />
          <DateField
            value={from}
            onChange={(v) => {
              setUnreadable(false);
              setFrom(v);
            }}
            min={since}
            max={until}
            invalid={!dateFits}
            describedBy={dateFits ? undefined : reasonId}
            ariaLabel={t(optional ? 'konzern.check.fromOptional' : 'konzern.col.validFrom')}
            placeholder={optional && emptyDate !== 'format' ? t('konzern.check.fromStart') : undefined}
          />
          <button type="submit" className="btn btn--secondary" disabled={account === '' || !dateFits || pending}>
            {t('konzern.check.assign')}
          </button>
          {!dateFits && !unreadable && (
            <span id={reasonId} className="konzern-locked" role="alert">
              {t(since === null ? 'konzern.check.dateUntil' : 'konzern.check.dateRange', { since: since === null ? '' : formatDate(since), until: formatDate(until) })}
            </span>
          )}
        </>
      )}
      {accountsLink && (
        <Link className="link-inline" to="/accounts">
          {t('konzern.mapping.toChart')}
        </Link>
      )}
    </form>
  );
}

function VatTab({ seat, rows, nameOf, write, workspaceId }: { seat: SeatFacts; rows: VatMapRow[]; nameOf: (id: string) => string; write: Write; workspaceId: string }) {
  const t = useT();
  const client = useClient();
  const [codes, setCodes] = useState<{ code: string; label?: string }[]>([]);
  const [draft, setDraft] = useState({ partner: seat.members[0]?.companyWorkspaceId ?? '', code: '', rate: '', receiver: '' });
  useEffect(() => {
    let live = true;
    void client.call('vat_codes', { workspaceId }).then((res) => {
      if (live && !isErr(res.body)) setCodes(((res.body as { taxCodes?: { code: string; label?: string }[] }).taxCodes ?? []).slice());
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  const columns: TableColumn<VatMapRow>[] = [
    { key: 'partner', header: t('konzern.col.partner'), name: true, value: (r) => nameOf(r.partnerCompanyId) },
    { key: 'code', header: t('konzern.col.senderCode'), kind: 'category', value: (r) => r.senderCode },
    { key: 'rate', header: t('konzern.col.senderRate'), kind: 'number', value: (r) => r.senderRateBp / 100, render: (r) => `${(r.senderRateBp / 100).toFixed(1)} %` },
    { key: 'receiver', header: t('konzern.col.receiverCode'), kind: 'category', value: (r) => r.receiverCode ?? t('konzern.vat.byRate') },
  ];
  const ordered = useMemo(() => [...rows].sort((a, b) => a.partnerCompanyId.localeCompare(b.partnerCompanyId) || a.senderCode.localeCompare(b.senderCode)), [rows]);
  const list = useTableList<VatMapRow>({ id: 'konzern-vat', columns, rows: ordered, rowKey: vatKey, loads: 'all' });
  const rateBp = Math.round(Number.parseFloat(draft.rate.replace(',', '.')) * 100);
  return (
    <>
      <form
        className="form-line"
        onSubmit={(e) => {
          e.preventDefault();
          void write('ic_vat_map_set', {
            workspaceId,
            partnerCompanyId: draft.partner,
            senderCode: draft.code.trim(),
            senderRateBp: rateBp,
            receiverCode: draft.receiver === '' ? null : draft.receiver,
          }).then((done) => {
            if (done) setDraft({ ...draft, code: '', rate: '' });
          });
        }}
      >
        <Select value={draft.partner} onChange={(v) => setDraft({ ...draft, partner: v })} options={seat.members.map((m) => ({ value: m.companyWorkspaceId, label: nameOf(m.companyWorkspaceId) }))} ariaLabel={t('konzern.col.partner')} />
        <input className="field konzern-code" aria-label={t('konzern.col.senderCode')} placeholder={t('konzern.col.senderCode')} value={draft.code} onChange={(e) => setDraft({ ...draft, code: e.target.value })} />
        <input className="field konzern-num" inputMode="decimal" aria-label={t('konzern.col.senderRate')} placeholder="8.1" value={draft.rate} onChange={(e) => setDraft({ ...draft, rate: e.target.value })} />
        <Select
          value={draft.receiver}
          onChange={(v) => setDraft({ ...draft, receiver: v })}
          options={[{ value: '', label: t('konzern.vat.byRate') }, ...codes.map((c) => ({ value: c.code, label: c.label === undefined ? c.code : `${c.code} ${c.label}` }))]}
          ariaLabel={t('konzern.col.receiverCode')}
        />
        <button type="submit" className="btn btn--secondary" disabled={draft.partner === '' || draft.code.trim() === '' || !Number.isFinite(rateBp)}>
          {t('konzern.add')}
        </button>
      </form>
      <DataTable
        list={list}
        caption={t('konzern.vat.caption')}
        emptyState={<EmptyState title={t('konzern.vat.empty')} action={{ label: t('konzern.vat.first'), onClick: () => document.querySelector<HTMLInputElement>('.konzern-code')?.focus() }} />}
      />
    </>
  );
}

export default Konzern;
