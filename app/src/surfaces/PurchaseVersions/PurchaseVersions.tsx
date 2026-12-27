/**
 * I01, Einkauf -> Bestellversionen (`/po-versions`): the OP14 versioning + amendment surface over a
 * live D02 purchase order. A dense list of purchase orders (number, status glyph + label, total) opens
 * a detail drawer carrying the immutable version timeline (1..N, active | superseded, the amendment
 * reason that produced each) and an AMEND workspace: edit the open lines' quantity and price, PREVIEW
 * the committed-value impact and its violations, then APPLY (mints version N+1 and re-renders the
 * P8 outbound artifact, never transmitting) or SUBMIT for approval. Cancel abandons with no side effect.
 *
 * NO auto-transmit: apply returns { transmitted:false }; the amended PDF reaches the supplier only
 * through the approval dial. THE PERMISSION GATE HERE IS A CONVENIENCE (the standing Studio rule): the
 * write controls disable behind `manage_master_data`, and the engine is the real gate. Status is glyph
 * + label, never colour alone (WCAG 2.2 AA). No new colour token (design-canon).
 *
 * ## BUILT ON THE SHARED UI PRIMITIVES (D118 B2, 2026-08-24)
 *
 * The purchase-order list is the shared `DataTable` (frame overflow, sticky header, density and the
 * five states in one place), row-click driving the detail drawer; the total is a numeric,
 * right-aligned `.t-num` cell. The page header is the shared `SurfaceHeader`, and the detail overlay
 * is the shared `DetailDrawer`, which adds the focus trap, Escape and scrim the bespoke panel lacked;
 * the status chip rides its `headerExtra` slot and the lifecycle buttons ride the pinned `footer`. The
 * per-surface CSS that duplicated the list table, the header, the drawer chrome and the button set is
 * gone; what remains is genuinely PurchaseVersions-specific: the status badges, the version timeline,
 * the amend line grid and the impact box.
 *
 * No `Provenance` (C3): the version read model carries a reason per version but no actor or timestamp,
 * so there is nothing to attribute. No `ConsequenceLine` (C4): the amend verbs return their impact
 * inline (the committed-value delta and violations already shown in the impact box), so there is no
 * separate engine consequence sentence to render. No `FilterBar`: the list has no search or filter
 * dimension and inventing one is out of scope.
 *
 * D236 Einkauf, slice PO: an open amendment is found again on every open (`po_amendment_list`, ek-amd-stuck) and a
 * `?po=` link from Bestellungen opens that order (ek-amd-revise); lines can be added and removed (ek-amd-lines) with
 * the de-CH decimal input (`lib/decimalInput`); the reason travels with submit, apply and cancel (ek-amd-reason); an
 * approver rejects a submitted change (ek-amd-reject); two versions are compared (ek-amd-diff); the new version's
 * PDF can be downloaded to send (ek-amd-notify, never sent by itself).
 *
 * Round 2 (D137): order, version and violation states are Status words, the bordered and accent
 * badges are gone (K-22); the open order is the current-row pill (K-24); the amend inputs are the
 * shared `.field` (K-15); the impact box is the elevated step without a hairline (K-09); the empty
 * list offers the way to Einkauf (K-33); a failed read says so (K-35); every figure outside the
 * table is `.t-money` (tabular, never wrapped); sizes are tokens (K-37).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { formatMoney, useT } from '../../i18n';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied } from '../../components/states';
import { Field } from '../../components/Field';
import { DataTable } from '../../components/DataTable';
import { TableGear, useTableList, type TableColumn } from '../../components/TableList';
import { SignedAmount } from '../../components/SignedAmount';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { FilterBar } from '../../components/FilterBar';
import { DetailDrawer } from '../../components/DetailDrawer';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Status, type StatusKind } from '../../components/Status';
import { IconButton } from '../../components/IconButton';
import { Select } from '../../components/Select';
import { parseQtyMilli, parseUnitPriceMicro, formatQtyMilli, formatUnitPriceMicro } from '../../lib/decimalInput';
import './PurchaseVersions.css';

const newKey = () => crypto.randomUUID();
// K-71: money is formatted through the shared `formatMoney(minor, currency)` so the currency is the
// row's own (a EUR purchase order reads EUR, never a hardcoded CHF) and de-CH thousands grouping is
// applied once, in one place. `signedMoney` only adds the leading `+` a delta wants; the minus and
// the grouping both come from `formatMoney`.
const signedMoney = (minor: number, currency: string): string =>
  `${minor > 0 ? '+' : ''}${formatMoney(minor, currency)}`;

/** An order's state as the one `Status` word (K-22), the same kinds Einkauf uses. */
const PO_STATUS_KIND: Record<string, StatusKind> = {
  draft: 'neutral',
  sent: 'pending',
  received: 'success',
  closed: 'inactive',
  cancelled: 'inactive',
};
/** A version is either the one in force or one a later version replaced. */
const VERSION_STATUS_KIND: Record<string, StatusKind> = { active: 'success', superseded: 'inactive' };

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}
function num(v: unknown): number {
  return typeof v === 'number' ? v : 0;
}

interface PoSummary {
  id: string;
  number: string;
  status: string;
  currency: string;
  /** Null while a line has no price. */
  totalRappen: number | null;
}
interface PoLine {
  id: string;
  description: string;
  qty: number;
  qtyMilli: number;
  unitPriceRappen: number;
  unitPriceMicro: number;
  taxCode: string | null;
  receivedQty: number;
  openQty: number;
  /** D354 buy-places: its own delivery place, '' for the order's. */
  locationId: string;
}
interface AmendmentSummary {
  id: string;
  status: string;
  reason: string | null;
}
interface DiffChange {
  poLineId?: string;
  op?: string;
  field: string;
  from: unknown;
  to: unknown;
}
interface Version {
  id: string;
  versionNumber: number;
  status: string;
  reason: string | null;
  totalRappen: number;
  currency: string;
}
interface ImpactLine {
  poLineId: string | null;
  op: string;
  itemId: string | null;
  beforeQty: number | null;
  afterQty: number | null;
  beforeUnitPriceRappen: number | null;
  afterUnitPriceRappen: number | null;
  /** The price as stored: 0.0465 reads 0.05 in Rappen. */
  afterUnitPriceMicro: number | null;
  beforeTaxCode: string | null;
  afterTaxCode: string | null;
  afterDescription?: string | null;
  violation: string | null;
  place?: { to: string | null };
}
interface Impact {
  lines: ImpactLine[];
  committedValueDeltaRappen: number;
  violations: { code: string; poLineId: string | null }[];
  applicable: boolean;
  /** ek-amd-fx: the rate the amendment uses (an applied one: the rate it used); null in the base currency. */
  fxRate: string | null;
}

function parseSummaries(body: unknown): PoSummary[] | null {
  const rows = (body as { pos?: unknown })?.pos;
  if (!Array.isArray(rows)) return null;
  const out: PoSummary[] = [];
  for (const raw of rows) {
    if (raw === null || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    if (typeof r.id !== 'string' || typeof r.number !== 'string') return null;
    out.push({ id: r.id, number: r.number, status: str(r.status, 'draft'), currency: str(r.currency, 'CHF'), totalRappen: num(r.unpricedLines) > 0 ? null : num(r.totalRappen) });
  }
  return out;
}

function parseLines(body: unknown): PoLine[] {
  const rows = (body as { lines?: unknown })?.lines;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((l): l is Record<string, unknown> => l !== null && typeof l === 'object' && typeof l.id === 'string')
    .map((l) => ({
      id: l.id as string,
      description: str(l.description),
      qty: num(l.qty),
      qtyMilli: typeof l.qtyMilli === 'number' ? l.qtyMilli : num(l.qty) * 1000,
      unitPriceRappen: num(l.unitPriceRappen),
      unitPriceMicro: typeof l.unitPriceMicro === 'number' ? l.unitPriceMicro : num(l.unitPriceRappen) * 10_000,
      taxCode: typeof l.taxCode === 'string' ? l.taxCode : null,
      receivedQty: num(l.receivedQty),
      openQty: num(l.openQty),
      locationId: str(l.locationId),
    }));
}

function parseVersions(body: unknown): Version[] {
  const rows = (body as { versions?: unknown })?.versions;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((v): v is Record<string, unknown> => v !== null && typeof v === 'object' && typeof v.id === 'string')
    .map((v) => ({
      id: v.id as string,
      versionNumber: num(v.versionNumber),
      status: str(v.status, 'active'),
      reason: typeof v.reason === 'string' ? v.reason : null,
      totalRappen: num(v.totalRappen),
      currency: str(v.currency, 'CHF'),
    }));
}

function parseImpact(body: unknown): Impact | null {
  const raw = (body as { impact?: unknown })?.impact;
  if (raw === null || typeof raw !== 'object') return null;
  const i = raw as Record<string, unknown>;
  const lines = Array.isArray(i.lines)
    ? i.lines
        .filter((l): l is Record<string, unknown> => l !== null && typeof l === 'object')
        .map((l) => ({
          poLineId: typeof l.poLineId === 'string' ? l.poLineId : null,
          op: str(l.op),
          itemId: typeof l.itemId === 'string' ? l.itemId : null,
          beforeQty: typeof l.beforeQty === 'number' ? l.beforeQty : null,
          afterQty: typeof l.afterQty === 'number' ? l.afterQty : null,
          beforeUnitPriceRappen: typeof l.beforeUnitPriceRappen === 'number' ? l.beforeUnitPriceRappen : null,
          afterUnitPriceRappen: typeof l.afterUnitPriceRappen === 'number' ? l.afterUnitPriceRappen : null,
          afterUnitPriceMicro: typeof l.afterUnitPriceMicro === 'number' ? l.afterUnitPriceMicro : typeof l.afterUnitPriceRappen === 'number' ? l.afterUnitPriceRappen * 10_000 : null,
          beforeTaxCode: typeof l.beforeTaxCode === 'string' ? l.beforeTaxCode : null,
          afterTaxCode: typeof l.afterTaxCode === 'string' ? l.afterTaxCode : null,
          afterDescription: typeof l.afterDescription === 'string' ? l.afterDescription : null,
          ...(l.place !== null && typeof l.place === 'object' ? { place: { to: typeof (l.place as { to?: unknown }).to === 'string' ? (l.place as { to: string }).to : null } } : {}),
          violation: typeof l.violation === 'string' ? l.violation : null,
        }))
    : [];
  const violations = Array.isArray(i.violations)
    ? i.violations
        .filter((v): v is Record<string, unknown> => v !== null && typeof v === 'object')
        .map((v) => ({ code: str(v.code), poLineId: typeof v.poLineId === 'string' ? v.poLineId : null }))
    : [];
  const fxRate = (body as { fxRate?: unknown })?.fxRate;
  return { lines, committedValueDeltaRappen: num(i.committedValueDeltaRappen), violations, applicable: i.applicable === true, fxRate: typeof fxRate === 'string' ? fxRate : null };
}

/** The editable draft of one line inside the amend workspace: a live line (change or remove) or a new one (add). */
interface EditLine {
  /** The live line, or a local key `new-<n>` for an added line. */
  poLineId: string;
  op: 'change' | 'remove' | 'add';
  description: string;
  /** What the order's line is called, when a stored change names it anew: sent again, or asking anew would drop it. */
  descriptionWas?: string;
  /** The item of a stored added line, sent again for the same reason. */
  itemId?: string;
  qty: string;
  unitPrice: string;
  taxCode: string;
  receivedQty: number;
  /** The delivery place the line gets, and the one it has ('' = the order's). */
  place: string;
  placeWas: string;
}

/** The amend workspace as `po_amendment_update_lines` changes, or the field that does not read. */
export function changesOf(edits: readonly EditLine[]): { changes: Record<string, unknown>[] } | { bad: 'qty' | 'price' | 'text' } {
  const changes: Record<string, unknown>[] = [];
  for (const e of edits) {
    if (e.op === 'remove') {
      changes.push({ op: 'remove', poLineId: e.poLineId });
      continue;
    }
    const qtyMilli = parseQtyMilli(e.qty);
    if (qtyMilli === null) return { bad: 'qty' };
    const moved = e.place === e.placeWas ? {} : { locationId: e.place === '' ? null : e.place };
    const micro = parseUnitPriceMicro(e.unitPrice);
    if (micro === null) return { bad: 'price' };
    if (e.op === 'add') {
      if (e.description.trim() === '') return { bad: 'text' };
      changes.push({ op: 'add', ...(e.itemId === undefined ? {} : { itemId: e.itemId }), description: e.description.trim(), qtyMilli, unitPriceMicro: micro, ...(e.taxCode === '' ? {} : { taxCode: e.taxCode }), ...moved });
    } else {
      changes.push({ op: 'change', poLineId: e.poLineId, ...(e.descriptionWas === undefined || e.descriptionWas === e.description ? {} : { description: e.description }), qtyMilli, unitPriceMicro: micro, ...(e.taxCode === '' ? {} : { taxCode: e.taxCode }), ...moved });
    }
  }
  return { changes };
}

export function PurchaseVersions() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();

  const [rows, setRows] = useState<PoSummary[]>([]);
  const [search, setSearch] = useState('');
  const needle = search.trim().toLowerCase();
  const keep = useCallback((r: PoSummary) => r.number.toLowerCase().includes(needle), [needle]);
  const columns = useMemo<TableColumn<PoSummary>[]>(
    () => [
      { key: 'number', name: true, header: t('poVersions.col.number'), render: (r) => <span className="pov-code">{r.number}</span> },
      {
        key: 'status',
        header: t('poVersions.col.status'),
        kind: 'status',
        value: (r) => t(`poVersions.status.${r.status}`),
        render: (r) => <Status kind={PO_STATUS_KIND[r.status] ?? 'neutral'} label={t(`poVersions.status.${r.status}`)} />,
      },
      {
        key: 'total',
        header: t('poVersions.col.total'),
        kind: 'amount',
        value: (r) => (r.totalRappen === null ? null : { minor: r.totalRappen, currency: r.currency }),
        render: (r) => (r.totalRappen === null ? t('states.priceMissing') : <SignedAmount minor={r.totalRappen} currency={r.currency} plus={false} spaced />),
      },
    ],
    [t],
  );
  const list = useTableList<PoSummary>({ id: 'po-versions', columns, rows, rowKey: (r) => r.id, loads: 'all', keep });
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);

  const [detail, setDetail] = useState<PoSummary | null>(null);
  const [detailLines, setDetailLines] = useState<PoLine[]>([]);
  const [versions, setVersions] = useState<Version[]>([]);

  const [amendmentId, setAmendmentId] = useState<string | null>(null);
  const [amendmentStatus, setAmendmentStatus] = useState<string | null>(null);
  const [edits, setEdits] = useState<EditLine[]>([]);
  const editsNow = useRef(edits);
  editsNow.current = edits;
  const [reason, setReason] = useState('');
  const [impact, setImpact] = useState<Impact | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [diff, setDiff] = useState<{ versionNumber: number; changes: DiffChange[] } | null>(null);
  /** D354 buy-places: the places a line may go to; null while the setting is off. */
  const [places, setPlaces] = useState<{ id: string; name: string; archived: boolean }[] | null>(null);
  const [codes, setCodes] = useState<{ code: string; label: string }[]>([]);
  const [params] = useSearchParams();
  const linkedPo = params.get('po');

  const canWrite = can(CAP.manageMasterData);

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(false);
    setDenied(false);
    const listed = await client.call('po_list', { workspaceId });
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
    setLoading(false);
    const [vat, placesOn, stock] = await Promise.all([
      client.call('vat_codes', { workspaceId }),
      client.call('settings_get', { workspaceId, key: 'purchasing.line_places' }),
      client.call('stock_on_hand', { workspaceId }),
    ]);
    const on = !isErr(placesOn.body) && (placesOn.body as { setting?: { value?: unknown } }).setting?.value === true;
    const found = isErr(stock.body) ? [] : ((stock.body as { locations?: unknown }).locations ?? []);
    setPlaces(on && Array.isArray(found) ? (found as { id: string; name: string; archived: boolean }[]) : null);
    if (!isErr(vat.body)) {
      const list = (vat.body as { taxCodes?: unknown }).taxCodes;
      if (Array.isArray(list)) {
        setCodes(
          list
            .filter((c): c is Record<string, unknown> => c !== null && typeof c === 'object' && c.active === true && ['input', 'reverse_charge', 'import', 'exempt'].includes(str(c.kind)))
            .map((c) => ({ code: str(c.code), label: str(c.label) })),
        );
      }
    }
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const refreshDetail = useCallback(
    async (po: PoSummary) => {
      if (workspaceId === null) return;
      const [got, vers] = await Promise.all([
        client.call('po_get', { workspaceId, poId: po.id }),
        client.call('po_version_list', { workspaceId, poId: po.id }),
      ]);
      if (!isErr(got.body)) {
        setDetailLines(parseLines(got.body));
        const poBody = (got.body as { po?: Record<string, unknown> }).po;
        if (poBody !== undefined) setDetail({ id: po.id, number: str(poBody.number, po.number), status: str(poBody.status, po.status), currency: str(poBody.currency, po.currency), totalRappen: num(poBody.unpricedLines) > 0 ? null : num(poBody.totalRappen) });
      }
      if (!isErr(vers.body)) setVersions(parseVersions(vers.body));
      return isErr(got.body) ? [] : parseLines(got.body);
    },
    [client, workspaceId],
  );

  /** ek-amd-stuck: an amendment that is still open is found again and its workspace restored from its preview. */
  const restoreOpen = useCallback(
    async (poId: string, lines: PoLine[]) => {
      if (workspaceId === null) return;
      const listed = await client.call('po_amendment_list', { workspaceId, poId });
      if (isErr(listed.body)) return;
      const b = listed.body as { openAmendmentId?: unknown; amendments?: unknown };
      const openId = typeof b.openAmendmentId === 'string' ? b.openAmendmentId : null;
      if (openId === null) return;
      const open = (Array.isArray(b.amendments) ? (b.amendments as AmendmentSummary[]) : []).find((a) => a.id === openId);
      // The lines come from the stored change alone. Unread, they would be the order's own, with «Übernehmen» beside them.
      const prev = await client.call('po_amendment_preview', { workspaceId, amendmentId: openId });
      if (isErr(prev.body)) {
        setWriteError(prev.body);
        return;
      }
      const imp = parseImpact(prev.body);
      setAmendmentId(openId);
      setAmendmentStatus(open?.status ?? 'draft');
      setReason(open?.reason ?? '');
      setImpact(imp);
      const byLine = new Map((imp?.lines ?? []).filter((l) => l.poLineId !== null).map((l) => [l.poLineId as string, l]));
      const restored: EditLine[] = lines.map((l) => {
        const op = byLine.get(l.id);
        return {
          poLineId: l.id,
          op: op?.op === 'remove' ? 'remove' : 'change',
          description: op?.afterDescription ?? l.description,
          descriptionWas: l.description,
          qty: op?.afterQty !== null && op?.afterQty !== undefined ? formatQtyMilli(Math.round(op.afterQty * 1000)) : formatQtyMilli(l.qtyMilli),
          unitPrice: formatUnitPriceMicro(op?.afterUnitPriceMicro ?? l.unitPriceMicro),
          taxCode: op?.op !== 'change' || op.afterTaxCode === op.beforeTaxCode ? '' : (op.afterTaxCode ?? 'none'),
          receivedQty: l.receivedQty,
          place: op?.place === undefined ? l.locationId : (op.place.to ?? ''),
          placeWas: l.locationId,
        };
      });
      (imp?.lines ?? [])
        .filter((l) => l.op === 'add')
        .forEach((l, k) =>
          restored.push({
            poLineId: `new-${k}`,
            op: 'add',
            description: l.afterDescription ?? '',
            ...(l.itemId === null ? {} : { itemId: l.itemId }),
            qty: formatQtyMilli(Math.round((l.afterQty ?? 1) * 1000)),
            unitPrice: formatUnitPriceMicro(l.afterUnitPriceMicro ?? 0),
            taxCode: l.afterTaxCode ?? '',
            receivedQty: 0,
            place: l.place?.to ?? '',
            placeWas: '',
          }),
        );
      setEdits(restored);
    },
    [client, workspaceId],
  );

  const openDetail = useCallback(
    async (po: PoSummary) => {
      setWriteError(null);
      setFormError(null);
      setAmendmentId(null);
      setAmendmentStatus(null);
      setImpact(null);
      setDiff(null);
      setReason('');
      setDetail(po);
      const lines = await refreshDetail(po);
      await restoreOpen(po.id, lines ?? []);
    },
    [refreshDetail, restoreOpen],
  );

  // ek-amd-revise: `/po-versions?po=<id>` (from Bestellungen) opens that order, with its open amendment.
  useEffect(() => {
    if (linkedPo === null || loading || detail !== null) return;
    const row = rows.find((r) => r.id === linkedPo);
    if (row !== undefined) void openDetail(row);
  }, [linkedPo, loading, rows, detail, openDetail]);

  const closeDetail = () => {
    setDetail(null);
    setAmendmentId(null);
    setImpact(null);
  };

  const startAmend = useCallback(async () => {
    if (workspaceId === null || detail === null) return;
    setWriteError(null);
    const res = await client.call('po_amendment_start', { workspaceId, poId: detail.id, reason: reason.trim() === '' ? undefined : reason.trim(), idempotencyKey: newKey() });
    if (isErr(res.body)) {
      setWriteError(res.body);
      return;
    }
    const amendment = (res.body as { amendment?: { id?: string } }).amendment;
    if (amendment?.id === undefined) return;
    setAmendmentId(amendment.id);
    setAmendmentStatus('draft');
    setEdits(detailLines.map((l) => ({ poLineId: l.id, op: 'change', description: l.description, qty: formatQtyMilli(l.qtyMilli), unitPrice: formatUnitPriceMicro(l.unitPriceMicro), taxCode: '', receivedQty: l.receivedQty, place: l.locationId, placeWas: l.locationId })));
    setImpact(null);
  }, [client, workspaceId, detail, detailLines, reason]);

  const preview = useCallback(async () => {
    if (workspaceId === null || amendmentId === null) return;
    setWriteError(null);
    setFormError(null);
    const built = changesOf(edits);
    if ('bad' in built) {
      setFormError(t(`poVersions.d236.bad.${built.bad}`));
      return;
    }
    const changes = built.changes;
    const upd = await client.call('po_amendment_update_lines', { workspaceId, amendmentId, changes, idempotencyKey: newKey() });
    if (isErr(upd.body)) {
      setWriteError(upd.body);
      return;
    }
    const prev = await client.call('po_amendment_preview', { workspaceId, amendmentId });
    if (isErr(prev.body)) {
      setWriteError(prev.body);
      return;
    }
    // A line changed while it was asked is not in this answer.
    if (editsNow.current === edits) setImpact(parseImpact(prev.body));
  }, [client, workspaceId, amendmentId, edits, t]);

  const finish = useCallback(
    async (action: 'po_amendment_apply' | 'po_amendment_submit' | 'po_amendment_cancel' | 'po_amendment_reject') => {
      if (workspaceId === null || amendmentId === null || detail === null) return;
      setWriteError(null);
      setSending(true);
      // ek-amd-reason: the reason typed in the workspace travels with every step, not only the start.
      const typed = reason.trim();
      const res = await client.call(action, { workspaceId, amendmentId, ...(typed === '' ? {} : { reason: typed }), idempotencyKey: newKey() });
      setSending(false);
      if (isErr(res.body)) {
        setWriteError(res.body);
        return;
      }
      if (action === 'po_amendment_submit') {
        setAmendmentStatus('pending_approval');
        return;
      }
      setAmendmentId(null);
      setAmendmentStatus(null);
      setImpact(null);
      setReason('');
      await refreshDetail(detail);
      await load();
    },
    [client, workspaceId, amendmentId, detail, refreshDetail, load, reason],
  );

  /** ek-amd-diff: what changed from the version before. */
  const compare = useCallback(
    async (index: number) => {
      if (workspaceId === null) return;
      const to = versions[index];
      const from = versions[index - 1];
      if (to === undefined || from === undefined) return;
      const res = await client.call('po_version_diff', { workspaceId, fromVersionId: from.id, toVersionId: to.id });
      if (isErr(res.body)) {
        setWriteError(res.body);
        return;
      }
      const b = res.body as { headerChanges?: DiffChange[]; lineChanges?: { poLineId: string; op: string; changes: DiffChange[] }[] };
      const changes: DiffChange[] = [
        ...(b.headerChanges ?? []),
        ...(b.lineChanges ?? []).flatMap((l) => l.changes.map((c) => ({ ...c, poLineId: l.poLineId, op: l.op }))),
      ];
      setDiff({ versionNumber: to.versionNumber, changes });
    },
    [client, workspaceId, versions],
  );

  /** ek-amd-notify: the changed order's PDF, to hand to the supplier (P8: nothing is sent by itself). */
  const downloadPdf = useCallback(async () => {
    if (workspaceId === null || detail === null) return;
    const res = await client.call('po_render', { workspaceId, poId: detail.id });
    if (isErr(res.body)) {
      setWriteError(res.body);
      return;
    }
    const b = res.body as { contentBase64?: string; filename?: string };
    if (typeof b.contentBase64 !== 'string' || typeof URL.createObjectURL !== 'function') return;
    const bytes = Uint8Array.from(atob(b.contentBase64), (c) => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = b.filename ?? `${detail.number}.pdf`;
    a.click();
    URL.revokeObjectURL(url);
  }, [client, workspaceId, detail]);

  // «Einreichen» and «Übernehmen» send what the preview has stored. A line changed since then closes them, until the preview is asked again.
  const changeEdits = (next: (es: EditLine[]) => EditLine[]) => {
    setEdits(next);
    setImpact(null);
  };
  const patchEdit = (poLineId: string, patch: Partial<EditLine>) =>
    changeEdits((es) => es.map((e) => (e.poLineId === poLineId ? { ...e, ...patch } : e)));
  const addLine = () =>
    changeEdits((es) => [...es, { poLineId: `new-${es.length}-${Date.now()}`, op: 'add', description: '', qty: '1', unitPrice: '', taxCode: '', receivedQty: 0, place: '', placeWas: '' }]);
  const codeOptions = [{ value: '', label: t('poVersions.d236.keepCode') }, { value: 'none', label: t('poVersions.d236.noVat') }, ...codes.map((c) => ({ value: c.code, label: `${c.code} ${c.label}` }))];
  /** A stored code this list no longer offers is still named. */
  const codesFor = (code: string) => (codeOptions.some((o) => o.value === code) ? codeOptions : [...codeOptions, { value: code, label: code }]);

  // Submitted, it is the approver's to apply or reject as it stands: its lines are read, not written.
  // The same while a step is on its way: what is typed then is not in it.
  const submitted = amendmentStatus === 'pending_approval' || sending;
  const canAmend = useMemo(() => detail !== null && (detail.status === 'sent' || detail.status === 'received'), [detail]);

  // The drawer's pinned action row, assembled per state: the amend affordance before a draft exists,
  // then the cancel/preview/submit/apply set once an amendment is open. The header close control
  // (Escape, the X, a scrim click) always closes the drawer.
  const detailActions: ReactNode[] =
    amendmentId === null
      ? canAmend
        ? [
            <button key="amend" type="button" className="btn btn--primary" onClick={() => void startAmend()} disabled={!canWrite}>
              {t('poVersions.action.amend')}
            </button>,
          ]
        : []
      : amendmentStatus === 'pending_approval'
        ? [
            // ek-amd-reject: a submitted change is rejected or applied by the approver.
            <button key="reject" type="button" className="btn btn--ghost" onClick={() => void finish('po_amendment_reject')} disabled={!canWrite || sending}>
              {t('poVersions.d236.reject')}
            </button>,
            <button key="apply" type="button" className="btn btn--primary" onClick={() => void finish('po_amendment_apply')} disabled={!canWrite || sending}>
              {t('poVersions.action.apply')}
            </button>,
          ]
      : [
          <button key="cancel" type="button" className="btn btn--ghost" onClick={() => void finish('po_amendment_cancel')} disabled={!canWrite || sending}>
            {t('poVersions.action.cancel')}
          </button>,
          <button key="preview" type="button" className="btn btn--secondary" onClick={() => void preview()} disabled={!canWrite || sending}>
            {t('poVersions.action.preview')}
          </button>,
          <button key="submit" type="button" className="btn btn--ghost" onClick={() => void finish('po_amendment_submit')} disabled={!canWrite || sending || impact === null || !impact.applicable}>
            {t('poVersions.action.submit')}
          </button>,
          <button key="apply" type="button" className="btn btn--primary" onClick={() => void finish('po_amendment_apply')} disabled={!canWrite || sending || impact === null || !impact.applicable}>
            {t('poVersions.action.apply')}
          </button>,
        ];

  const noOrders = (
    <EmptyState title={t('poVersions.empty.title')} hint={t('poVersions.empty.hint')} action={{ label: t('poVersions.empty.action'), to: '/purchasing' }} />
  );

  if (workspaceId === null) return <NoWorkspaceState body={t('poVersions.noWorkspace')} />;
  if (denied) return <PermissionDenied title={t('poVersions.title')} />;

  return (
    <div className="pov">
      <SurfaceHeader title={t('poVersions.title')} help={<SurfaceHelp surface="PurchaseVersions" />} {...list.count} actions={<TableGear />} />

      <FilterBar
        searchValue={search}
        onSearchChange={setSearch}
        searchLabel={t('poVersions.search')}
        searchPlaceholder={t('poVersions.search')}
      />

      {failed && <ErrorBanner message={t('poVersions.error.transport')} onRetry={() => void load()} context="read" />}

      <DataTable
        list={list}
        caption={t('poVersions.list.caption')}
        loading={loading}
        skeletonRows={4}
        onRowClick={(r) => void openDetail(r)}
        rowLabel={(r) => r.number}
        isRowCurrent={(r) => r.id === detail?.id}
        emptyState={noOrders}
        // The page's search left nothing: the same words as for no order at all, not the heads' own «clear filter».
        noMatch={list.view.activeCount === 0 ? noOrders : undefined}
      />

      {detail !== null && (
        <DetailDrawer
          open
          onClose={closeDetail}
          title={detail.number}
          closeLabel={t('poVersions.action.back')}
          headerExtra={
            <Status kind={PO_STATUS_KIND[detail.status] ?? 'neutral'} label={t(`poVersions.status.${detail.status}`)} />
          }
          footer={detailActions.length > 0 ? <>{detailActions}</> : undefined}
        >
          {writeError !== null && <ErrorBanner error={writeError} {...(writeError.error === 'order_on_hold' ? { message: t('poVersions.error.order_on_hold') } : {})} />}
          {formError !== null && <ErrorBanner message={formError} />}

          <h3 className="pov-section-title">{t('poVersions.versions.title')}</h3>
          {versions.length === 0 ? (
            <p className="pov-muted">{t('poVersions.versions.empty')}</p>
          ) : (
            <ul className="pov-timeline">
              {versions.map((v, index) => (
                <li key={v.id}>
                  <strong>{t('poVersions.versions.version')} {v.versionNumber}</strong>{' '}
                  <Status kind={VERSION_STATUS_KIND[v.status] ?? 'neutral'} label={t(`poVersions.vstatus.${v.status}`)} />{' '}
                  <span className="t-money">{formatMoney(v.totalRappen, v.currency)}</span>
                  {v.reason ? <span className="pov-muted"> ({v.reason})</span> : ''}
                  {index > 0 && <IconButton icon="compare" small context={`${t('poVersions.versions.version')} ${v.versionNumber}`} onClick={() => void compare(index)} />}
                  {v.status === 'active' && index > 0 && <IconButton icon="download" small context={t('poVersions.d236.pdf')} onClick={() => void downloadPdf()} />}
                </li>
              ))}
            </ul>
          )}

          {diff !== null && (
            <div className="pov-diff" role="group" aria-label={t('poVersions.d236.diffTitle', { n: diff.versionNumber })}>
              <h3 className="pov-section-title">{t('poVersions.d236.diffTitle', { n: diff.versionNumber })}</h3>
              {diff.changes.length === 0 ? (
                <p className="pov-muted">{t('poVersions.d236.noChange')}</p>
              ) : (
                <ul>
                  {diff.changes.map((c, k) => (
                    <li key={k}>
                      {c.op === 'added' ? t('poVersions.d236.added') : c.op === 'removed' ? t('poVersions.d236.removed') : ''} {c.field}: {String(c.from ?? '')} {'\u2192'} {String(c.to ?? '')}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {amendmentId !== null && (
            <div className="pov-amend" role="group" aria-label={t('poVersions.amend.title')}>
              <h3 className="pov-section-title">{t('poVersions.amend.title')}</h3>
              <Field label={t('poVersions.amend.reason')}>
                <input id="pov-reason" className="field" value={reason} onChange={(e) => setReason(e.target.value)} />
              </Field>
              {edits.map((e, i) => (
                <div className={`pov-edit-line${e.op === 'remove' ? ' pov-edit-line--removed' : ''}`} key={e.poLineId}>
                  {e.op === 'add' ? (
                    <input
                      className="field"
                      aria-label={`${t('poVersions.d236.text')} ${i + 1}`}
                      disabled={submitted}
                      value={e.description}
                      onChange={(ev) => patchEdit(e.poLineId, { description: ev.target.value })}
                    />
                  ) : (
                    <span className="pov-edit-desc">{e.description}</span>
                  )}
                  <input
                    className="field"
                    aria-label={`${t('poVersions.amend.qty')} ${i + 1}`}
                    type="text"
                    inputMode="decimal"
                    disabled={submitted || e.op === 'remove'}
                    value={e.qty}
                    onChange={(ev) => patchEdit(e.poLineId, { qty: ev.target.value })}
                  />
                  <input
                    className="field"
                    aria-label={`${t('poVersions.amend.unitPrice')} ${i + 1}`}
                    type="text"
                    inputMode="decimal"
                    disabled={submitted || e.op === 'remove'}
                    value={e.unitPrice}
                    onChange={(ev) => patchEdit(e.poLineId, { unitPrice: ev.target.value })}
                  />
                  <Select
                    ariaLabel={`${t('poVersions.d236.taxCode')} ${i + 1}`}
                    disabled={submitted}
                    value={e.taxCode}
                    onChange={(value) => patchEdit(e.poLineId, { taxCode: value })}
                    options={codesFor(e.taxCode)}
                  />
                  {places !== null && e.op !== 'remove' && (
                    <Select
                      ariaLabel={`${t('poVersions.amend.place')} ${i + 1}`}
                      disabled={submitted}
                      value={e.place}
                      onChange={(value) => patchEdit(e.poLineId, { place: value })}
                      options={[{ value: '', label: t('poVersions.amend.placeOfOrder') }, ...places.filter((l) => !l.archived || l.id === e.place).map((l) => ({ value: l.id, label: l.name }))]}
                    />
                  )}
                  {submitted ? null : e.op === 'add' ? (
                    <IconButton icon="remove" small context={`${t('poVersions.d236.line')} ${i + 1}`} onClick={() => changeEdits((es) => es.filter((x) => x.poLineId !== e.poLineId))} />
                  ) : e.op === 'remove' ? (
                    <IconButton icon="restore" small context={`${t('poVersions.d236.line')} ${i + 1}`} onClick={() => patchEdit(e.poLineId, { op: 'change' })} />
                  ) : (
                    e.receivedQty === 0 && <IconButton icon="remove" small context={`${t('poVersions.d236.line')} ${i + 1}`} onClick={() => patchEdit(e.poLineId, { op: 'remove' })} />
                  )}
                </div>
              ))}
              {!submitted && (
                <IconButton icon="add" small context={t('poVersions.d236.line')} onClick={addLine} />
              )}

              {impact !== null && (
                <div className="pov-impact" role="group" aria-label={t('poVersions.amend.impactTitle')}>
                  <p className="pov-impact-delta">
                    {t('poVersions.amend.delta')}:{' '}
                    <strong className="t-money">{signedMoney(impact.committedValueDeltaRappen, detail.currency)}</strong>
                  </p>
                  {impact.fxRate !== null && (
                    <p className="pov-impact-rate" data-testid="pov-fx-rate">
                      {t('poVersions.amend.fxRate', { currency: detail.currency })}: <span className="t-num">{impact.fxRate}</span>
                    </p>
                  )}
                  {impact.violations.length > 0 && (
                    <ul className="pov-violations">
                      {impact.violations.map((v, k) => (
                        <li key={k}>
                          <Status kind="warn" label={t(`poVersions.violation.${v.code}`)} />
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )}
        </DetailDrawer>
      )}
    </div>
  );
}
