/**
 * H00, Fixed Assets -> Categories (`/asset-categories`): the master surface where a workspace's
 * depreciation and GL-account defaults live, so creating an asset (H01) becomes "pick category,
 * enter name, date and cost".
 *
 * A dense list (code, name, method, life, residual, active badge, row menu) plus a right-hand drawer
 * for create/edit. The account pickers are restricted to the correct A01 account types (asset for
 * cost, asset-or-liability contra for accumulated depreciation, expense for the depreciation charge),
 * so a nonsense default cannot be chosen in the first place; the engine re-checks and is the real
 * gate. Status is glyph + label, never colour alone (WCAG 2.2 AA). No new colour token (design-canon).
 *
 * D241 (area 11, rows an-cat-studio, an-cat-rate, an-cat-property-kind, an-ch-saldo): the drawer also shows and
 * edits the category's degressive rate (its assets inherit it; a declining category must name one), whether its
 * assets are movable or immovable for the VAT correction, the Saldosteuersatz of the activity they serve, and the
 * ESTV Merkblatt class with its maximum rate. Rates are typed as a percent and sent in basis points.
 *
 * THE PERMISSION GATE HERE IS A CONVENIENCE (the standing Studio rule): `whoami` is the one source,
 * it fails open, and the engine is the real gate. Write controls disable behind `manage_master_data`;
 * a click that slips through still surfaces the engine's own `permission_denied`.
 */
import { VOCABULARY } from '../../components/icons';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, UNREADABLE_ANSWER, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { Select } from '../../components/Select';
import { Field } from '../../components/Field';
import { useWorkspaceId } from '../../app/workspace';
import { formatMoney, useT } from '../../i18n';
import { EmptyState, ErrorBanner, NoWorkspaceState, isRightRefusal } from '../../components/states';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { FilterBar } from '../../components/FilterBar';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { DataTable } from '../../components/DataTable';
import { TableGear, useTableList, type TableColumn } from '../../components/TableList';
import type { OverflowMenuItem } from '../../components/OverflowMenu';
import { Status } from '../../components/Status';
import { usePhone } from './usePhone';
import { DetailDrawer } from '../../components/DetailDrawer';
import { useKept, useKeptForm } from '../../lib/useKeptForm';
import { Modal } from '../../components/Modal';
import './FixedAssets.css';
import { ASSET_SETTINGS_HREF } from './assetSettings';
import { takesRate, useMethodChoices, withStored } from './storedValue';
import { AssetSetupSwitch, AssetsRefused, useBackToAnlagen } from './AnlagenPage';

const AddGlyph = VOCABULARY.add.glyph;

/** A fresh key per write, so a retry after a transport failure is a retry and not a second write. */
const newKey = () => crypto.randomUUID();

/** The archive confirm is a consequential question: held as a value so the role travels to the shared
 * Modal as a prop, never as a literal attribute the modal-role guard would read on a component. */
const ALERT_DIALOG = 'alertdialog' as const;

export interface Category {
  id: string;
  code: string;
  name: string;
  description: string | null;
  depreciationMethod: string;
  usefulLifeMonths: number | null;
  residualValuePct: number;
  residualValueRappen: number | null;
  glAssetAccountId: string;
  glAccumDeprAccountId: string;
  glDeprExpenseAccountId: string;
  defaultCostCenterId: string | null;
  active: boolean;
  /** D241: the degressive rate p.a. on the book value, in bp; null when the category names none. */
  decliningRateBp: number | null;
  vatPropertyKind: string | null;
  saldoRateBp: number | null;
  estvClass: string | null;
  taxMaxRateBp: number | null;
}

interface Account {
  id: string;
  number: string;
  name: string;
  type: string;
  archived: boolean;
}
interface CostCenter {
  id: string;
  code: string;
  name: string;
  archived: boolean;
}

function parseCategories(body: unknown): Category[] | null {
  const rows = (body as { categories?: unknown })?.categories;
  if (!Array.isArray(rows)) return null;
  const out: Category[] = [];
  for (const raw of rows) {
    if (raw === null || typeof raw !== 'object') return null;
    const c = raw as Record<string, unknown>;
    if (typeof c.id !== 'string' || typeof c.code !== 'string' || typeof c.name !== 'string') return null;
    out.push({
      id: c.id,
      code: c.code,
      name: c.name,
      description: typeof c.description === 'string' ? c.description : null,
      depreciationMethod: typeof c.depreciationMethod === 'string' ? c.depreciationMethod : 'straight_line',
      usefulLifeMonths: typeof c.usefulLifeMonths === 'number' ? c.usefulLifeMonths : null,
      residualValuePct: typeof c.residualValuePct === 'number' ? c.residualValuePct : 0,
      residualValueRappen: typeof c.residualValueRappen === 'number' ? c.residualValueRappen : null,
      glAssetAccountId: typeof c.glAssetAccountId === 'string' ? c.glAssetAccountId : '',
      glAccumDeprAccountId: typeof c.glAccumDeprAccountId === 'string' ? c.glAccumDeprAccountId : '',
      glDeprExpenseAccountId: typeof c.glDeprExpenseAccountId === 'string' ? c.glDeprExpenseAccountId : '',
      defaultCostCenterId: typeof c.defaultCostCenterId === 'string' ? c.defaultCostCenterId : null,
      active: c.active === true,
      decliningRateBp: typeof c.decliningRateBp === 'number' ? c.decliningRateBp : null,
      vatPropertyKind: typeof c.vatPropertyKind === 'string' ? c.vatPropertyKind : null,
      saldoRateBp: typeof c.saldoRateBp === 'number' ? c.saldoRateBp : null,
      estvClass: typeof c.estvClass === 'string' ? c.estvClass : null,
      taxMaxRateBp: typeof c.taxMaxRateBp === 'number' ? c.taxMaxRateBp : null,
    });
  }
  return out;
}

function parseAccounts(body: unknown): Account[] {
  const rows = (body as { accounts?: unknown })?.accounts;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({
      id: String(r.id ?? ''),
      number: String(r.number ?? ''),
      name: String(r.name ?? ''),
      type: String(r.type ?? ''),
      archived: r.archived === true,
    }))
    .filter((a) => a.id !== '');
}

function parseCostCenters(body: unknown): CostCenter[] {
  const rows = (body as { costCenters?: unknown })?.costCenters;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({ id: String(r.id ?? ''), code: String(r.code ?? ''), name: String(r.name ?? ''), archived: r.archived === true }))
    .filter((c) => c.id !== '');
}

interface Draft {
  code: string;
  name: string;
  depreciationMethod: string;
  usefulLifeMonths: string;
  residualValuePct: string;
  /** A fixed residual in CHF; the form shows it on a category that has one, where it wins over the percentage. */
  residualMajor: string;
  glAssetAccountId: string;
  glAccumDeprAccountId: string;
  glDeprExpenseAccountId: string;
  defaultCostCenterId: string;
  decliningRatePct: string;
  vatPropertyKind: string;
  saldoRatePct: string;
  estvClass: string;
  taxMaxRatePct: string;
}

/** A rate in bp as the percent a person types (4000 -> "40"), and back. */
const pctOf = (bp: number | null): string => (bp === null ? '' : String(bp / 100));
const bpOf = (pct: string): number | null => (pct.trim() === '' ? null : Math.round(Number(pct.trim()) * 100));

/** True while a declining category names no positive rate (an-meth-declining-rate starts at the category). */
export function categoryRateMissing(d: { depreciationMethod: string; decliningRatePct: string }): boolean {
  return d.depreciationMethod === 'declining_balance' && !(Number(d.decliningRatePct) > 0);
}

const EMPTY_DRAFT: Draft = {
  code: '',
  name: '',
  depreciationMethod: 'straight_line',
  usefulLifeMonths: '',
  residualValuePct: '',
  residualMajor: '',
  glAssetAccountId: '',
  glAccumDeprAccountId: '',
  glDeprExpenseAccountId: '',
  defaultCostCenterId: '',
  decliningRatePct: '',
  vatPropertyKind: '',
  saldoRatePct: '',
  estvClass: '',
  taxMaxRatePct: '',
};

function draftFrom(c: Category): Draft {
  return {
    code: c.code,
    name: c.name,
    depreciationMethod: c.depreciationMethod,
    usefulLifeMonths: c.usefulLifeMonths === null ? '' : String(c.usefulLifeMonths),
    residualValuePct: c.residualValuePct === 0 ? '' : String(c.residualValuePct),
    residualMajor: c.residualValueRappen === null ? '' : (c.residualValueRappen / 100).toFixed(2),
    glAssetAccountId: c.glAssetAccountId,
    glAccumDeprAccountId: c.glAccumDeprAccountId,
    glDeprExpenseAccountId: c.glDeprExpenseAccountId,
    defaultCostCenterId: c.defaultCostCenterId ?? '',
    decliningRatePct: pctOf(c.decliningRateBp),
    vatPropertyKind: c.vatPropertyKind ?? '',
    saldoRatePct: pctOf(c.saldoRateBp),
    estvClass: c.estvClass ?? '',
    taxMaxRatePct: pctOf(c.taxMaxRateBp),
  };
}

/** Every engine field of the draft, null where empty. One mapping for create and edit. */
function engineFields(d: Draft): Record<string, unknown> {
  const life = d.usefulLifeMonths.trim();
  const pct = d.residualValuePct.trim();
  return {
    name: d.name.trim(),
    depreciationMethod: d.depreciationMethod,
    usefulLifeMonths: d.depreciationMethod === 'none' || life === '' ? null : Number(life),
    residualValuePct: pct === '' ? null : Number(pct),
    residualValueRappen: bpOf(d.residualMajor),
    glAssetAccountId: d.glAssetAccountId,
    glAccumDeprAccountId: d.glAccumDeprAccountId,
    glDeprExpenseAccountId: d.glDeprExpenseAccountId,
    defaultCostCenterId: d.defaultCostCenterId === '' ? null : d.defaultCostCenterId,
    decliningRateBp: takesRate(d.depreciationMethod) ? bpOf(d.decliningRatePct) : null,
    vatPropertyKind: d.vatPropertyKind === '' ? null : d.vatPropertyKind,
    saldoRateBp: bpOf(d.saldoRatePct),
    estvClass: d.estvClass.trim() === '' ? null : d.estvClass.trim(),
    taxMaxRateBp: bpOf(d.taxMaxRatePct),
  };
}

/** The `asset_category_update` patch: only what the person changed, null where they cleared it. */
export function categoryPatch(d: Draft, before: Draft): Record<string, unknown> {
  const was = engineFields(before);
  return Object.fromEntries(Object.entries(engineFields(d)).filter(([key, value]) => value !== was[key]));
}

export function AssetCategories() {
  const t = useT();
  const back = useBackToAnlagen();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();

  const [categories, setCategories] = useState<Category[]>([]);
  const [search, setSearch] = useState('');
  const needle = search.trim().toLowerCase();
  const keep = useCallback((r: Category) => needle === '' || `${r.code} ${r.name}`.toLowerCase().includes(needle), [needle]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [costCenters, setCostCenters] = useState<CostCenter[]>([]);
  const [showArchived, setShowArchived] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<Err | null>(null);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [drawer, setDrawer] = useState<'closed' | 'create' | string>('closed');
  const kept = useKeptForm(workspaceId, 'assets.category.new', { onAct: () => setWriteError(null) });
  const [newDraft, setNewDraft] = useKept<Draft>(kept, 'draft', EMPTY_DRAFT);
  const [editDraft, setEditDraft] = useState<Draft>(EMPTY_DRAFT);
  const creating = drawer === 'create';
  const draft = creating ? newDraft : editDraft;
  const setDraft = creating ? setNewDraft : setEditDraft;
  /** The category as it was read when its drawer opened. */
  const [editBefore, setBefore] = useState<Draft>(EMPTY_DRAFT);
  const before = creating ? EMPTY_DRAFT : editBefore;
  const methods = useMethodChoices(workspaceId);
  const [archiving, setArchiving] = useState<Category | null>(null);

  const canWrite = can(CAP.manageMasterData);

  /** A picker over accounts or cost centres: the live choices, plus the stored one under its own name. */
  const recordField = (key: 'glAssetAccountId' | 'glAccumDeprAccountId' | 'glDeprExpenseAccountId' | 'defaultCostCenterId', id: string, label: string, none: string, types: readonly string[] | null) => {
    const rows = types === null ? costCenters.map((c) => ({ ...c, number: c.code, type: '' })) : accounts;
    const nameOf = (value: string) => {
      const row = rows.find((r) => r.id === value);
      return row === undefined ? t('assets.form.stored.unlisted') : `${row.number} ${row.name}`;
    };
    const chosen = rows.find((r) => r.id === draft[key]);
    const info = chosen?.archived === true ? t('assets.status.archived') : chosen !== undefined && types !== null && !types.includes(chosen.type) ? t('errors.invalid_account_type') : undefined;
    return (
      <Field label={label} id={id} {...(info === undefined ? {} : { info })}>
        <Select
          id={id}
          value={draft[key]}
          onChange={(value) => setDraft({ ...draft, [key]: value })}
          options={withStored(
            [
              { value: '', label: none },
              ...rows.filter((r) => !r.archived && (types === null || types.includes(r.type))).map((r) => ({ value: r.id, label: `${r.number} ${r.name}` })),
            ],
            [before[key], draft[key]],
            nameOf,
          )}
          ariaLabel={label}
        />
      </Field>
    );
  };
  const methodOff = methods.reason(draft.depreciationMethod);

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(null);
    const [listed, accts, ccs] = await Promise.all([
      client.call('asset_category_list', { workspaceId, ...(showArchived ? {} : { active: true }) }),
      client.call('list_accounts', { workspaceId, includeArchived: true }),
      client.call('list_cost_centers', { workspaceId, includeArchived: true }),
    ]);
    if (isErr(listed.body)) {
      setFailed(listed.body);
      setLoading(false);
      return;
    }
    const parsed = parseCategories(listed.body);
    if (parsed === null) {
      setFailed(UNREADABLE_ANSWER);
      setLoading(false);
      return;
    }
    setCategories(parsed);
    if (!isErr(accts.body)) setAccounts(parseAccounts(accts.body));
    if (!isErr(ccs.body)) setCostCenters(parseCostCenters(ccs.body));
    setLoading(false);
  }, [client, workspaceId, showArchived]);

  useEffect(() => {
    void load();
  }, [load]);

  const write = useCallback(
    async (action: string, input: Record<string, unknown>): Promise<boolean> => {
      if (workspaceId === null) return false;
      setWriteError(null);
      const response = await client.call(action, { workspaceId, ...input });
      if (isErr(response.body)) {
        setWriteError(response.body);
        return false;
      }
      await load();
      return true;
    },
    [client, workspaceId, load],
  );

  const openCreate = () => {
    setWriteError(null);
    setDrawer('create');
  };
  const openEdit = (c: Category) => {
    setWriteError(null);
    setEditDraft(draftFrom(c));
    setBefore(draftFrom(c));
    setDrawer(c.id);
  };
  const closeDrawer = () => setDrawer('closed');

  const submit = useCallback(async () => {
    let ok = false;
    if (drawer === 'create') {
      // A create names only what is set.
      const set = Object.fromEntries(Object.entries(engineFields(draft)).filter(([, v]) => v !== null));
      ok = await write('asset_category_create', { idempotencyKey: kept.key(), code: draft.code.trim(), ...set });
    } else {
      const patch = categoryPatch(draft, before);
      ok = Object.keys(patch).length === 0 || (await write('asset_category_update', { categoryId: drawer, patch, idempotencyKey: newKey() }));
    }
    if (ok) closeDrawer();
  }, [write, draft, before, drawer, kept]);

  const confirmArchive = useCallback(async () => {
    if (archiving === null) return;
    const ok = await write('asset_category_archive', { categoryId: archiving.id, idempotencyKey: newKey() });
    if (ok) setArchiving(null);
  }, [write, archiving]);

  const residualLabel = (c: Category): string => {
    if (c.residualValueRappen !== null) return formatMoney(c.residualValueRappen, 'CHF');
    if (c.residualValuePct === 0) return '-';
    return `${(c.residualValuePct / 100).toFixed(c.residualValuePct % 100 === 0 ? 0 : 2)} %`;
  };

  const phone = usePhone();
  const accountNumber = (id: string): string => accounts.find((a) => a.id === id)?.number ?? '';
  // STOP 3 (35): a column no row fills is reserved room (D214), so Satz and Restwert show only while a row uses them.
  const anyRate = categories.some((c) => c.decliningRateBp !== null);
  const anyResidual = categories.some((c) => residualLabel(c) !== '-' && residualLabel(c) !== '');
  const everyColumn = useMemo<TableColumn<Category>[]>(() => ([
    { key: 'code', header: t('assets.categories.col.code'), name: true, render: (c) => <span className="fa-code">{c.code}</span> },
    {
      key: 'name',
      header: t('assets.categories.col.name'),
      name: true,
      fill: true,
      render: (c) => (
        <>
          <span className="fa-lead" title={c.name}>
            {c.name}
          </span>
          {/* In use is the rule, so only what is not says so. */}
          {!c.active && <span className="fa-state"> <Status kind="inactive" label={t('assets.categories.archived')} /></span>}
        </>
      ),
    },
    // STOP 3 (33): the account pair is what a category is for in the books.
    { key: 'account', header: t('assets.categories.col.account'), kind: 'category', value: (c) => accountNumber(c.glAssetAccountId), render: (c) => <span className="fa-code">{accountNumber(c.glAssetAccountId)}</span> },
    { key: 'accumAccount', header: t('assets.categories.col.accumAccount'), kind: 'category', value: (c) => accountNumber(c.glAccumDeprAccountId), render: (c) => <span className="fa-code">{accountNumber(c.glAccumDeprAccountId)}</span> },
    { key: 'method', header: t('assets.categories.col.method'), kind: 'category', value: (c) => t(`assets.method.${c.depreciationMethod}`), render: (c) => t(`assets.method.${c.depreciationMethod}`) },
    {
      key: 'life',
      header: t('assets.categories.col.life'),
      kind: 'number',
      value: (c) => c.usefulLifeMonths,
      render: (c) => (c.usefulLifeMonths === null ? '-' : c.usefulLifeMonths),
    },
    {
      key: 'rate',
      header: t('assets.categories.col.rate'),
      kind: 'number',
      value: (c) => (c.decliningRateBp === null ? null : c.decliningRateBp / 100),
      render: (c) => (c.decliningRateBp === null ? '-' : `${c.decliningRateBp / 100} %`),
    },
    // Franc amounts and percents stand in one column, so it has a funnel and no sort.
    { key: 'residual', header: t('assets.categories.col.residual'), kind: 'category', align: 'end', sortable: false, value: (c) => (residualLabel(c) === '-' ? null : residualLabel(c)), render: (c) => residualLabel(c) },
  ] as TableColumn<Category>[]).filter((col) => (col.key !== 'rate' || anyRate) && (col.key !== 'residual' || anyResidual)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [t, accounts, anyRate, anyResidual],
  );
  // A phone row is the name, its rate and its code; the rest stands with its words in the opened category.
  const columns = useMemo(() => (phone ? everyColumn.filter((col) => ['name', 'code', 'rate'].includes(col.key)) : everyColumn), [phone, everyColumn]);
  const list = useTableList<Category>({ id: 'asset-categories', columns, rows: categories, rowKey: (c) => c.id, loads: 'all', keep });

  // K-21: the row opens the category's edit drawer; archiving sits behind the one quiet overflow.
  const categoryActions = (c: Category): OverflowMenuItem[] =>
    c.active && canWrite
      ? [
          {
            key: 'archive',
            label: t('assets.categories.archive'),
            onSelect: () => {
              setWriteError(null);
              setArchiving(c);
            },
            danger: true,
          },
        ]
      : [];

  if (workspaceId === null) return <NoWorkspaceState body={t('assets.categories.noWorkspace')} />;
  if (failed !== null && isRightRefusal(failed)) return <AssetsRefused title={t('assets.setup.title')} aside={<AssetSetupSwitch page="categories" />} back={back} error={failed} />;

  return (
    <div className="fa">
      <SurfaceHeader
        title={t('assets.setup.title')}
        titleAside={<AssetSetupSwitch page="categories" />}
        back={back}
        help={<SurfaceHelp surface="FixedAssets" />}
        {...(loading || failed !== null ? {} : list.count)}
        actions={
          <>
            <TableGear allHref={ASSET_SETTINGS_HREF} />
            <button type="button" className="btn btn--secondary" onClick={openCreate} disabled={!canWrite}>
              <AddGlyph size={16} aria-hidden="true" />
              {t('assets.categories.new')}
            </button>
          </>
        }
      />

      <FilterBar
        searchValue={search}
        onSearchChange={setSearch}
        searchLabel={t('assets.categories.search')}
        searchPlaceholder={t('assets.categories.search')}
        facets={[
          {
            key: 'archived',
            label: t('assets.categories.showArchived'),
            options: [{ value: '1', label: t('assets.categories.showArchived') }],
            value: showArchived ? '1' : null,
            onChange: (value) => setShowArchived(value !== null),
          },
        ]}
      />

      {failed !== null ? (
        <ErrorBanner error={failed} context="read" message={t('assets.categories.error.transport')} onRetry={() => void load()} />
      ) : (
        <DataTable
          list={list}
          caption={t('assets.categories.title')}
          loading={loading}
          rowClassName={(c) => (c.active ? undefined : 'fa-row-archived')}
          {...(canWrite
            ? {
                onRowClick: openEdit,
                rowLabel: (c: Category) => t('assets.categories.rowOpen', { code: c.code, name: c.name }),
              }
            : phone
              ? {
                  // Without the right to edit there is no form to open, so the row opens its facts.
                  expand: {
                    label: (c: Category) => t('assets.categories.rowOpen', { code: c.code, name: c.name }),
                    render: (c: Category) => (
                      <dl className="fa-run-facts">
                        {everyColumn
                          .filter((col) => !columns.includes(col))
                          .map((col) => (
                            <div key={col.key} className="fa-run-fact">
                              <dt>{col.header}</dt>
                              <dd>{col.render?.(c)}</dd>
                            </div>
                          ))}
                      </dl>
                    ),
                  },
                }
              : {})}
          rowActions={categoryActions}
          rowActionsLabel={(c) => t('assets.categories.rowActionsFor', { code: c.code })}
          emptyState={
            <EmptyState
              title={t('assets.categories.empty.title')}
              hint={t('assets.categories.empty.hint')}
              action={canWrite ? { label: t('assets.categories.empty.cta'), onClick: openCreate } : undefined}
            />
          }
        />
      )}

      <DetailDrawer
        open={drawer !== 'closed'}
        onClose={closeDrawer}
        title={drawer === 'create' ? t('assets.categories.form.createTitle') : t('assets.categories.form.editTitle')}
        closeLabel={t('assets.common.close')}
        {...(creating ? { kept } : {})}
        footer={
          <>
            <button type="button" className="btn btn--ghost" onClick={closeDrawer}>
              {t('assets.categories.cancel')}
            </button>
            <button type="button" className="btn btn--secondary" onClick={() => void submit()} disabled={!canWrite || categoryRateMissing(draft)}>
              {t('assets.categories.save')}
            </button>
          </>
        }
      >
        {writeError && <ErrorBanner error={writeError} />}
        <Field label={t('assets.categories.field.code')} id="fa-code">
          <input className="field"
              id="fa-code"
              value={draft.code}
              maxLength={20}
              disabled={drawer !== 'create'}
              onChange={(e) => setDraft({ ...draft, code: e.target.value })}
            />
        </Field>
          <Field label={t('assets.categories.field.name')} id="fa-name">
            <input className="field" id="fa-name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </Field>
          <Field label={t('assets.categories.field.method')} id="fa-method" {...(methodOff === undefined ? {} : { info: methodOff })}>
            <Select
              id="fa-method"
              value={draft.depreciationMethod}
              onChange={(value) => setDraft({ ...draft, depreciationMethod: value })}
              options={methods.options([before.depreciationMethod, draft.depreciationMethod])}
              ariaLabel={t('assets.categories.field.method')}
            />
          </Field>
          {draft.depreciationMethod !== 'none' && (
            <Field label={t('assets.categories.field.life')} id="fa-life">
              <input className="field"
                id="fa-life"
                type="number"
                min={1}
                value={draft.usefulLifeMonths}
                onChange={(e) => setDraft({ ...draft, usefulLifeMonths: e.target.value })}
              />
            </Field>
          )}
          {takesRate(draft.depreciationMethod) && (
            <Field
              label={t('assets.form.field.decliningRate')}
              id="fa-cat-rate"
              size="code"
              error={categoryRateMissing(draft) ? t('assets.form.error.rateMissing') : undefined}
            >
              <input
                className="field"
                id="fa-cat-rate"
                type="number"
                min={0}
                step="any"
                value={draft.decliningRatePct}
                onChange={(e) => setDraft({ ...draft, decliningRatePct: e.target.value })}
              />
            </Field>
          )}
          {(before.residualMajor !== '' || (creating && kept.stands('residual', draft.residualMajor !== ''))) && (
            <Field label={t('assets.form.field.residual')} id="fa-residual-chf" size="amount">
              <input
                className="field"
                id="fa-residual-chf"
                type="number"
                min={0}
                step="0.01"
                value={draft.residualMajor}
                onChange={(e) => setDraft({ ...draft, residualMajor: e.target.value })}
              />
            </Field>
          )}
          {(draft.residualMajor === '' || (creating ? kept.stands('residualPct', draft.residualValuePct !== '') : draft.residualValuePct !== before.residualValuePct)) && (
            <Field
              label={t('assets.categories.field.residualPct')}
              id="fa-residual"
              info={t('assets.categories.field.residualHint')}
            >
              <input className="field"
                id="fa-residual"
                type="number"
                min={0}
                max={10000}
                value={draft.residualValuePct}
                onChange={(e) => setDraft({ ...draft, residualValuePct: e.target.value })}
              />
            </Field>
          )}
          {recordField('glAssetAccountId', 'fa-asset', t('assets.categories.field.assetAccount'), t('assets.categories.field.choose'), ['asset'])}
          {recordField('glAccumDeprAccountId', 'fa-accum', t('assets.categories.field.accumAccount'), t('assets.categories.field.choose'), ['asset', 'liability'])}
          {recordField('glDeprExpenseAccountId', 'fa-expense', t('assets.categories.field.expenseAccount'), t('assets.categories.field.choose'), ['expense'])}
          {recordField('defaultCostCenterId', 'fa-cc', t('assets.categories.field.costCenter'), t('assets.categories.field.none'), null)}
          <h3 className="fa-drawer-subtitle">{t('assets.categories.group.tax')}</h3>
          <Field label={t('assets.form.field.propertyKind')} id="fa-cat-kind">
            <Select
              id="fa-cat-kind"
              value={draft.vatPropertyKind}
              onChange={(value) => setDraft({ ...draft, vatPropertyKind: value })}
              options={[
                { value: '', label: t('assets.categories.field.none') },
                { value: 'movable', label: t('assets.propertyKind.movable') },
                { value: 'immovable', label: t('assets.propertyKind.immovable') },
              ]}
              ariaLabel={t('assets.form.field.propertyKind')}
            />
          </Field>
          <Field label={t('assets.categories.field.saldoRate')} id="fa-cat-saldo" size="code">
            <input
              className="field"
              id="fa-cat-saldo"
              type="number"
              min={0}
              step="any"
              value={draft.saldoRatePct}
              onChange={(e) => setDraft({ ...draft, saldoRatePct: e.target.value })}
            />
          </Field>
          <Field label={t('assets.categories.field.estvClass')} id="fa-cat-estv" size="short">
            <input className="field" id="fa-cat-estv" maxLength={40} value={draft.estvClass} onChange={(e) => setDraft({ ...draft, estvClass: e.target.value })} />
          </Field>
          <Field label={t('assets.categories.field.taxMaxRate')} id="fa-cat-taxmax" size="code">
            <input
              className="field"
              id="fa-cat-taxmax"
              type="number"
              min={0}
              step="any"
              value={draft.taxMaxRatePct}
              onChange={(e) => setDraft({ ...draft, taxMaxRatePct: e.target.value })}
            />
          </Field>
      </DetailDrawer>

      <Modal
        open={archiving !== null}
        role={ALERT_DIALOG}
        onClose={() => setArchiving(null)}
        title={t('assets.categories.archive')}
        closeLabel={t('assets.common.close')}
        footer={
          <>
            <button type="button" className="btn btn--ghost" onClick={() => setArchiving(null)}>
              {t('assets.categories.cancel')}
            </button>
            <button type="button" className="btn btn--danger" onClick={() => void confirmArchive()}>
              {t('assets.categories.archive')}
            </button>
          </>
        }
      >
        {archiving !== null && <p>{t('assets.categories.confirmArchive', { code: archiving.code })}</p>}
        {writeError && <ErrorBanner error={writeError} />}
      </Modal>
    </div>
  );
}
