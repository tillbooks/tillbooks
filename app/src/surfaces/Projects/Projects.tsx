/**
 * Projects, the B00 master surface (spec §6): the cluster-B entry point.
 *
 * A filterable, nested project list (status glyph+label per row, children indented under their
 * parent) across the full width, and the selected project in a `DetailDrawer` (K-19, D137: the list
 * used to share the page with a 616px detail column and cut its own Budget and Marge columns off):
 * header with the status menu and the ⋯ overflow (Löschen only on a draft, the twin of the draft-only `project_delete`), the
 * client chip, the dates, the Budget vs. Ist panel fed by `project_budget_actual`, and the phase
 * table with the Erledigt control. Renders the five canonical states off the shared F1 primitives.
 *
 * ## BUILT ON THE SHARED UI PRIMITIVES (D118 B2, 2026-08-23)
 *
 * The project list is the shared `DataTable` (frame overflow, sticky header, density and the five
 * states in one place), selection driven by its `onRowClick`; the active row and the child indent
 * ride the `rowClassName` hook rather than bespoke row markup. The page header is the shared
 * `SurfaceHeader` and the search/status row the shared `FilterBar`, and the create/edit overlay is
 * the shared `Modal` (see `ProjectEditor.tsx`). The per-surface CSS that duplicated the list table,
 * the controls row, the header and the editor scrim is gone; what remains is the detail panel, the
 * Budget vs. Ist figures and the phase table, which are genuinely Projects-specific.
 *
 * THE PADLOCK (A24): every write on this surface is `manage_master_data`, so every write
 * affordance is ABSENT for an actor the engine would refuse (the Contacts idiom). `useCan` fails
 * open while `whoami` is unresolved: the engine's `ctxAction` gate is the one that decides.
 *
 * Money renders through the P11 `formatMoney` helper; a row carries integer Rappen, never a float
 * (P2). Dates render through `formatDate` (TT.MM.JJJJ). Status is glyph+label, never colour or
 * glyph alone (WCAG: the glyphs carry `aria-hidden`, the label is the accessible text).
 */
import { textHolds } from '../../../../src/core/search/fold.js';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { usePageParams } from '../../lib/addressState';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney, formatDate } from '../../i18n';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, useSkeletonHold } from '../../components/states';
import { Field } from '../../components/Field';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { useTableList, type TableColumn } from '../../components/TableList';
import { HeaderStrip } from '../../components/HeaderFilter/HeaderFilter';
import { Status, type StatusKind } from '../../components/Status';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { FilterBar } from '../../components/FilterBar';
import { OverflowMenu } from '../../components/OverflowMenu';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Tabs } from '../../components/Tabs';
import { IconButton } from '../../components/IconButton';
import { PageViewMenu } from '../../components/PageViewMenu';
import { DateField } from '../../components/DateField';
import { VOCABULARY, type VocabularyIcon } from '../../components/icons';
import { usePhone } from './usePhone';
import { usePref } from '../../lib/prefs';
import { formatMinutes, hoursBucket, hoursOf, parseEntries, type TimeEntry } from '../Time/model';
import { useSeatLabel } from '../Time/seatLabels';
import { ProjectLanes } from './ProjectLanes';
import { BudgetUse, type PlRow } from './BudgetUse';
import { useCan, CAP } from '../../lib/capabilities';
import { ConfirmDialog } from '../Accounts/ConfirmDialog';
import type { Err } from '../../lib/client';
// B03: the Projekterfolg panel and the Marge column ride the costing read model. The Costing
// directory is a component library (no route); its one consumer is this surface.
import { ProjectProfitability } from '../Costing';
import { OwnRecordFields } from '../Customization/OwnRecordFields';
import { ProjectEditor } from './ProjectEditor';
import { Modal } from '../../components/Modal';
import { useProjectSettings } from './projectSettings';
import {
  BILLING_METHODS,
  NEXT_STATUSES,
  idemKey,
  nestProjects,
  parseAmountToMinor,
} from './model';
import type { BillingMethod } from './model';
import type { BudgetActual, ContactOption, Phase, Project, ProjectStatus } from './model';

type DrawerState = { mode: 'create' } | { mode: 'edit'; project: Project } | null;

/** One list row: a project and whether it renders indented as a sub-project under its parent. */
type Row = { project: Project; isChild: boolean };

/**
 * The status tabs over the list (pick A). One definition of each count, shared with the lanes of the flow view:
 * a tab holds exactly one status, so "Aktiv" never counts the paused ones (STOP 3 B14). Pausiert shows while
 * a project is paused.
 */
type StatusTab = ProjectStatus | 'all';
const STATUS_TABS: readonly StatusTab[] = ['active', 'on_hold', 'draft', 'closed', 'all'];
export function inTab(status: ProjectStatus, tab: StatusTab): boolean {
  return tab === 'all' || status === tab;
}

const AddGlyph = VOCABULARY.add.glyph;

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export function Projects() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  // D239 pj-perm-projects: the project writes have their own right; the reopen another (pj-perm-reopen).
  const canManage = useCan(CAP.projectsManage);
  const canReopen = useCan(CAP.projectsReopen);
  const { settings: projectSettings, groups: projectGroups } = useProjectSettings(workspaceId);
  // D247: one hour and one cost figure per project. The budget standing counts open time by this setting; the list
  // and Projekterfolg are handed the same answer, so the row, the Budget block and Projekterfolg agree.
  const countsOpen = projectSettings.countsOpen;
  const [members, setMembers] = useState<{ userId: string; name: string }[]>([]);
  const [billingFilter, setBillingFilter] = useState<'' | BillingMethod>('');
  const [reopening, setReopening] = useState<Project | null>(null);
  // B03: the profitability layer gates on its own read (the revDSG pay-data gate); without it the
  // Marge column and the Projekterfolg panel are HIDDEN, never shown-then-rejected.
  const canCosting = useCan(CAP.costingRead);
  // UI pass 25.11.2026: the owner's pick A "Liste mit Zeile" (`list`) or option C "Fluss der Stunden" (`flow`).
  const [layout] = usePref<string>('projects.page_layout');
  const [columnsPref] = usePref<string>('projects.columns');
  const flow = layout === 'flow';
  const allColumns = columnsPref === 'all';
  const phone = usePhone();

  const [projects, setProjects] = useState<Project[]>([]);
  const [contacts, setContacts] = useState<ContactOption[]>([]);
  const [baseCurrency, setBaseCurrency] = useState('CHF');
  const [pl, setPl] = useState<Map<string, PlRow>>(new Map());

  const [loading, setLoading] = useState(true);
  // K-34: the table's own skeleton, never before 200ms and never for less than 300ms once shown.
  const showSkeleton = useSkeletonHold(loading);
  const [error, setError] = useState<Err | null>(null);
  const [denied, setDenied] = useState(false);

  const [search, setSearch] = useState('');
  const [tab, setTab] = useState<StatusTab>('active');
  const [openId, setOpenId] = useState<string | null>(null);
  const [drawer, setDrawer] = useState<DrawerState>(null);
  // `?project=` (a search hit) opens that project under its own state. Followed once, then used up.
  const [params, setParams] = usePageParams();
  const linked = params.get('project');
  /** The project the link named is not there. */
  const [gone, setGone] = useState(false);
  /** Takes the column filters away: a linked project must be in sight. */
  const clearColumns = useRef<() => void>(() => undefined);
  /** The link the list was read again for. */
  const readAgainFor = useRef<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Project | null>(null);
  const [rowError, setRowError] = useState<Err | null>(null);
  // What the last closing left to bill (the engine's own count and totals), until the next act on a project.
  const [leftToBill, setLeftToBill] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    setDenied(false);

    const [projectsResp, contactsResp, profileResp, plListResp, plClosedResp, membersResp] = await Promise.all([
      client.call('project_list', { workspaceId }),
      client.call('list_contacts', { workspaceId }),
      client.call('get_company_profile', { workspaceId }),
      // B03: budget use, hours, unbilled and margin per project. A denial or an absent verb simply leaves the
      // columns empty; the list itself never depends on the costing layer. Closed projects are asked for apart.
      client.call('costing_pl_list', { workspaceId, includeOpenTime: countsOpen }),
      client.call('costing_pl_list', { workspaceId, status: 'closed', includeOpenTime: countsOpen }),
      // D239 pj-proj-manager: the people a project may name as responsible; a denial leaves the picker empty.
      client.call('list_members', { workspaceId }),
    ]);
    setMembers(
      isErr(membersResp.body)
        ? []
        : asArray<{ userId?: string; displayName?: string; email?: string }>(membersResp.body.members)
            .filter((m) => typeof m.userId === 'string')
            .map((m) => ({ userId: m.userId as string, name: m.displayName ?? m.email ?? (m.userId as string) })),
    );

    if (isErr(projectsResp.body)) {
      if (projectsResp.body.error === 'permission_denied' || projectsResp.status === 403) setDenied(true);
      else setError(projectsResp.body);
      setLoading(false);
      return;
    }
    setProjects(asArray<Project>(projectsResp.body.projects));
    setContacts(
      isErr(contactsResp.body)
        ? []
        : asArray<{ id: string; name: string }>(contactsResp.body.contacts).map((c) => ({ id: c.id, name: c.name })),
    );
    if (!isErr(profileResp.body)) {
      const profile = profileResp.body.profile as { baseCurrency?: string | null } | undefined;
      if (profile?.baseCurrency != null && profile.baseCurrency !== '') setBaseCurrency(profile.baseCurrency);
    }
    const plRows = [plListResp, plClosedResp].flatMap((r) => (isErr(r.body) ? [] : asArray<PlRow>(r.body.projects)));
    setPl(new Map(plRows.filter((r) => typeof r.projectId === 'string').map((r) => [r.projectId, r])));
    setLoading(false);
  }, [client, workspaceId, countsOpen]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    // Without a list nothing can be said about the link: it waits for «Erneut versuchen».
    if (linked === null || loading || error !== null || denied || workspaceId === null) return;
    const project = projects.find((p) => p.id === linked);
    // It may be newer than the list: that is read once more before the project is called gone.
    if (project === undefined && readAgainFor.current !== linked) {
      readAgainFor.current = linked;
      void load();
      return;
    }
    readAgainFor.current = null;
    if (project !== undefined) {
      setSearch('');
      setBillingFilter('');
      clearColumns.current();
      setTab((now) => (inTab(project.status, now) ? now : project.status));
      setOpenId(project.id);
    }
    setGone(project === undefined);
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('project');
      return next;
    }, { replace: true });
  }, [linked, loading, error, denied, workspaceId, projects, setParams, load]);

  const contactName = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of contacts) map.set(c.id, c.name);
    return map;
  }, [contacts]);
  const memberName = useCallback((id: string | null | undefined) => (id == null ? '' : members.find((m) => m.userId === id)?.name ?? ''), [members]);

  const searched = useMemo(() => {
    return projects
      .filter((p) => billingFilter === '' || (p.billingMethod ?? 'hourly') === billingFilter)
      .filter((p) => [p.name, p.code, contactName.get(p.contactId) ?? ''].some((text) => textHolds(text, search)));
  }, [projects, search, billingFilter, contactName]);
  // D311: the shared list. It holds the rows of the open tab; the search and the billing facet are the page's own filter.
  const rows = useMemo<Row[]>(() => nestProjects(projects.filter((p) => inTab(p.status, tab))), [projects, tab]);
  const found = useMemo(() => new Set(searched.map((p) => p.id)), [searched]);
  const keep = useCallback(({ project }: Row) => found.has(project.id), [found]);
  const columns = useMemo<TableColumn<Row>[]>(() => {
    const clientOf = (project: Project) => (project.kind === 'internal' ? t('project.kind.internal') : contactName.get(project.contactId) ?? '');
    return [
      { key: 'code', header: t('project.col.number'), name: true, value: ({ project }) => project.code, render: ({ project }) => <span className="projects-code">{project.code}</span> },
      {
        key: 'name',
        header: t('project.col.project'),
        name: true,
        // Class j: Projekt is the list's one text column; every figure, date and status keeps its content width.
        fill: true,
        value: ({ project }) => project.name,
        render: ({ project, isChild }) => (
          <span className={`projects-name${isChild ? ' projects-name--child' : ''}`} title={project.name}>
            {project.name}
          </span>
        ),
      },
      {
        key: 'contact',
        header: t('project.col.client'),
        value: ({ project }) => clientOf(project),
        render: ({ project }) =>
          project.kind === 'internal' ? (
            <span className="projects-dim">{t('project.kind.internal')}</span>
          ) : (
            <span className="projects-contact" title={contactName.get(project.contactId) ?? undefined}>{clientOf(project)}</span>
          ),
      },
      {
        key: 'billing',
        header: t('project.col.billing'),
        kind: 'category',
        value: ({ project }) => t(`project.billing.${project.billingMethod ?? 'hourly'}`),
        render: ({ project }) => <span className="projects-dim">{t(`project.billing.${project.billingMethod ?? 'hourly'}`)}</span>,
      },
      // `projects.columns` says whether these two stand by default.
      { key: 'manager', header: t('project.col.manager'), hidden: !allColumns, value: ({ project }) => memberName(project.managerUserId) },
      {
        key: 'use',
        header: t('project.col.use'),
        kind: 'number',
        align: 'start',
        // In percent, as the cell says it.
        value: ({ project }) => {
          const bp = pl.get(project.id)?.budgetUsedBp;
          return bp === null || bp === undefined ? null : Math.round(bp / 100);
        },
        render: ({ project }) => {
          const r = pl.get(project.id);
          return r?.budgetUsedBp === null || r?.budgetUsedBp === undefined ? null : (
            <BudgetUse bp={r.budgetUsedBp} over={r.overBudget === true} label={r.overBudget === true ? t('project.budget.over') : t('project.col.use')} />
          );
        },
      },
      {
        key: 'hours',
        header: t('project.col.hours'),
        kind: 'number',
        // In hours; the cell says them as h:mm.
        value: ({ project }) => hoursOf(pl.get(project.id)?.timeMinutes),
        bucket: ({ project }) => hoursBucket(pl.get(project.id)?.timeMinutes),
        render: ({ project }) => {
          const minutes = pl.get(project.id)?.timeMinutes;
          return minutes === undefined ? null : formatMinutes(minutes);
        },
      },
      {
        key: 'unbilled',
        header: t('project.col.unbilled'),
        kind: 'amount',
        value: ({ project }) => {
          const v = pl.get(project.id)?.unbilledMinor;
          return v === undefined || v === 0 ? null : { minor: v, currency: baseCurrency };
        },
      },
      // B03: the computed Marge column, present only while the costing read is held.
      ...(canCosting
        ? [
            {
              key: 'margin',
              header: t('costing.list.margin'),
              kind: 'amount',
              value: ({ project }: Row) => {
                const marginMinor = pl.get(project.id)?.marginMinor;
                return project.kind === 'internal' || marginMinor === undefined ? null : { minor: marginMinor, currency: baseCurrency };
              },
            } satisfies TableColumn<Row>,
          ]
        : []),
      {
        key: 'term',
        header: t('project.col.term'),
        kind: 'date',
        hidden: !allColumns,
        value: ({ project }) => project.startsOn,
        render: ({ project }) =>
          project.startsOn === null ? null : (
            <span className="projects-dim">
              {formatDate(project.startsOn)} – {project.endsOn !== null ? formatDate(project.endsOn) : t('project.term.open')}
            </span>
          ),
      },
      { key: 'status', header: t('project.col.status'), kind: 'status', value: ({ project }) => t(`project.status.${project.status}`), render: ({ project }) => <ProjectStatusWord status={project.status} /> },
    ];
  }, [t, contactName, memberName, pl, baseCurrency, allColumns, canCosting]);
  const list = useTableList<Row>({ id: 'projects', columns, rows, rowKey: ({ project }) => project.id, loads: 'all', keep, configurable: !flow });
  // A child stays under its parent: a sort orders the roots and, under each, its children.
  const nested = useMemo(() => nestProjects(list.rows.map((r) => r.project), null), [list.rows]);
  const shownList = { ...list, rows: nested };
  clearColumns.current = list.view.clearAll;

  async function setStatus(project: Project, status: ProjectStatus) {
    setRowError(null);
    setLeftToBill(null);
    // D239 pj-perm-reopen: a closed project reopens through its own verb, with a reason.
    if (project.status === 'closed' && status === 'active') {
      setReopening(project);
      return;
    }
    const resp = await client.call('project_set_status', {
      workspaceId,
      projectId: project.id,
      status,
      idempotencyKey: idemKey('status'),
    });
    if (isErr(resp.body)) setRowError(resp.body);
    else {
      const left = (resp.body as { stillToBill?: { entryCount: number; minutes: number; openExpenses: number; totals?: { currency: string | null; totalRappen: number }[] } }).stillToBill;
      if (left !== undefined) {
        const what = [
          ...(left.entryCount > 0 ? [`${formatMinutes(left.minutes)} h`] : []),
          ...(left.totals ?? []).map((x) => formatMoney(x.totalRappen, x.currency ?? baseCurrency)),
          ...(left.openExpenses > 0 ? [t('project.stillToBillExpenses', { count: String(left.openExpenses) })] : []),
        ];
        setLeftToBill(`${project.code} ${project.name}: ${t('project.stillToBill', { what: what.join(', ') })}`);
      }
      void load();
    }
  }

  async function reopen(project: Project, reason: string) {
    setRowError(null);
    setLeftToBill(null);
    const resp = await client.call('project_reopen', { workspaceId, projectId: project.id, reason, idempotencyKey: idemKey('reopen') });
    setReopening(null);
    if (isErr(resp.body)) setRowError(resp.body);
    else void load();
  }

  async function duplicate(project: Project) {
    setRowError(null);
    const resp = await client.call('project_duplicate', { workspaceId, projectId: project.id, idempotencyKey: idemKey('dup') });
    if (isErr(resp.body)) {
      setRowError(resp.body);
      return;
    }
    const copy = (resp.body as unknown as { project?: { id: string } }).project;
    void load().then(() => {
      if (copy !== undefined) {
        setTab('all');
        setOpenId(copy.id);
      }
    });
  }

  async function removeProject(project: Project) {
    setRowError(null);
    setPendingDelete(null);
    const resp = await client.call('project_delete', {
      workspaceId,
      projectId: project.id,
      idempotencyKey: idemKey('del'),
    });
    if (isErr(resp.body)) {
      setRowError(resp.body);
      return;
    }
    if (openId === project.id) setOpenId(null);
    void load();
  }

  // The page gear (D220): the layout first ("Seite zeigen als"), then the list's own columns. `projects.columns` is no choice here:
  // it says what stands before the person arranged the list, and would seem dead after.
  const gear = <PageViewMenu keys={['projects.page_layout']} allHref="/my-settings?area=projects" />;

  // The header is the one block every state shares, so it is rendered once here and reused by the
  // early returns below rather than copy-pasted into each of them (SurfaceHeader, D118 B2).
  const header = (actions?: ReactNode, count?: { count: number; countOf?: number }) => (
    <SurfaceHeader
      title={t('project.route.title')}
      {...count}
      help={<SurfaceHelp surface="Projects" />}
      actions={actions}
    />
  );

  if (workspaceId === null) {
    return (
      <div className="projects">
        {header()}
        <NoWorkspaceState body={t('project.noWorkspaceHint')} />
      </div>
    );
  }

  if (showSkeleton) {
    return (
      <div className="projects">
        {header()}
        <DataTable list={shownList} loading skeletonRows={6} />
      </div>
    );
  }

  if (denied) {
    return (
      <div className="projects">
        {header()}
        <PermissionDenied />
      </div>
    );
  }

  if (error !== null) {
    return (
      <div className="projects">
        {header()}
        <ErrorBanner error={error} onRetry={() => void load()} context="read" />
      </div>
    );
  }

  const hasProjects = projects.length > 0;

  const headerActions = (
    <>
      {gear}
      {canManage && (
        // Creating a project is no posting act: an outline button with its plus, never the brass fill (STOP 3 B10).
        <button type="button" className="btn btn--secondary" onClick={() => setDrawer({ mode: 'create' })}>
          <AddGlyph size={16} aria-hidden="true" />
          {t('project.action.create')}
        </button>
      )}
    </>
  );

  const clearFilters = () => {
    setSearch('');
    setBillingFilter('');
    setTab('all');
    list.view.clearAll();
  };
  // The filtered-empty state offers the way back, never a create (K-33). DataTable renders it when
  // the filter hides every row.
  const emptyState = <EmptyState title={t('project.emptySearch')} filtered={{ onClear: clearFilters, clearLabel: t('project.clearSearch') }} />;

  // K-21: every other verb sits behind ONE overflow. Destructive LAST and `danger`, only ever offered on a
  // draft: the twin of the draft-only verb.
  const projectActions = (project: Project) => [
    { key: 'edit', label: t('project.action.edit'), onSelect: () => setDrawer({ mode: 'edit', project }) },
    { key: 'duplicate', label: t('project.action.duplicate'), onSelect: () => void duplicate(project) },
    ...(project.status === 'draft'
      ? [{ key: 'delete', label: t('project.action.delete'), onSelect: () => setPendingDelete(project), danger: true }]
      : []),
  ];

  const detailOf = (project: Project) => (
    <ProjectDetail
      key={project.id}
      workspaceId={workspaceId}
      project={project}
      contactName={project.kind === 'internal' ? t('project.kind.internal') : contactName.get(project.contactId)}
      managerName={memberName(project.managerUserId)}
      unbilledMinor={pl.get(project.id)?.unbilledMinor}
      baseCurrency={baseCurrency}
      canManage={canManage}
      canReopen={canReopen}
      phaseEstimates={projectSettings.phaseEstimates}
      countsOpen={countsOpen}
      canCosting={canCosting}
      onStatus={(status) => void setStatus(project, status)}
      onDuplicate={() => void duplicate(project)}
      onEdit={() => setDrawer({ mode: 'edit', project })}
      onDelete={() => setPendingDelete(project)}
      onClose={() => setOpenId(null)}
      onChanged={() => void load()}
    />
  );

  const count = (s: StatusTab) => searched.filter((p) => inTab(p.status, s)).length;

  return (
    <div className="projects">
      {header(headerActions, hasProjects ? (list.view.activeCount > 0 ? list.count : { count: projects.length }) : undefined)}

      {gone && <ErrorBanner message={t('project.gone')} />}
      {rowError !== null && <ErrorBanner error={rowError} />}
      {leftToBill !== null && (
        <Link className="projects-quiet-link" to="/time?tab=bill">
          <Status kind="warn" label={leftToBill} />
        </Link>
      )}

      {!hasProjects ? (
        <EmptyState
          title={t('project.empty')}
          {...(canManage ? { action: { label: t('project.action.create'), onClick: () => setDrawer({ mode: 'create' }) } } : {})}
        />
      ) : (
        <>
          <FilterBar
            searchValue={search}
            onSearchChange={setSearch}
            searchLabel={t('project.list.searchLabel')}
            searchPlaceholder={t('project.list.search')}
            onClear={clearFilters}
            clearLabel={t('project.clearSearch')}
            active={search.trim() !== '' || billingFilter !== ''}
            facets={[
              // D239 pj-list-facets: the billing method.
              {
                key: 'billing',
                label: t('project.list.billingFilter'),
                options: BILLING_METHODS.map((m) => ({ value: m, label: t(`project.billing.${m}`) })),
                value: billingFilter === '' ? null : billingFilter,
                onChange: (value) => setBillingFilter((value ?? '') as '' | BillingMethod),
              },
            ]}
          />

          {flow ? (
            <ProjectLanes
              projects={searched}
              pl={pl}
              contactName={(p) => (p.kind === 'internal' ? t('project.kind.internal') : contactName.get(p.contactId) ?? '')}
              openId={openId}
              onOpen={(id) => setOpenId(openId === id ? null : id)}
              detail={detailOf}
              baseCurrency={baseCurrency}
            />
          ) : (
            <Tabs
              label={t('project.tab.label')}
              activeId={tab}
              onChange={(id) => {
                setTab((STATUS_TABS as readonly string[]).includes(id) ? (id as StatusTab) : 'active');
                setOpenId(null);
              }}
              tabs={STATUS_TABS.filter((s) => s !== 'on_hold' || count(s) > 0 || tab === s).map((s) => ({ id: s, label: `${t(`project.tab.${s}`)} ${count(s)}` }))}
            >
              {phone ? (
                <>
                <HeaderStrip view={list.view} />
                <ProjectRows
                  rows={nested}
                  pl={pl}
                  baseCurrency={baseCurrency}
                  contactName={(p) => (p.kind === 'internal' ? t('project.kind.internal') : contactName.get(p.contactId) ?? '')}
                  openId={openId}
                  onOpen={(id) => setOpenId(openId === id ? null : id)}
                  detail={detailOf}
                  emptyState={emptyState}
                />
                </>
              ) : (
              <DataTable
                list={shownList}
                // A search or a facet that leaves nothing offers the way back under the heads.
                {...(list.view.activeCount === 0 ? { noMatch: emptyState } : {})}
                caption={t('project.list.aria')}
                emptyState={emptyState}
                rowLabel={({ project }) => `${project.code} ${project.name}`}
                rowActions={canManage ? ({ project }) => projectActions(project) : undefined}
                rowActionsLabel={({ project }) => t('project.list.rowActions', { name: project.name })}
                rowClassName={({ project, isChild }) => [isChild ? 'projects-row--child' : '', project.status === 'closed' ? 'projects-row--closed' : ''].filter(Boolean).join(' ') || undefined}
                expand={{
                  render: ({ project }) => detailOf(project),
                  label: ({ project }) => t('project.detail.open', { name: project.name }),
                  name: ({ project }) => project.name,
                  openKey: openId,
                  onOpenChange: setOpenId,
                }}
              />
              )}
            </Tabs>
          )}
        </>
      )}

      {drawer !== null && (
        <ProjectEditor
          workspaceId={workspaceId}
          mode={drawer.mode}
          project={drawer.mode === 'edit' ? drawer.project : undefined}
          contacts={contacts}
          parentOptions={projects.filter((p) => drawer.mode !== 'edit' || p.id !== drawer.project.id)}
          baseCurrency={baseCurrency}
          settings={projectSettings}
          groups={projectGroups}
          members={members}
          onClose={() => setDrawer(null)}
          onSaved={() => void load()}
        />
      )}

      {reopening !== null && <ReopenDialog project={reopening} onCancel={() => setReopening(null)} onConfirm={(reason) => void reopen(reopening, reason)} />}

      {pendingDelete !== null && (
        <ConfirmDialog
          message={t('project.confirm.delete')}
          confirmLabel={t('project.confirm.deleteConfirm')}
          cancelLabel={t('project.confirm.cancel')}
          onConfirm={() => void removeProject(pendingDelete)}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </div>
  );
}

/**
 * A project's state as the one `Status` word (K-22): a draft has nothing to act on yet, an active
 * project is under way, one on hold is out of play for now, and a closed one is done.
 */
const PROJECT_STATUS_KIND: Record<ProjectStatus, StatusKind> = {
  draft: 'neutral',
  active: 'pending',
  on_hold: 'inactive',
  closed: 'success',
};

function ProjectStatusWord({ status }: { status: ProjectStatus }) {
  const t = useT();
  return <Status kind={PROJECT_STATUS_KIND[status]} label={t(`project.status.${status}`)} />;
}

/** D239 pj-perm-reopen: the reason a closed project reopens, asked before the reopen. */
function ReopenDialog({ project, onCancel, onConfirm }: { project: Project; onCancel: () => void; onConfirm: (reason: string) => void }) {
  const t = useT();
  const [reason, setReason] = useState('');
  const formId = `reopen-${project.id}`;
  return (
    <Modal
      open
      onClose={onCancel}
      title={t('project.reopen.title', { name: project.name })}
      closeLabel={t('project.confirm.cancel')}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onCancel}>
            {t('project.confirm.cancel')}
          </button>
          <button type="submit" form={formId} className="btn btn--secondary" disabled={reason.trim() === ''}>
            {t('project.action.reopen')}
          </button>
        </>
      }
    >
      <form
        id={formId}
        onSubmit={(e) => {
          e.preventDefault();
          if (reason.trim() !== '') onConfirm(reason.trim());
        }}
      >
        <Field label={t('project.reopen.reason')}>
          <input className="field" type="text" value={reason} onChange={(e) => setReason(e.target.value)} required />
        </Field>
      </form>
    </Modal>
  );
}

interface ProjectDetailProps {
  workspaceId: string;
  project: Project;
  contactName: string | undefined;
  /** The responsible person's name, empty when none is named. */
  managerName?: string;
  /** The approved, unbilled hours at their value (`costing_pl_list`, base currency). */
  unbilledMinor?: number;
  baseCurrency?: string;
  canManage: boolean;
  /** D239 pj-perm-reopen: the reopen has its own right. */
  canReopen?: boolean;
  /** D239 pj-proj-package: show each phase's estimated hours. */
  phaseEstimates?: boolean;
  /** D247 `projects.budget_counts_open`: the one status slice every figure of the project reads. */
  countsOpen?: boolean;
  /** B03: whether the profitability layer renders at all (hidden without `costing.read`). */
  canCosting: boolean;
  onStatus: (status: ProjectStatus) => void;
  onDuplicate?: () => void;
  onEdit: () => void;
  onDelete: () => void;
  /** Closes the opened row (or the flow panel). */
  onClose?: () => void;
  onChanged: () => void;
}

/** The action word per target status, from the CURRENT status (resume vs activate, close vs reopen). */
function statusActionKey(from: ProjectStatus, to: ProjectStatus): string {
  if (to === 'active') return from === 'on_hold' ? 'project.action.resume' : from === 'closed' ? 'project.action.reopen' : 'project.action.activate';
  if (to === 'on_hold') return 'project.action.hold';
  return 'project.action.close';
}

function ProjectDetail({
  workspaceId,
  project,
  managerName,
  unbilledMinor,
  baseCurrency,
  canManage,
  canReopen = false,
  phaseEstimates = false,
  countsOpen = true,
  canCosting,
  onStatus,
  onDuplicate,
  onEdit,
  onDelete,
  onClose,
  onChanged,
}: ProjectDetailProps) {
  const t = useT();
  const client = useClient();
  const seatLabel = useSeatLabel();
  const [recent, setRecent] = useState<TimeEntry[]>([]);

  const [phases, setPhases] = useState<Phase[]>([]);
  const [standing, setStanding] = useState<BudgetActual | null>(null);
  const [phaseError, setPhaseError] = useState<Err | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [phaseName, setPhaseName] = useState('');
  const [phaseBudget, setPhaseBudget] = useState('');
  const [phaseMilestone, setPhaseMilestone] = useState('');

  const loadDetail = useCallback(async () => {
    const [getResp, baResp, timeResp] = await Promise.all([
      client.call('project_get', { workspaceId, projectId: project.id }),
      client.call('project_budget_actual', { workspaceId, projectId: project.id }),
      // PO12: the project's own time, from the record. A refused read leaves the block off.
      client.call('time_list', { workspaceId, projectId: project.id }),
    ]);
    if (!isErr(timeResp.body)) setRecent(parseEntries(timeResp.body)?.entries ?? []);
    if (!isErr(getResp.body)) {
      const p = getResp.body.project as Project & { phases?: Phase[] };
      setPhases(asArray<Phase>(p.phases));
    }
    setStanding(isErr(baResp.body) ? null : (baResp.body as unknown as BudgetActual));
  }, [client, workspaceId, project.id]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  async function addPhase() {
    setPhaseError(null);
    setWarning(null);
    const budgetMinor = phaseBudget.trim() === '' ? 0 : parseAmountToMinor(phaseBudget);
    if (budgetMinor === null) {
      setPhaseError({ ok: false, error: 'invalid_input' } as unknown as Err);
      return;
    }
    const resp = await client.call('project_phase_add', {
      workspaceId,
      projectId: project.id,
      name: phaseName.trim(),
      budgetMinor,
      sort: phases.length + 1,
      ...(phaseMilestone !== '' ? { milestoneOn: phaseMilestone } : {}),
      idempotencyKey: idemKey('phase'),
    });
    if (isErr(resp.body)) {
      setPhaseError(resp.body);
      return;
    }
    const warnings = asArray<string>(resp.body.warnings);
    if (warnings.includes('phase_budgets_exceed_project')) setWarning(t('project.warning.phase_budgets'));
    setAdding(false);
    setPhaseName('');
    setPhaseBudget('');
    setPhaseMilestone('');
    void loadDetail();
    onChanged();
  }

  // D239 pj-proj-phase-edit: delete a phase, or move it one place up or down.
  async function deletePhase(phase: Phase) {
    setPhaseError(null);
    const resp = await client.call('project_phase_delete', { workspaceId, phaseId: phase.id, idempotencyKey: idemKey('phase-del') });
    if (isErr(resp.body)) setPhaseError(resp.body);
    else {
      void loadDetail();
      onChanged();
    }
  }

  async function movePhase(index: number, by: -1 | 1) {
    const next = [...phases];
    const target = index + by;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target] as Phase, next[index] as Phase];
    setPhaseError(null);
    const resp = await client.call('project_phase_reorder', {
      workspaceId,
      projectId: project.id,
      phaseIds: next.map((p) => p.id),
      idempotencyKey: idemKey('phase-order'),
    });
    if (isErr(resp.body)) setPhaseError(resp.body);
    else void loadDetail();
  }

  async function markDone(phase: Phase) {
    setPhaseError(null);
    const resp = await client.call('project_phase_done', {
      workspaceId,
      phaseId: phase.id,
      idempotencyKey: idemKey('done'),
    });
    if (isErr(resp.body)) setPhaseError(resp.body);
    else {
      void loadDetail();
      onChanged();
    }
  }

  const pct =
    standing !== null && standing.budgetMinor > 0
      ? Math.min(100, Math.round((standing.actualCostMinor / standing.budgetMinor) * 100))
      : standing !== null && standing.budgetHours > 0
        ? Math.min(100, Math.round((standing.actualHours / standing.budgetHours) * 100))
        : 0;
  const hasBudget = standing !== null && (standing.budgetMinor > 0 || standing.budgetHours > 0);
  const hm = (hours: number) => formatMinutes(Math.round(hours * 60));
  // Phasen (round 2 #11): Geschätzt when a phase carries hours or the setting is on, Geleistet from the budget standing.
  const showEstimate = phaseEstimates || phases.some((ph) => ph.budgetHours > 0);
  const phaseActual = (phaseId: string) => {
    const row = standing?.phases?.find((x) => x.phaseId === phaseId);
    return row === undefined ? '' : hm(row.actualHours);
  };
  const billing = project.billingMethod ?? 'hourly';
  const writable = canManage && project.status !== 'closed';

  // The row's own acts as icons, their words on hover (rule 7, STOP 3 B9). The vocabulary has no pause or lock glyph,
  // so each act names itself on the nearest vocabulary glyph.
  const statusIcon = (to: ProjectStatus): VocabularyIcon => (to === 'on_hold' ? 'hide' : to === 'closed' ? 'done' : project.status === 'closed' ? 'restore' : 'show');

  // The read-only facts sit on the open line's first row (STOP 3 B7): the Kunde is the row it opens under, so it is
  // not repeated, and Phasen and Zeit take the width.
  const facts: { key: string; label: string; value: ReactNode }[] = [
    { key: 'billing', label: t('project.col.billing'), value: t(`project.billing.${billing}`) },
    ...(billing === 'fixed' && project.fixedFeeMinor != null ? [{ key: 'fee', label: t('project.facts.fee'), value: <span className="t-money">{formatMoney(project.fixedFeeMinor, project.currency)}</span> }] : []),
    ...(project.startsOn !== null ? [{ key: 'start', label: t('project.facts.start'), value: formatDate(project.startsOn) }] : []),
    ...(project.endsOn !== null ? [{ key: 'end', label: t('project.facts.end'), value: formatDate(project.endsOn) }] : []),
    ...(managerName !== undefined && managerName !== '' ? [{ key: 'manager', label: t('project.col.manager'), value: managerName }] : []),
    ...(project.customerReference != null && project.customerReference !== '' ? [{ key: 'ref', label: t('project.facts.reference'), value: project.customerReference }] : []),
  ];

  // Pick A: the project opens under its row. The acts and the facts on the first row, then two tracks: budget,
  // phases and its time in the one shrinkable track, Projekterfolg and the unbilled hours beside it (STOP 3 B1, B2).
  // PO12: the project's own time, newest first. Class j: Notiz is the one text column.
  const recentColumns: DataTableColumn<TimeEntry>[] = [
    { key: 'date', header: t('time.col.date'), render: (e) => <span className="projects-dim">{formatDate(e.workDay)}</span> },
    { key: 'user', header: t('time.col.user'), render: (e) => seatLabel(e.userId).label },
    { key: 'notes', header: t('time.col.notes'), fill: true, render: (e) => <span className="projects-time-note" title={e.notes ?? undefined}>{e.notes ?? ''}</span> },
    { key: 'duration', header: t('time.col.duration'), numeric: true, render: (e) => (e.minutes === null ? '' : formatMinutes(e.minutes)) },
    { key: 'status', header: t('time.col.status'), render: (e) => <span className="projects-dim">{t(`time.status.${e.status}`)}</span> },
  ];

  return (
    <div className="projects-detail">
      <div className="projects-detail-head">
        <div className="projects-detail-actions">
          {canManage &&
            NEXT_STATUSES[project.status]
              // D239 pj-perm-reopen: the reopen is offered only to who holds its right.
              .filter((to) => !(project.status === 'closed' && to === 'active') || canReopen)
              .map((to) => (
                <IconButton key={to} icon={statusIcon(to)} name={t(statusActionKey(project.status, to))} context={project.name} small onClick={() => onStatus(to)} />
              ))}
          {canManage && <IconButton icon="edit" name={t('project.action.edit')} context={project.name} small onClick={onEdit} />}
          {canManage && onDuplicate !== undefined && <IconButton icon="copy" name={t('project.action.duplicate')} context={project.name} small onClick={onDuplicate} />}
          {canManage && project.status === 'draft' && (
            <OverflowMenu
              quiet
              label={t('project.list.rowActions', { name: project.name })}
              items={[{ key: 'delete', label: t('project.action.delete'), onSelect: onDelete, danger: true }]}
            />
          )}
        </div>
        <dl className="projects-facts">
          {facts.map((f) => (
            <div key={f.key}>
              <dt>{f.label}</dt>
              <dd>{f.value}</dd>
            </div>
          ))}
        </dl>
        {onClose !== undefined && <IconButton icon="close" name={t('project.detail.close')} context={project.name} small onClick={onClose} />}
      </div>

      {!canManage && <p className="projects-readonly">{t('project.readonly')}</p>}

      <div className="projects-detail-grid">
        <div className="projects-detail-mid">
          <OwnRecordFields workspaceId={workspaceId} entityKind="project" entityId={project.id} />
          {standing !== null && (
            <div className="projects-budget-panel">
              <h3>{t('project.budget.title')}</h3>
              {hasBudget && (
                <div className="projects-budget-bar" role="img" aria-label={t('project.budget.barLabel', { pct })}>
                  <div className="projects-budget-bar-fill" style={{ transform: `scaleX(${pct / 100})` }} />
                </div>
              )}
              <dl className="projects-budget-figures">
                <div>
                  <dt>{t('project.budget.budget')}</dt>
                  <dd className="projects-num t-money">{standing.budgetMinor > 0 ? formatMoney(standing.budgetMinor, standing.currency) : t('project.budget.none')}</dd>
                </div>
                <div>
                  <dt>{t('project.budget.actual')}</dt>
                  <dd className="projects-num t-money">{formatMoney(standing.actualCostMinor, standing.currency)}</dd>
                </div>
                {standing.budgetMinor > 0 && (
                  <div>
                    <dt>{t('project.budget.remaining')}</dt>
                    <dd className="projects-num t-money">{formatMoney(standing.remainingMinor, standing.currency)}</dd>
                  </div>
                )}
                <div>
                  <dt>{t('project.budget.hours')}</dt>
                  <dd className="projects-num t-num">
                    {standing.budgetHours > 0 ? t('project.budget.hoursOf', { actual: hm(standing.actualHours), budget: hm(standing.budgetHours) }) : hm(standing.actualHours)}
                  </dd>
                </div>
              </dl>
              {standing.overBudget && (
                <p className="projects-over" role="status">
                  <Status kind="warn" label={t('project.budget.over')} />
                </p>
              )}
            </div>
          )}

          {warning !== null && (
            <p className="projects-warning" role="status">
              <Status kind="warn" label={warning} />
            </p>
          )}
          {phaseError !== null && <ErrorBanner error={phaseError} />}

          <div className="projects-phases">
            <div className="projects-phases-head">
              <h3>{t('project.phase.title')}</h3>
              {writable && !adding && <IconButton icon="add" name={t('project.phase.add')} context={project.name} small onClick={() => setAdding(true)} />}
            </div>

            {phases.length === 0 && !adding ? (
              <p className="projects-phases-empty">{t('project.phase.empty')}</p>
            ) : (
              <table className="projects-phase-table">
                <thead>
                  <tr>
                    <th scope="col">{t('project.phase.name')}</th>
                    <th scope="col" className="projects-num">
                      {t('project.phase.budget')}
                    </th>
                    {showEstimate && (
                      <th scope="col" className="projects-num">
                        {t('project.phase.estimate')}
                      </th>
                    )}
                    <th scope="col" className="projects-num">
                      {t('project.phase.actual')}
                    </th>
                    <th scope="col">{t('project.phase.stand')}</th>
                    {writable && (
                      <th scope="col">
                        <span className="visually-hidden">{t('project.phase.order')}</span>
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {phases.map((phase, index) => (
                    <tr key={phase.id}>
                      <td className="projects-phase-name" title={phase.name}>
                        {phase.name}
                      </td>
                      <td className="projects-num t-money">{phase.budgetMinor > 0 ? formatMoney(phase.budgetMinor, project.currency) : ''}</td>
                      {showEstimate && <td className="projects-num t-num" title={t('project.phase.estimate')}>{phase.budgetHours > 0 ? hm(phase.budgetHours) : ''}</td>}
                      <td className="projects-num t-num" title={t('project.phase.actual')}>{phaseActual(phase.id)}</td>
                      <td className="projects-phase-stand">
                        {phase.doneAt !== null ? (
                          <Status kind="success" label={t('project.phase.doneOn', { date: formatDate(phase.doneAt) })} />
                        ) : (
                          <>
                            {phase.milestoneOn !== null && (
                              <span className="projects-dim" title={t('project.phase.milestone')}>
                                {formatDate(phase.milestoneOn)}
                              </span>
                            )}
                            {writable && (
                              <IconButton icon="done" name={t('project.phase.markDone', { name: phase.name })} context={project.name} small onClick={() => void markDone(phase)} />
                            )}
                          </>
                        )}
                      </td>
                      {writable && (
                        <td className="projects-phase-tools">
                          {/* DESIGN.md: moving has no glyph in the vocabulary and a delete lives under Mehr. */}
                          <OverflowMenu
                            quiet
                            label={t('project.phase.actions', { name: phase.name })}
                            items={[
                              ...(index > 0 ? [{ key: 'up', label: t('project.phase.up'), onSelect: () => void movePhase(index, -1) }] : []),
                              ...(index < phases.length - 1 ? [{ key: 'down', label: t('project.phase.down'), onSelect: () => void movePhase(index, 1) }] : []),
                              { key: 'delete', label: t('project.phase.delete'), onSelect: () => void deletePhase(phase), danger: true },
                            ]}
                          />
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {adding && (
              <form
                className="projects-phase-form form-line"
                onSubmit={(e) => {
                  e.preventDefault();
                  void addPhase();
                }}
              >
                <Field label={t('project.phase.name')} size="name">
                  <input className="field" type="text" value={phaseName} onChange={(e) => setPhaseName(e.target.value)} required />
                </Field>
                <Field label={t('project.phase.budget')} size="amount">
                  <input className="field" type="text" inputMode="decimal" value={phaseBudget} onChange={(e) => setPhaseBudget(e.target.value)} />
                </Field>
                <Field label={t('project.phase.milestone')} size="date">
                  <DateField value={phaseMilestone === '' ? null : phaseMilestone} onChange={(iso) => setPhaseMilestone(iso ?? '')} ariaLabel={t('project.phase.milestone')} />
                </Field>
                <div className="projects-phase-form-actions">
                  <button type="button" className="btn btn--secondary btn--sm" onClick={() => setAdding(false)}>
                    {t('project.phase.cancel')}
                  </button>
                  <button type="submit" className="btn btn--secondary btn--sm">
                    {t('project.phase.save')}
                  </button>
                </div>
              </form>
            )}
          </div>

          {/* PO12: the project's own time, newest first, and the way to all of it. */}
          {recent.length > 0 && (
            <div className="projects-time">
              <div className="projects-phases-head">
                <h3>{t('project.time.title')}</h3>
                <Link className="projects-quiet-link" to="/time">
                  {t('project.time.all', { count: String(recent.length) })}
                </Link>
              </div>
              <DataTable
                columns={recentColumns}
                rows={[...recent].sort((a, b) => b.workDay.localeCompare(a.workDay)).slice(0, 5)}
                rowKey={(e) => e.id}
                caption={t('project.time.title')}
              />
            </div>
          )}
        </div>

        <div className="projects-detail-side">
          {/* B03: the Projekterfolg layer, its own A24 gate (US-B03.6), the rest of the page intact. Closed
              projects stay reportable (US-B03.5). Its budget card stays off: the budget shows once (D2). */}
          {canCosting && <ProjectProfitability workspaceId={workspaceId} projectId={project.id} budget={false} includeOpenTime={countsOpen} />}
          {unbilledMinor !== undefined && unbilledMinor > 0 && (
            <div className="projects-unbilled">
              <div className="projects-phases-head">
                <h3>{t('project.unbilled.title')}</h3>
                {/* Billing is reached from here, not posted here: glyph and ink, never the brass (STOP 3 B10). */}
                <Link className="projects-quiet-link" to="/time?tab=bill">
                  <OpenGlyph size={16} aria-hidden="true" />
                  {t('project.unbilled.bill')}
                </Link>
              </div>
              <span className="t-money">{formatMoney(unbilledMinor, baseCurrency ?? project.currency)}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

const OpenGlyph = VOCABULARY.open.glyph;

/**
 * The phone's list (below 768px): a two-line row per project, the name and the unbilled value on the first line,
 * "Nr · Kunde · Status" on the second, never a squeezed desktop table (STOP 3 B3). A tap opens the project below.
 */
function ProjectRows({
  rows,
  pl,
  baseCurrency,
  contactName,
  openId,
  onOpen,
  detail,
  emptyState,
}: {
  rows: readonly Row[];
  pl: ReadonlyMap<string, PlRow>;
  baseCurrency: string;
  contactName: (project: Project) => string;
  openId: string | null;
  onOpen: (projectId: string) => void;
  detail: (project: Project) => ReactNode;
  emptyState: ReactNode;
}) {
  const t = useT();
  if (rows.length === 0) return <>{emptyState}</>;
  return (
    <ul className="pz-rows" aria-label={t('project.list.aria')}>
      {rows.map(({ project, isChild }) => {
        const unbilled = pl.get(project.id)?.unbilledMinor;
        const open = openId === project.id;
        return (
          <li key={project.id} className={`pz-row${isChild ? ' pz-row--child' : ''}`}>
            <button type="button" className="pz-row__button" aria-expanded={open} onClick={() => onOpen(project.id)}>
              <span className="pz-row__title">{project.name}</span>
              <span className="pz-row__figure t-money">{unbilled !== undefined && unbilled !== 0 ? formatMoney(unbilled, baseCurrency) : ''}</span>
              <span className="pz-row__meta">
                {[project.code, contactName(project), t(`project.status.${project.status}`)].filter((x) => x !== '').join(' · ')}
              </span>
            </button>
            {open && <div className="pz-row__detail">{detail(project)}</div>}
          </li>
        );
      })}
    </ul>
  );
}
