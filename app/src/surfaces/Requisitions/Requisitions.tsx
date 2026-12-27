/**
 * I00, Einkauf -> Anforderungen (`/requisitions`): the internal-demand document that opens the
 * procure-to-pay chain. A dense list (number, status glyph + label, requester, needed-by, urgency,
 * estimated total) plus a right-hand drawer for create and edit and a detail drawer carrying the approval
 * timeline, the lifecycle actions (submit, approve, reject, return, cancel, close) and the
 * convert-to-PO wizard.
 *
 * D236 Einkauf (REQ) adds three tabs over one surface (layout A, a list with a row detail): the requisitions
 * (with the G00 saved views, ek-list-views), "Meine Freigaben" (ek-req-inbox: the approvals the person may
 * decide, the same read Pendenzen shows) and "Nachbestellen" (ek-need-list, `Reorder.tsx`). A draft or a
 * returned request opens again in the form (ek-req-edit), the form carries project, requester, currency and
 * the unit per line (ek-req-fields), a conversion names its order by number with a link (ek-req-po-link),
 * the conversion can order every line from its own supplier in one step (ek-req-split), and every refusal
 * has words (ek-list-errors, `requisitions.errors.*`). `?tab=reorder|inbox` and `?requisition=<id>` deep-link.
 *
 * NO money path: a requisition posts nothing and emits no outward artifact; the estimated costs are
 * operational estimates. THE PERMISSION GATE HERE IS A CONVENIENCE (the standing Studio rule): the
 * write controls disable behind `manage_master_data`, and the engine is the real gate. Status is glyph
 * + label, never colour alone (WCAG 2.2 AA). No new colour token (design-canon).
 *
 * ## BUILT ON THE SHARED UI PRIMITIVES (D118 B2, 2026-08-23)
 *
 * The requisition list is the shared `DataTable`, row-click driving the detail drawer; the page header is the
 * shared `SurfaceHeader`, both overlays the shared `DetailDrawer`. Round 2 (D137): the states are Status
 * words; the open requisition is the current-row pill (K-24); Ablehnen and Stornieren ride the drawer foot's
 * overflow (K-08); the inputs are the shared `.field` (K-15); dates read TT.MM.JJJJ (K-38); a failed read
 * says so (K-35).
 */
import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { usePageParams } from '../../lib/addressState';
import { useClient } from '../../lib/client-context';
import { useKept, useKeptForm } from '../../lib/useKeptForm';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { formatMoney, useT } from '../../i18n';
import { DateField } from '../../components/DateField';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied } from '../../components/states';
import { refusalText } from '../../components/states/refusalText';
import { DataTable } from '../../components/DataTable';
import { useTableList, type TableColumn } from '../../components/TableList';
import { SignedAmount } from '../../components/SignedAmount';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { Segmented } from '../../components/Segmented';
import { Tabs } from '../../components/Tabs';
import { IconButton } from '../../components/IconButton';
import { useMemberNames, ActorLabel } from '../../lib/useMemberNames';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { FilterBar } from '../../components/FilterBar';
import { DetailDrawer } from '../../components/DetailDrawer';
import { OrderAdviceHead, useOrderAdvice } from '../Purchasing/OrderAdvice';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Provenance } from '../../components/Provenance';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { Status, type StatusKind } from '../../components/Status';
import { formatCalendar } from '../../lib/format';
import { optionalReason } from '../../lib/useAskReason';
import { SavedViewPicker, type SavedViewDto } from '../Customization/SavedViewPicker';
import { EntityOwnFields } from '../Customization/EntityOwnFields';
import { Reorder } from './Reorder';
import { Rfq } from './Rfq';
import { purchaseOrderHref } from '../../lib/addresses';
import { PageViewMenu } from '../../components/PageViewMenu';
import { REQ_LIST_COLUMNS } from '../../../../src/core/customization/prefDefs/purchasing.js';
import { unitWord } from '../Items/page/itemFields';
import './Requisitions.css';

// The estimate currencies a requisition offers, the same as the order it becomes (Purchasing.tsx); the engine takes any
// code and the order converts it at its rate (`test/style/studio-mirrors-engine-enums.test.mjs`, NOT_A_MIRROR).
const CURRENCIES = ['CHF', 'EUR', 'USD', 'GBP'] as const;
// D236 (slice REQVAT): the code kinds a purchase line may carry, the engine's `PURCHASE_LINE_TAX_KINDS` without
// `none`, which the picker offers as its own choice (the Purchasing.tsx mirror).
const PURCHASE_TAX_KINDS: ReadonlySet<string> = new Set(['input', 'reverse_charge', 'import', 'exempt']);

/** A requisition's state as the one `Status` word (K-22), by what it asks of the reader. */
const STATUS_KIND: Record<string, StatusKind> = {
  draft: 'neutral',
  pending_approval: 'warn',
  approved: 'success',
  rejected: 'danger',
  partially_converted: 'pending',
  converted: 'success',
  cancelled: 'inactive',
  closed: 'inactive',
};

const URGENCIES = ['normal', 'high', 'critical'] as const;
type Urgency = (typeof URGENCIES)[number];

const TABS = ['list', 'inbox', 'reorder', 'rfq'] as const;
type Tab = (typeof TABS)[number];

/** A fresh key per write, so a retry after a transport failure is a retry and not a second write. */
const newKey = () => crypto.randomUUID();
/** K-71: the shared `formatMoney`, in the requisition's own currency (CHF when it carries none). */
const money = (rappen: number, currency = 'CHF'): string => formatMoney(rappen, currency);
/** An amount nobody knows says so: never 0.00. */
const moneyOr = (missing: string, rappen: number | null, currency?: string): string => (rappen === null ? missing : money(rappen, currency));
/** Milli-units are the engine quantity scale (1000 = one whole unit); the UI works in units. */
const MILLI = 1000;

interface Line {
  id: string;
  lineNo: number;
  itemId: string | null;
  description: string;
  qtyMilli: number;
  uom: string | null;
  /** Null while nobody has a price for the line; 0 is a free sample. */
  estimatedUnitCostRappen: number | null;
  estimatedTotalRappen: number | null;
  /** What the line will order (D02 7b): 10 pieces needed are 1 Palette of 144. Null on a line that orders as it reads. */
  order: { orderQty: number; purchaseQty: number | null; purchaseUnit: string | null; purchaseFactor: number | null } | null;
  preferredSupplierId: string | null;
  convertedQtyMilli: number;
  openQtyMilli: number;
  /** D236 (slice REQVAT): the VAT code the ordered line carries, a purchase code or `none`; null = the order decides. */
  taxCode: string | null;
}
interface ApprovalEvent {
  id: string;
  decision: string;
  comment: string | null;
  createdAt: string;
  actorId: string | null;
}
interface Conversion {
  id: string;
  purchaseOrderId: string;
  purchaseOrderNumber: string | null;
  purchaseOrderStatus: string | null;
}
interface Requisition {
  id: string;
  number: string;
  status: string;
  requesterId: string;
  neededBy: string;
  urgency: string;
  description: string | null;
  currency: string;
  costCenterId: string | null;
  projectId: string | null;
  totalEstimatedRappen: number | null;
  lines: Line[];
  approvalEvents: ApprovalEvent[];
  conversions: Conversion[];
}
interface NamedRow {
  id: string;
  label: string;
}
interface PendingTask {
  taskId: string;
  requisitionId: string;
  number: string;
  requesterId: string;
  neededBy: string;
  urgency: string;
  totalEstimatedRappen: number | null;
  currency: string;
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}
function num(v: unknown): number {
  return typeof v === 'number' ? v : 0;
}
const numOrNull = (v: unknown): number | null => (typeof v === 'number' ? v : null);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

function parseSummaries(body: unknown): Requisition[] | null {
  const rows = (body as { requisitions?: unknown })?.requisitions;
  if (!Array.isArray(rows)) return null;
  const out: Requisition[] = [];
  for (const raw of rows) {
    if (raw === null || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    if (typeof r.id !== 'string' || typeof r.number !== 'string') return null;
    out.push({
      id: r.id,
      number: r.number,
      status: str(r.status, 'draft'),
      requesterId: str(r.requesterId),
      neededBy: str(r.neededBy),
      urgency: str(r.urgency, 'normal'),
      description: typeof r.description === 'string' ? r.description : null,
      currency: str(r.currency, 'CHF'),
      costCenterId: strOrNull(r.costCenterId),
      projectId: strOrNull(r.projectId),
      totalEstimatedRappen: numOrNull(r.totalEstimatedRappen),
      lines: [],
      approvalEvents: [],
      conversions: [],
    });
  }
  return out;
}

function parseOrder(raw: unknown): Line['order'] {
  if (raw === null || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  return {
    orderQty: num(o.orderQty),
    purchaseQty: typeof o.purchaseQty === 'number' ? o.purchaseQty : null,
    purchaseUnit: strOrNull(o.purchaseUnit),
    purchaseFactor: typeof o.purchaseFactor === 'number' ? o.purchaseFactor : null,
  };
}

/** Need and order in one cell: `10 Stück → 1 Palette (144)`; only the need where the order is the same. `unit`: the line's own, else the item's. */
function needAndOrder(l: Line, unit: string): string {
  const need = `${l.qtyMilli / MILLI} ${unit}`.trim();
  if (l.order === null) return need;
  const { orderQty, purchaseQty, purchaseUnit, purchaseFactor } = l.order;
  if (purchaseUnit === null) return orderQty === l.qtyMilli / MILLI ? need : `${need} → ${orderQty}`;
  const order = `${purchaseQty} ${purchaseUnit} (${purchaseFactor})`;
  return need === `${purchaseQty} ${purchaseUnit}` ? order : `${need} → ${order}`;
}

function parseLine(raw: unknown): Line | null {
  if (raw === null || typeof raw !== 'object') return null;
  const l = raw as Record<string, unknown>;
  if (typeof l.id !== 'string') return null;
  return {
    id: l.id,
    lineNo: num(l.lineNo),
    itemId: typeof l.itemId === 'string' ? l.itemId : null,
    description: str(l.description),
    qtyMilli: num(l.qtyMilli),
    uom: strOrNull(l.uom),
    estimatedUnitCostRappen: numOrNull(l.estimatedUnitCostRappen),
    estimatedTotalRappen: numOrNull(l.estimatedTotalRappen),
    order: parseOrder(l.order),
    preferredSupplierId: typeof l.preferredSupplierId === 'string' ? l.preferredSupplierId : null,
    convertedQtyMilli: num(l.convertedQtyMilli),
    openQtyMilli: num(l.openQtyMilli),
    taxCode: strOrNull(l.taxCode),
  };
}

function parseDetail(body: unknown): Requisition | null {
  const r = (body as { requisition?: unknown })?.requisition;
  if (r === null || typeof r !== 'object') return null;
  const summary = parseSummaries({ requisitions: [r] });
  if (summary === null || summary.length === 0) return null;
  const rec = r as Record<string, unknown>;
  const lines = Array.isArray(rec.lines) ? rec.lines.map(parseLine).filter((l): l is Line => l !== null) : [];
  const events = Array.isArray(rec.approvalEvents)
    ? rec.approvalEvents
        .filter((e): e is Record<string, unknown> => e !== null && typeof e === 'object')
        .map((e) => ({
          id: str(e.id),
          decision: str(e.decision),
          comment: typeof e.comment === 'string' ? e.comment : null,
          createdAt: str(e.createdAt),
          actorId: typeof e.actorId === 'string' ? e.actorId : null,
        }))
    : [];
  const conversions = Array.isArray(rec.conversions)
    ? rec.conversions
        .filter((c): c is Record<string, unknown> => c !== null && typeof c === 'object')
        .map((c) => ({
          id: str(c.id),
          purchaseOrderId: str(c.purchaseOrderId),
          purchaseOrderNumber: strOrNull(c.purchaseOrderNumber),
          purchaseOrderStatus: strOrNull(c.purchaseOrderStatus),
        }))
    : [];
  return { ...summary[0], lines, approvalEvents: events, conversions };
}

function parseNamed(body: unknown, key: string, label: (r: Record<string, unknown>) => string): NamedRow[] {
  const rows = (body as Record<string, unknown>)?.[key];
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({ id: str(r.id), label: label(r) }))
    .filter((r) => r.id !== '');
}

function parseTasks(body: unknown): PendingTask[] {
  const rows = (body as { tasks?: unknown })?.tasks;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object' && typeof (r as Record<string, unknown>).requisitionId === 'string')
    .map((r) => ({
      taskId: str(r.taskId),
      requisitionId: r.requisitionId as string,
      number: str(r.number),
      requesterId: str(r.requesterId),
      neededBy: str(r.neededBy),
      urgency: str(r.urgency, 'normal'),
      totalEstimatedRappen: numOrNull(r.totalEstimatedRappen),
      currency: str(r.currency, 'CHF'),
    }));
}

interface DraftLine {
  /** The stored line this row was read from: it keeps the size of its unit. Absent on a new row, which is sent as `null`. */
  id?: string;
  itemId: string;
  description: string;
  qty: string;
  uom: string;
  unitCost: string;
  supplierId: string;
  /** D236 (slice REQVAT): '' = not chosen (the order decides), `none` = keine MWST, else a purchase code. */
  taxCode: string;
}
const EMPTY_LINE: DraftLine = { itemId: '', description: '', qty: '', uom: '', unitCost: '', supplierId: '', taxCode: '' };
interface Draft {
  /** ek-req-edit: the draft being corrected, or null for a new request. */
  id: string | null;
  neededBy: string;
  urgency: Urgency;
  description: string;
  costCenterId: string;
  projectId: string;
  requesterId: string;
  currency: string;
  lines: DraftLine[];
}
const EMPTY_DRAFT: Draft = {
  id: null,
  neededBy: '',
  urgency: 'normal',
  description: '',
  costCenterId: '',
  projectId: '',
  requesterId: '',
  currency: 'CHF',
  lines: [{ ...EMPTY_LINE }],
};

/** A draft from a stored request, so a draft or a returned one opens again in the form. */
function draftOf(r: Requisition): Draft {
  return {
    id: r.id,
    neededBy: r.neededBy,
    urgency: (URGENCIES as readonly string[]).includes(r.urgency) ? (r.urgency as Urgency) : 'normal',
    description: r.description ?? '',
    costCenterId: r.costCenterId ?? '',
    projectId: r.projectId ?? '',
    requesterId: r.requesterId,
    currency: r.currency,
    lines:
      r.lines.length === 0
        ? [{ ...EMPTY_LINE }]
        : r.lines.map((l) => ({
            id: l.id,
            itemId: l.itemId ?? '',
            description: l.description,
            qty: String(l.qtyMilli / MILLI),
            uom: l.uom ?? '',
            unitCost: l.estimatedUnitCostRappen === null ? '' : (l.estimatedUnitCostRappen / 100).toFixed(2),
            supplierId: l.preferredSupplierId ?? '',
            taxCode: l.taxCode ?? '',
          })),
  };
}

/** `embedded`: a tab of the Einkauf page, which carries the title, the help and the gear (UI pass 25.11.2026). */
export function Requisitions({ embedded = false }: { embedded?: boolean } = {}) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const memberNames = useMemberNames();
  const [params, setParams] = usePageParams();
  const navigate = useNavigate();
  const [rows, setRows] = useState<Requisition[]>([]);
  const [items, setItems] = useState<NamedRow[]>([]);
  const [itemUnits, setItemUnits] = useState<ReadonlyMap<string, string | null>>(new Map());
  /** A quantity without a unit of its own counts in the item's main unit. */
  const unitOf = (l: Line): string => l.uom ?? unitWord(t, l.itemId === null ? null : itemUnits.get(l.itemId));
  const [vendors, setVendors] = useState<NamedRow[]>([]);
  const [costCenters, setCostCenters] = useState<NamedRow[]>([]);
  const [projects, setProjects] = useState<NamedRow[]>([]);
  const [members, setMembers] = useState<NamedRow[]>([]);
  const [views, setViews] = useState<SavedViewDto[]>([]);
  const [savedViewId, setSavedViewId] = useState<string | null>(null);
  const [tasks, setTasks] = useState<PendingTask[]>([]);
  const [showAll, setShowAll] = useState(true);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [drawer, setDrawer] = useState<'closed' | 'create'>('closed');
  // Only the new request is kept; a stored draft being corrected starts from its own values.
  const kept = useKeptForm(workspaceId, 'requisitions.new', { onAct: () => setWriteError(null) });
  const [newDraft, setNewDraft] = useKept<Draft>(kept, 'draft', EMPTY_DRAFT);
  const [editDraft, setEditDraft] = useState<Draft | null>(null);
  const draft = editDraft ?? newDraft;
  const setDraft = useCallback(
    (next: Draft | ((d: Draft) => Draft)) => {
      if (editDraft === null) setNewDraft(next);
      else setEditDraft((d) => (d === null || typeof next !== 'function' ? (next as Draft) : next(d)));
    },
    [editDraft, setNewDraft],
  );
  const [detail, setDetail] = useState<Requisition | null>(null);
  const advice = useOrderAdvice(workspaceId, detail !== null && detail.neededBy !== '' && detail.lines.some((l) => l.openQtyMilli > 0) ? { requisitionId: detail.id } : null, { fresh: detail });
  const [decisionText, setDecisionText] = useState('');
  const [converting, setConverting] = useState(false);
  const [convertQty, setConvertQty] = useState<Record<string, string>>({});
  const [convertSupplier, setConvertSupplier] = useState('');
  const [convertAs, setConvertAs] = useState<'draft' | 'sent'>('draft');
  const [convertSplit, setConvertSplit] = useState<'one' | 'each'>('one');
  // D236 (slice REQVAT): the purchase VAT codes for the line picker, and at conversion the code the person sets
  // per line the engine refused `tax_code_required` (sent as `taxCodes`).
  const [vatCodes, setVatCodes] = useState<NamedRow[]>([]);
  const [convertTax, setConvertTax] = useState<Record<string, string>>({});
  const [taxAsked, setTaxAsked] = useState<string[]>([]);
  // D236 ek-rfq-*: the Anfragen tab exists only while `purchasing.alternatives` is on (off by default).
  const [alternativesOn, setAlternativesOn] = useState(false);

  const canWrite = can(CAP.manageMasterData);
  const tabParam = params.get('tab');
  const wanted: Tab = (TABS as readonly string[]).includes(tabParam ?? '') ? (tabParam as Tab) : 'list';
  const tab: Tab = wanted === 'rfq' && !alternativesOn ? 'list' : wanted;
  const setTab = (next: string) => {
    const p = new URLSearchParams(params);
    if (next === 'list') p.delete('tab');
    else p.set('tab', next);
    setParams(p, { replace: true });
  };

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(false);
    setDenied(false);
    const [listed, its, vends, ccs, projs, mems, saved, pending, alternatives, codes] = await Promise.all([
      client.call('requisition_list', { workspaceId, ...(savedViewId === null ? {} : { savedViewId }) }),
      client.call('list_items', { workspaceId }),
      client.call('list_contacts', { workspaceId, partyRole: 'vendor' }),
      client.call('list_cost_centers', { workspaceId }),
      client.call('project_list', { workspaceId }),
      client.call('list_members', { workspaceId }),
      client.call('list_saved_views', { workspaceId, entityKind: 'requisition' }),
      client.call('requisition_my_pending_approvals', { workspaceId }),
      client.call('settings_get', { workspaceId, key: 'purchasing.alternatives' }),
      client.call('vat_codes', { workspaceId }),
    ]);
    if (isErr(listed.body)) {
      if (listed.body.error === 'permission_denied' || listed.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }
    const parsed = parseSummaries(listed.body);
    if (parsed === null) {
      setFailed(true);
      setLoading(false);
      return;
    }
    setRows(parsed);
    // The side reads degrade honestly: a refused one leaves its control out, the list intact.
    if (!isErr(its.body)) setItems(parseNamed(its.body, 'items', (r) => `${str(r.name)}`));
    if (!isErr(its.body)) setItemUnits(new Map(((its.body as { items?: { id: string; unit?: string | null }[] }).items ?? []).map((i) => [i.id, i.unit ?? null])));
    if (!isErr(vends.body)) setVendors(parseNamed(vends.body, 'contacts', (r) => `${str(r.name)}`));
    if (!isErr(ccs.body)) setCostCenters(parseNamed(ccs.body, 'costCenters', (r) => `${str(r.code)} ${str(r.name)}`));
    if (!isErr(projs.body)) setProjects(parseNamed(projs.body, 'projects', (r) => `${str(r.code)} ${str(r.name)}`.trim()));
    if (!isErr(mems.body)) {
      const list = (mems.body as { members?: unknown }).members;
      if (Array.isArray(list)) {
        setMembers(
          list
            .filter((m): m is Record<string, unknown> => m !== null && typeof m === 'object')
            .map((m) => ({ id: str(m.actorId) || str(m.userId), label: str(m.displayName) || str(m.email) || str(m.actorId) }))
            .filter((m) => m.id !== ''),
        );
      }
    }
    if (!isErr(saved.body)) {
      const v = (saved.body as { savedViews?: unknown }).savedViews;
      setViews(Array.isArray(v) ? (v as SavedViewDto[]) : []);
    }
    if (!isErr(pending.body)) setTasks(parseTasks(pending.body));
    if (!isErr(alternatives.body)) {
      const setting = (alternatives.body as { setting?: { value?: unknown } }).setting;
      setAlternativesOn(setting?.value === true);
    }
    if (!isErr(codes.body)) {
      const list = (codes.body as { taxCodes?: unknown }).taxCodes;
      setVatCodes(
        (Array.isArray(list) ? list : [])
          .filter((c): c is Record<string, unknown> => c !== null && typeof c === 'object')
          .filter((c) => c.active === true && PURCHASE_TAX_KINDS.has(str(c.kind)))
          .map((c) => ({ id: str(c.code), label: `${str(c.code)} ${str(c.label)}`.trim() }))
          .filter((c) => c.id !== ''),
      );
    }
    setLoading(false);
  }, [client, workspaceId, savedViewId]);

  useEffect(() => {
    void load();
  }, [load]);

  const write = useCallback(
    async (action: string, input: Record<string, unknown>): Promise<Requisition | null> => {
      if (workspaceId === null) return null;
      setWriteError(null);
      const response = await client.call(action, { workspaceId, ...input });
      if (isErr(response.body)) {
        setWriteError(response.body);
        return null;
      }
      await load();
      return parseDetail(response.body);
    },
    [client, workspaceId, load],
  );

  const [search, setSearch] = useState('');
  const needle = search.trim().toLowerCase();
  const keep = useCallback(
    (r: Requisition) => (showAll || r.status === 'draft' || r.status === 'pending_approval' || r.status === 'approved') && (needle === '' || `${r.number} ${r.description ?? ''}`.toLowerCase().includes(needle)),
    [showAll, needle],
  );

  // The columns both lists share: who asks, by when, how urgent and the estimate.
  const shared = useMemo(
    () =>
      <Row extends { number: string; requesterId: string; neededBy: string; urgency: string; totalEstimatedRappen: number | null; currency: string }>(): Record<'number' | 'requester' | 'neededBy' | 'urgency' | 'total', TableColumn<Row>> => ({
        number: { key: 'number', name: true, header: t('requisitions.col.number'), render: (r) => <span className="req-code">{r.number}</span> },
        requester: {
          key: 'requester',
          header: t('requisitions.col.requester'),
          value: (r) => memberNames.resolve(r.requesterId).label,
          render: (r) => {
            const actor = memberNames.resolve(r.requesterId);
            return <ActorLabel actor={actor} tooltip={t('requisitions.requesterTooltip', { id: actor.id })} />;
          },
        },
        neededBy: { key: 'neededBy', header: t('requisitions.col.neededBy'), kind: 'date', value: (r) => r.neededBy, render: (r) => (r.neededBy ? formatCalendar(r.neededBy) : '') },
        urgency: { key: 'urgency', header: t('requisitions.col.urgency'), kind: 'category', value: (r) => t(`requisitions.urgency.${r.urgency}`), order: (r) => (URGENCIES as readonly string[]).indexOf(r.urgency) },
        total: {
          key: 'total',
          header: t('requisitions.col.total'),
          kind: 'amount',
          value: (r) => (r.totalEstimatedRappen === null ? null : { minor: r.totalEstimatedRappen, currency: r.currency }),
          render: (r) => (r.totalEstimatedRappen === null ? t('states.priceMissing') : <SignedAmount minor={r.totalEstimatedRappen} currency={r.currency} plus={false} spaced />),
        },
      }),
    [t, memberNames],
  );
  // D236 ek-list-columns (`requisitions.columns`): the number and the status always, the rest in the person's order.
  const columns = useMemo<TableColumn<Requisition>[]>(() => {
    const c = shared<Requisition>();
    return [
      c.number,
      {
        key: 'status',
        header: t('requisitions.col.status'),
        kind: 'status',
        value: (r) => t(`requisitions.status.${r.status}`),
        render: (r) => <Status kind={STATUS_KIND[r.status] ?? 'neutral'} label={t(`requisitions.status.${r.status}`)} />,
      },
      c.requester,
      c.neededBy,
      c.urgency,
      c.total,
      { key: 'description', header: t('requisitions.col.description'), value: (r) => r.description },
      { key: 'lines', header: t('requisitions.col.lines'), kind: 'number', value: (r) => (Array.isArray(r.lines) ? r.lines.length : null) },
    ];
  }, [shared, t]);
  const taskColumns = useMemo<TableColumn<PendingTask>[]>(() => {
    const c = shared<PendingTask>();
    return [c.number, c.requester, c.neededBy, c.urgency, c.total];
  }, [shared]);
  // Only the list on screen offers its columns in the page's gear.
  const list = useTableList<Requisition>({
    id: 'requisitions',
    name: t('requisitions.tab.list'),
    columns,
    rows,
    rowKey: (r) => r.id,
    loads: 'all',
    keep,
    choice: { pref: 'requisitions.columns', of: REQ_LIST_COLUMNS },
    configurable: tab === 'list',
  });
  const taskList = useTableList<PendingTask>({ id: 'requisition-tasks', name: t('requisitions.tab.inbox'), columns: taskColumns, rows: tasks, rowKey: (r) => r.taskId, loads: 'all', configurable: tab === 'inbox' });

  const openCreate = () => {
    setWriteError(null);
    setEditDraft(null);
    setDrawer('create');
  };
  const openEdit = (r: Requisition) => {
    setWriteError(null);
    setEditDraft(draftOf(r));
    setDetail(null);
    setDrawer('create');
  };
  const closeDrawer = () => setDrawer('closed');

  const submitCreate = useCallback(async () => {
    const lines = draft.lines
      .map((l) => {
        const units = Number(l.qty);
        if (!Number.isFinite(units) || units <= 0) return null;
        return {
          ...(draft.id === null ? {} : { id: l.id ?? null }),
          itemId: l.itemId === '' ? undefined : l.itemId,
          description: l.description.trim() || (items.find((i) => i.id === l.itemId)?.label ?? ''),
          qtyMilli: Math.round(units * MILLI),
          uom: l.uom.trim() === '' ? undefined : l.uom.trim(),
          // Empty is not stated: the engine looks the price up, or says that it is missing.
          estimatedUnitCostRappen: l.unitCost.trim() === '' ? undefined : Math.round(Number(l.unitCost) * 100),
          preferredSupplierId: l.supplierId === '' ? undefined : l.supplierId,
          taxCode: l.taxCode === '' ? undefined : l.taxCode,
        };
      })
      .filter((l): l is NonNullable<typeof l> => l !== null);
    const saved = await write('requisition_upsert', {
      idempotencyKey: draft.id === null ? kept.key() : newKey(),
      ...(draft.id !== null ? { id: draft.id } : {}),
      neededBy: draft.neededBy,
      urgency: draft.urgency,
      description: draft.description.trim() === '' ? undefined : draft.description.trim(),
      costCenterId: draft.costCenterId === '' ? (draft.id !== null ? '' : undefined) : draft.costCenterId,
      projectId: draft.projectId === '' ? (draft.id !== null ? '' : undefined) : draft.projectId,
      requesterId: draft.requesterId === '' ? undefined : draft.requesterId,
      currency: draft.currency,
      lines,
    });
    if (saved !== null) {
      closeDrawer();
      if (draft.id !== null) setDetail(saved);
    }
  }, [write, draft, items, kept]);

  const openDetail = useCallback(
    async (id: string) => {
      if (workspaceId === null) return;
      setWriteError(null);
      setDecisionText('');
      setConverting(false);
      const response = await client.call('requisition_get', { workspaceId, requisitionId: id });
      if (isErr(response.body)) {
        setWriteError(response.body);
        return;
      }
      setDetail(parseDetail(response.body));
    },
    [client, workspaceId],
  );

  // `?requisition=<id>`: a Pendenz (or any link) opens that request's detail.
  const linked = params.get('requisition');
  useEffect(() => {
    if (linked !== null && linked !== '' && workspaceId !== null) void openDetail(linked);
  }, [linked, workspaceId, openDetail]);

  const act = useCallback(
    async (action: string, extra: Record<string, unknown> = {}) => {
      if (detail === null) return;
      const updated = await write(action, { requisitionId: detail.id, idempotencyKey: newKey(), ...extra });
      if (updated !== null) {
        setDetail(updated);
        setDecisionText('');
      }
    },
    [write, detail],
  );

  const startConvert = () => {
    if (detail === null) return;
    const seed: Record<string, string> = {};
    for (const l of detail.lines) if (l.openQtyMilli > 0) seed[l.id] = String(l.openQtyMilli / MILLI);
    setConvertQty(seed);
    setConvertSupplier(detail.lines.find((l) => l.preferredSupplierId)?.preferredSupplierId ?? '');
    const suppliers = new Set(detail.lines.filter((l) => l.openQtyMilli > 0).map((l) => l.preferredSupplierId).filter((x) => x !== null));
    setConvertSplit(suppliers.size > 1 ? 'each' : 'one');
    setConvertAs('draft');
    setConvertTax({});
    setTaxAsked([]);
    setConverting(true);
  };

  const submitConvert = useCallback(async () => {
    if (detail === null) return;
    const lines = Object.entries(convertQty)
      .map(([lineId, q]) => ({ lineId, qtyMilli: Math.round(Number(q) * MILLI) }))
      .filter((l) => Number.isFinite(l.qtyMilli) && l.qtyMilli > 0);
    if (lines.length === 0 || workspaceId === null) return;
    const chosen = Object.fromEntries(Object.entries(convertTax).filter(([lineId, code]) => code !== '' && lines.some((l) => l.lineId === lineId)));
    setWriteError(null);
    const response = await client.call('requisition_convert_to_po', {
      workspaceId,
      requisitionId: detail.id,
      lines,
      supplierContactId: convertSupplier === '' ? undefined : convertSupplier,
      ...(convertSplit === 'each' ? { bySupplier: true } : {}),
      ...(Object.keys(chosen).length > 0 ? { taxCodes: chosen } : {}),
      createAs: convertAs,
      idempotencyKey: newKey(),
    });
    if (isErr(response.body)) {
      const refused = response.body;
      // D236 (slice REQVAT): a line the order cannot fill a VAT code for gets its picker here, together with
      // every other selected free-text line that has none, so one retry covers them all.
      if ((refused.error === 'tax_code_required' || refused.error === 'tax_code_wrong_direction') && typeof refused.lineId === 'string') {
        const named = refused.lineId;
        const also = detail.lines.filter((l) => l.taxCode === null && l.itemId === null && lines.some((x) => x.lineId === l.id)).map((l) => l.id);
        setTaxAsked((cur) => [...new Set([...cur, named, ...also])]);
      }
      setWriteError(refused);
      return;
    }
    await load();
    const updated = parseDetail(response.body);
    if (updated !== null) {
      setDetail(updated);
      setConverting(false);
    }
  }, [client, workspaceId, load, detail, convertQty, convertSupplier, convertAs, convertSplit, convertTax]);

  if (workspaceId === null) return <NoWorkspaceState body={t('requisitions.noWorkspace')} />;
  if (denied) return <PermissionDenied title={t('requisitions.title')} />;

  const addLine = () => setDraft((d) => ({ ...d, lines: [...d.lines, { ...EMPTY_LINE }] }));
  const removeLine = (i: number) => setDraft((d) => ({ ...d, lines: d.lines.filter((_, k) => k !== i) }));
  const patchLine = (i: number, patch: Partial<DraftLine>) =>
    setDraft((d) => ({ ...d, lines: d.lines.map((l, k) => (k === i ? { ...l, ...patch } : l)) }));

  const s = detail?.status;
  // D236 (slice REQVAT): a line refusal names the line by its number (lineNo at conversion, position on a save).
  const errorWords = (e: Err) => {
    const at = typeof e.lineNo === 'number' ? e.lineNo : typeof e.position === 'number' ? e.position : null;
    return refusalText(t, e, { own: 'requisitions.errors', ...(at !== null ? { params: { lineNo: at, unit: str(e.unit) } } : {}) });
  };
  const taxOptions = [
    { value: '', label: t('requisitions.field.taxCodePick') },
    { value: 'none', label: t('requisitions.field.noVat') },
    ...vatCodes.map((c) => ({ value: c.id, label: c.label })),
  ];
  const vendorName = (id: string | null) => (id === null ? '' : vendors.find((v) => v.id === id)?.label ?? t('states.nameMissing'));

  const isTerminal = (status: string) => status === 'rejected' || status === 'cancelled' || status === 'closed';

  // D187 (Listen A): the open-only filter is a one-option facet after the search; the primary create
  // action stays alone in the header.
  const headerActions = (
    <>
      {(tab === 'list' || tab === 'inbox') && !embedded && <PageViewMenu keys={tab === 'list' ? ['requisitions.columns'] : []} allHref="/my-settings?area=requisitions" />}
      <button type="button" className="btn btn--primary" onClick={openCreate} disabled={!canWrite}>
        {t('requisitions.new')}
      </button>
    </>
  );

  // The detail drawer's pinned action row, assembled per status. Empty (a terminal record) leaves the
  // foot off entirely; the header close control still closes the drawer. The two refusals (Ablehnen,
  // Stornieren) are destructive, so they ride the foot's overflow, never a red button beside the
  // primary (K-08).
  const detailActions: ReactNode[] = [];
  const destructive: OverflowMenuItem[] = [];
  if (s === 'draft') {
    detailActions.push(
      <button key="submit" type="button" className="btn btn--primary" onClick={() => void act('requisition_submit')} disabled={!canWrite}>
        {t('requisitions.action.submit')}
      </button>,
    );
  }
  // D204: a decision needs no reason; the box is an optional comment that travels only when written.
  const decisionNote = optionalReason(decisionText);
  if (s === 'pending_approval') {
    detailActions.push(
      <button key="approve" type="button" className="btn btn--primary" onClick={() => void act('requisition_approve', { comment: decisionText || undefined })} disabled={!canWrite}>
        {t('requisitions.action.approve')}
      </button>,
      <button key="return" type="button" className="btn btn--ghost" onClick={() => void act('requisition_return', decisionNote === undefined ? {} : { reason: decisionNote })} disabled={!canWrite}>
        {t('requisitions.action.return')}
      </button>,
    );
    destructive.push({
      key: 'reject',
      label: t('requisitions.action.reject'),
      danger: true,
      disabled: !canWrite,
      onSelect: () => void act('requisition_reject', decisionNote === undefined ? {} : { reason: decisionNote }),
    });
  }
  if ((s === 'approved' || s === 'partially_converted') && !converting) {
    detailActions.push(
      <button key="convert" type="button" className="btn btn--primary" onClick={startConvert} disabled={!canWrite}>
        {t('requisitions.action.convert')}
      </button>,
    );
  }
  if (s === 'converted' || s === 'partially_converted') {
    detailActions.push(
      <button key="close" type="button" className="btn btn--ghost" onClick={() => void act('requisition_close')} disabled={!canWrite}>
        {t('requisitions.action.close')}
      </button>,
    );
  }
  if ((s === 'draft' || s === 'pending_approval' || s === 'approved') && detail !== null && detail.conversions.length === 0) {
    destructive.push({
      key: 'cancel',
      label: t('requisitions.action.cancel'),
      danger: true,
      disabled: !canWrite,
      onSelect: () => void act('requisition_cancel'),
    });
  }
  if (destructive.length > 0 && detail !== null) {
    detailActions.unshift(
      <OverflowMenu key="more" label={t('requisitions.moreActions', { number: detail.number })} items={destructive} />,
    );
  }

  const noRequisitions = (
    <EmptyState title={t('requisitions.empty.title')} hint={t('requisitions.empty.hint')} action={canWrite ? { label: t('requisitions.empty.cta'), onClick: openCreate } : undefined} />
  );

  const listPanel = (
    <>
      <FilterBar
        searchValue={search}
        onSearchChange={setSearch}
        searchLabel={t('requisitions.search')}
        searchPlaceholder={t('requisitions.search')}
        facets={[
          {
            key: 'open',
            label: t('requisitions.openOnly'),
            options: [{ value: '1', label: t('requisitions.openOnly') }],
            value: showAll ? null : '1',
            onChange: (value) => setShowAll(value === null),
          },
        ]}
      >
        {views.length > 0 ? (
          <SavedViewPicker
            views={views}
            selected={savedViewId}
            label={t('requisitions.savedView')}
            defaultOptionLabel={t('requisitions.savedViewDefault')}
            personalGroupLabel={t('requisitions.savedViewPersonal')}
            sharedGroupLabel={t('requisitions.savedViewShared')}
            onSelect={setSavedViewId}
          />
        ) : null}
      </FilterBar>

      {failed && <ErrorBanner message={t('requisitions.error.transport')} onRetry={() => void load()} context="read" />}

      <DataTable
        list={list}
        caption={t('requisitions.list.caption')}
        loading={loading}
        skeletonRows={4}
        onRowClick={(r) => void openDetail(r.id)}
        rowLabel={(r) => r.number}
        isRowCurrent={(r) => r.id === detail?.id}
        rowClassName={(r) => (isTerminal(r.status) ? 'req-row--terminal' : undefined)}
        emptyState={noRequisitions}
        // The page's search or «nur offene» left nothing: the same words as for none at all, not the heads' «clear filter».
        noMatch={list.view.activeCount === 0 ? noRequisitions : undefined}
      />
    </>
  );

  const inboxPanel = (
    <DataTable
      list={taskList}
      caption={t('requisitions.inbox.caption')}
      loading={loading}
      skeletonRows={2}
      onRowClick={(r) => void openDetail(r.requisitionId)}
      rowLabel={(r) => r.number}
      isRowCurrent={(r) => r.requisitionId === detail?.id}
      emptyState={<EmptyState title={t('requisitions.inbox.empty')} action={{ label: t('requisitions.inbox.emptyCta'), onClick: () => setTab('list') }} />}
    />
  );

  return (
    <div className="req">
      {embedded ? (
        <div className="einkauf-tool">{headerActions}</div>
      ) : (
        <SurfaceHeader title={t('requisitions.title')} help={<SurfaceHelp surface="Requisitions" />} actions={headerActions} {...(tab === 'list' ? list.count : {})} />
      )}

      <Tabs
        tabs={[
          { id: 'list', label: t('requisitions.tab.list') },
          { id: 'inbox', label: tasks.length > 0 ? t('requisitions.tab.inboxCount', { n: String(tasks.length) }) : t('requisitions.tab.inbox') },
          { id: 'reorder', label: t('requisitions.tab.reorder') },
          ...(alternativesOn ? [{ id: 'rfq', label: t('requisitions.tab.rfq') }] : []),
        ]}
        activeId={tab}
        onChange={setTab}
        label={t('requisitions.tab.label')}
      >
        {tab === 'list' && listPanel}
        {tab === 'inbox' && inboxPanel}
        {tab === 'reorder' && <Reorder workspaceId={workspaceId} canWrite={canWrite} onOpenItems={() => navigate('/items')} />}
        {tab === 'rfq' && alternativesOn && <Rfq workspaceId={workspaceId} canWrite={canWrite} vendors={vendors} />}
      </Tabs>

      {drawer === 'create' && (
        <DetailDrawer
          open
          onClose={closeDrawer}
          title={draft.id === null ? t('requisitions.new') : t('requisitions.edit')}
          closeLabel={t('requisitions.action.back')}
          {...(draft.id === null ? { kept } : {})}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={closeDrawer}>
                {t('requisitions.action.back')}
              </button>
              <button type="button" className="btn btn--primary" onClick={() => void submitCreate()} disabled={!canWrite}>
                {t('requisitions.action.save')}
              </button>
            </>
          }
        >
          {writeError !== null && <ErrorBanner error={writeError} message={errorWords(writeError)} />}
          <div className="form-stack">
            <Field label={t('requisitions.field.neededBy')}>
              <DateField draft id="req-needed" value={draft.neededBy || null} onChange={(iso) => setDraft({ ...draft, neededBy: iso ?? '' })} />
            </Field>
            <Field label={t('requisitions.field.urgency')}>
              <Select
                id="req-urgency"
                value={draft.urgency}
                onChange={(value) => setDraft({ ...draft, urgency: value as Urgency })}
                options={URGENCIES.map((u) => ({ value: u, label: t(`requisitions.urgency.${u}`) }))}
                ariaLabel={t('requisitions.field.urgency')}
              />
            </Field>
            <Field label={t('requisitions.field.description')}>
              <input id="req-desc" className="field" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
            </Field>
            <Field label={t('requisitions.field.requester')}>
              <Select
                id="req-requester"
                value={draft.requesterId}
                onChange={(value) => setDraft({ ...draft, requesterId: value })}
                options={[
                  { value: '', label: t('requisitions.field.me') },
                  ...members.map((m) => ({ value: m.id, label: m.label })),
                ]}
                ariaLabel={t('requisitions.field.requester')}
              />
            </Field>
            <Field label={t('requisitions.field.costCenter')}>
              <Select
                id="req-cc"
                value={draft.costCenterId}
                onChange={(value) => setDraft({ ...draft, costCenterId: value })}
                options={[
                  { value: '', label: t('requisitions.field.none') },
                  ...costCenters.map((c) => ({ value: c.id, label: c.label })),
                ]}
                ariaLabel={t('requisitions.field.costCenter')}
              />
            </Field>
            <Field label={t('requisitions.field.project')}>
              <Select
                id="req-project"
                value={draft.projectId}
                onChange={(value) => setDraft({ ...draft, projectId: value })}
                options={[
                  { value: '', label: t('requisitions.field.none') },
                  ...projects.map((p) => ({ value: p.id, label: p.label })),
                ]}
                ariaLabel={t('requisitions.field.project')}
              />
            </Field>
            <Field label={t('requisitions.field.currency')}>
              <Select
                id="req-currency"
                value={draft.currency}
                onChange={(value) => setDraft({ ...draft, currency: value })}
                options={[...new Set([draft.currency, ...CURRENCIES])].map((c) => ({ value: c, label: c }))}
                ariaLabel={t('requisitions.field.currency')}
              />
            </Field>
          </div>

          <h3 className="req-lines-title">{t('requisitions.detail.lines')}</h3>
          {draft.lines.map((l, i) => (
            <div className="req-line-draft" key={i}>
              <Select
                ariaLabel={`${t('requisitions.field.item')} ${i + 1}`}
                value={l.itemId}
                onChange={(value) => patchLine(i, { itemId: value })}
                options={[
                  { value: '', label: t('requisitions.field.freeText') },
                  ...items.map((it) => ({ value: it.id, label: it.label })),
                ]}
              />
              <input
                className="field"
                aria-label={`${t('requisitions.field.description')} ${i + 1}`}
                placeholder={t('requisitions.field.description')}
                value={l.description}
                onChange={(e) => patchLine(i, { description: e.target.value })}
              />
              <input
                className="field"
                aria-label={`${t('requisitions.field.qty')} ${i + 1}`}
                type="number"
                min={0}
                step="any"
                placeholder={t('requisitions.field.qty')}
                value={l.qty}
                onChange={(e) => patchLine(i, { qty: e.target.value })}
              />
              <input
                className="field"
                aria-label={`${t('requisitions.field.uom')} ${i + 1}`}
                placeholder={t('requisitions.field.uom')}
                value={l.uom}
                onChange={(e) => patchLine(i, { uom: e.target.value })}
              />
              <input
                className="field"
                aria-label={`${t('requisitions.field.unitCost')} ${i + 1}`}
                type="number"
                min={0}
                step="0.01"
                placeholder={t('requisitions.field.unitCost')}
                value={l.unitCost}
                onChange={(e) => patchLine(i, { unitCost: e.target.value })}
              />
              <Select
                ariaLabel={`${t('requisitions.field.supplier')} ${i + 1}`}
                value={l.supplierId}
                onChange={(value) => patchLine(i, { supplierId: value })}
                options={[
                  { value: '', label: t('requisitions.field.none') },
                  ...vendors.map((v) => ({ value: v.id, label: v.label })),
                ]}
              />
              <Select
                ariaLabel={`${t('requisitions.field.taxCode')} ${i + 1}`}
                value={l.taxCode}
                onChange={(value) => patchLine(i, { taxCode: value })}
                options={l.taxCode !== '' && !taxOptions.some((o) => o.value === l.taxCode) ? [...taxOptions, { value: l.taxCode, label: l.taxCode }] : taxOptions}
              />
              {draft.lines.length > 1 && (
                <button type="button" className="btn btn--ghost" onClick={() => removeLine(i)}>
                  {t('requisitions.action.removeLine')}
                </button>
              )}
            </div>
          ))}
          <button type="button" className="btn btn--ghost" onClick={addLine}>
            {t('requisitions.action.addLine')}
          </button>
        </DetailDrawer>
      )}

      {/* C3: the provenance line (who requested this and when, from the first approval event) now
          rides the DetailDrawer's quiet provenance slot, below the body and above the actions. */}
      {detail !== null && (
        <DetailDrawer
          open
          onClose={() => setDetail(null)}
          title={detail.number}
          closeLabel={t('requisitions.action.back')}
          headerExtra={
            <>
              <Status kind={STATUS_KIND[detail.status] ?? 'neutral'} label={t(`requisitions.status.${detail.status}`)} />
              {detail.status === 'draft' && (
                <IconButton icon="edit" context={t('requisitions.editContext', { number: detail.number })} disabled={!canWrite} onClick={() => openEdit(detail)} />
              )}
            </>
          }
          provenance={
            detail.approvalEvents.length > 0 ? (
              <Provenance origin="human" actor={detail.requesterId} timestamp={detail.approvalEvents[0].createdAt} />
            ) : undefined
          }
          footer={detailActions.length > 0 ? <>{detailActions}</> : undefined}
        >
          {writeError !== null && <ErrorBanner error={writeError} message={errorWords(writeError)} />}

          {/* D352 (D02 §7f): the last day to order, while something of it is still to be ordered. */}
          <OrderAdviceHead advice={advice} />

          <h3 className="req-lines-title">{t('requisitions.detail.lines')}</h3>
          <table className="req-detail-table">
            <tbody>
              {detail.lines.map((l) => (
                <tr key={l.id}>
                  <td>{l.description}</td>
                  <td className="req-num t-num">{needAndOrder(l, unitOf(l)).split(' → ').map((part, i) => <Fragment key={part}>{i > 0 ? ' → ' : ''}<span className="req-keep">{part}</span></Fragment>)}</td>
                  <td className="req-num t-num">
                    {t('requisitions.detail.open')} <span className="req-keep">{`${l.openQtyMilli / MILLI} ${unitOf(l)}`.trim()}</span>
                  </td>
                  <td className="req-num t-money">{moneyOr(t('states.priceMissing'), l.estimatedTotalRappen, detail.currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          {/* D236 (ek-po-fields): the G00 own fields of the requisition. */}
          {workspaceId !== null && (
            <EntityOwnFields
              workspaceId={workspaceId}
              entityKind="requisition"
              entityId={detail.id}
              label={t('requisitions.detail.ownFields')}
              disabled={!canWrite}
              currency={detail.currency}
              onError={setWriteError}
              className="req-own-fields"
            />
          )}

          <h3 className="req-lines-title">{t('requisitions.detail.timeline')}</h3>
          {detail.approvalEvents.length === 0 ? (
            <p className="req-muted">{t('requisitions.detail.noEvents')}</p>
          ) : (
            <ul className="req-timeline">
              {detail.approvalEvents.map((e) => (
                <li key={e.id}>
                  <strong>{t(`requisitions.event.${e.decision}`)}</strong>
                  {e.comment ? `: ${e.comment}` : ''} <span className="req-muted">{formatCalendar(e.createdAt)}</span>
                </li>
              ))}
            </ul>
          )}

          {detail.conversions.length > 0 && (
            <>
              <h3 className="req-lines-title">{t('requisitions.detail.conversions')}</h3>
              <ul className="req-timeline">
                {detail.conversions.map((c) => (
                  <li key={c.id}>
                    {/* ek-req-po-link: the order by its number, a link into Bestellungen, never a raw id. */}
                    <Link to={purchaseOrderHref(c.purchaseOrderId)}>
                      {t('requisitions.detail.po')} {c.purchaseOrderNumber ?? t('states.nameMissing')}
                    </Link>
                    {c.purchaseOrderStatus !== null && <span className="req-muted"> {t(`requisitions.poStatus.${c.purchaseOrderStatus}`)}</span>}
                  </li>
                ))}
              </ul>
            </>
          )}

          {(s === 'pending_approval' || s === 'rejected') && (
            <div className="form-stack">
              <Field label={t('requisitions.field.comment')}>
                <input id="req-decision" className="field" value={decisionText} onChange={(e) => setDecisionText(e.target.value)} />
              </Field>
            </div>
          )}

          {converting && s !== undefined && (
            <div className="req-convert form-stack" role="group" aria-label={t('requisitions.convert.title')}>
              {detail.lines
                .filter((l) => l.openQtyMilli > 0)
                .map((l) => (
                  <div key={l.id} className="form-stack">
                    <Field
                      label={`${l.description} (${t('requisitions.detail.open')} ${l.openQtyMilli / MILLI})${convertSplit === 'each' && l.preferredSupplierId ? `, ${vendorName(l.preferredSupplierId)}` : ''}`}
                      id={`req-cv-${l.id}`}
                    >
                      <input
                        className="field"
                        type="number"
                        min={0}
                        step="any"
                        value={convertQty[l.id] ?? ''}
                        onChange={(e) => setConvertQty({ ...convertQty, [l.id]: e.target.value })}
                      />
                    </Field>
                    {/* D236 (slice REQVAT): the VAT code for a line the order refused `tax_code_required`. */}
                    {taxAsked.includes(l.id) && (
                      <Select
                        id={`req-cv-tax-${l.id}`}
                        ariaLabel={`${t('requisitions.field.taxCode')} ${l.lineNo}`}
                        value={convertTax[l.id] ?? ''}
                        onChange={(value) => setConvertTax({ ...convertTax, [l.id]: value })}
                        options={taxOptions}
                      />
                    )}
                  </div>
                ))}
              <Field label={t('requisitions.convert.split')}>
                <Segmented
                  options={[
                    { value: 'one', label: t('requisitions.convert.splitOne') },
                    { value: 'each', label: t('requisitions.convert.splitEach') },
                  ]}
                  value={convertSplit}
                  onChange={setConvertSplit}
                  label={t('requisitions.convert.split')}
                />
              </Field>
              <Field label={convertSplit === 'each' ? t('requisitions.convert.fallbackSupplier') : t('requisitions.field.supplier')} info={t('requisitions.convert.help')}>
                <Select
                  id="req-cv-supplier"
                  value={convertSupplier}
                  onChange={setConvertSupplier}
                  options={[
                    { value: '', label: t('requisitions.field.choose') },
                    ...vendors.map((v) => ({ value: v.id, label: v.label })),
                  ]}
                  ariaLabel={t('requisitions.field.supplier')}
                />
              </Field>
              <Field label={t('requisitions.field.createAs')}>
                <Select
                  id="req-cv-as"
                  value={convertAs}
                  onChange={(value) => setConvertAs(value as 'draft' | 'sent')}
                  options={[
                    { value: 'draft', label: t('requisitions.field.createDraft') },
                    { value: 'sent', label: t('requisitions.field.createSent') },
                  ]}
                  ariaLabel={t('requisitions.field.createAs')}
                />
              </Field>
              <div className="form-actions">
                <button type="button" className="btn btn--primary" onClick={() => void submitConvert()} disabled={!canWrite}>
                  {t('requisitions.action.confirmConvert')}
                </button>
              </div>
            </div>
          )}
        </DetailDrawer>
      )}
    </div>
  );
}
