/**
 * I03, Einkauf -> Bezugskosten (Landkosten): the Studio surface over the landed-cost voucher. It
 * collects freight, insurance, forwarder fees and, where it is not deductible, the Einfuhrsteuer against
 * one or more posted goods-receipt lines, previews the allocation, and confirms it (which writes the
 * value-only J02 movements and the one balanced A02 entry), reverses it, or discards a draft.
 *
 * The money path lives entirely in the engine (`core/procurement/landed_cost.ts`): this surface only
 * calls the landed_cost_* verbs and RENDERS their results verbatim. Every figure (total cost, base
 * value, allocated amount, per-unit impact) comes straight from the read verb; nothing is recomputed,
 * re-rounded or re-allocated here. `chf()` only formats integer Rappen for display, and `parseAmountCh`
 * only reads what the person typed ("12,50" is 12.50, D236 ek-line-comma). Writes are pre-disabled
 * without `procurement.landed_cost` (spec §6: never shown-then-rejected); the engine is the real gate.
 *
 * ## D236 Einkauf (slice LC)
 *
 * - ek-lc-picker: the receipt lines come from the engine's own `landed_cost_sources` read (the old
 *   picker read a field `goods_receipt_list` never returns, so it was always empty).
 * - ek-lc-many: several cost lines and any subset of receipt lines (checkbox rows) in one voucher.
 * - ek-lc-from-bill: a posted supplier bill fills the first cost line, the currency and the rate, and is
 *   linked on the voucher (`sourceBillIds`); the bill screen itself is untouched (area 07's).
 * - ek-lc-fx: a voucher in another currency than CHF asks for its rate.
 * - ek-lc-variance: an optional variance account on the voucher (the workspace default is a setting).
 * - ek-lc-manual: a manual split shows a share column on the draft and sends the shares on confirm.
 * - ek-lc-weight: by weight / by volume are not offered here (the Studio has no measure to split by;
 *   the engine refuses them with words when a caller names them without one).
 * - ek-lc-draft: a draft is discarded from the drawer's overflow (`landed_cost_voucher_cancel`).
 * - ek-lc-reason: the reverse sends the person's own optional reason (D204 `audit.ask_reason`), never a
 *   canned sentence.
 * - ek-ch-evv: the Veranlagungsverfügung number is filed on a voucher that carries Einfuhrsteuer.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { usePageParams } from '../../lib/addressState';
import { useClient } from '../../lib/client-context';
import { choiceFrom, NO_CHOICE, withHeldChoice, type HeldChoice } from '../../lib/heldChoice';
import { useKept, useKeptForm } from '../../lib/useKeptForm';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { EmptyState, ErrorBanner, NoWorkspaceState, refusalText } from '../../components/states';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { TableGear, useTableList, type TableColumn } from '../../components/TableList';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { FilterBar } from '../../components/FilterBar';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Modal } from '../../components/Modal';
import { Tooltip } from '../../components/Tooltip';
import { IconButton } from '../../components/IconButton';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { OverflowMenu } from '../../components/OverflowMenu';
import { Status, type StatusKind } from '../../components/Status';
import { optionalReason, useAskReason } from '../../lib/useAskReason';
import { normaliseDecimalCh, parseAmountCh } from './parseAmount';
import './LandedCosts.css';

/** A voucher's state as the one `Status` word (K-22), never a text glyph. */
const STATUS_KIND: Record<string, StatusKind> = { draft: 'neutral', allocated: 'success', reversed: 'inactive', cancelled: 'inactive' };
const COMPONENT_TYPES = ['freight', 'duty', 'insurance', 'handling', 'brokerage', 'import_vat', 'other'] as const;
const METHODS = ['by_value', 'by_qty', 'by_weight', 'by_volume', 'equal', 'manual'] as const;
// D236 ek-lc-weight: by weight / by volume split by a measure per receipt line, the item's own or one typed
// here; a picked line without one is refused (`missing_measure`), never split by value instead. A typed
// measure is stored in the item's unit (grams; cubic millimetres) so a typed line and an item line compare.
const MEASURE_SCALE = { by_weight: 1000, by_volume: 1_000_000 } as const;
type MeasureMethod = keyof typeof MEASURE_SCALE;
const isMeasureMethod = (m: string): m is MeasureMethod => m === 'by_weight' || m === 'by_volume';

/**
 * D236 ek-lc-default-method: the split a voucher gets when the person names none, mirroring the engine
 * (`landed_cost.ts` defaultMethodFor): the one default every cost line's type shares, else by value.
 */
export function defaultMethodOf(componentTypes: readonly string[], defaults: Readonly<Record<string, string>>): string {
  const methods = new Set(componentTypes.map((t) => defaults[t] ?? 'by_value'));
  return methods.size === 1 ? ([...methods][0] as string) : 'by_value';
}
const CURRENCIES = ['CHF', 'EUR', 'USD', 'GBP'] as const;

const newKey = (): string => crypto.randomUUID();
const voucherKey = (r: VoucherRow): string => r.id;

// The alertdialog role travels to the shared Modal as a prop, never as a literal attribute on the
// component, so the modal-role guard reads a bare `<Modal>` and the role lands on the div Modal owns.
const ALERT_DIALOG = 'alertdialog' as const;

/**
 * Integer Rappen to a plain CHF string. Money is never a float on the wire (P2). Display only:
 * the value is not re-rounded, only the whole-franc part is grouped with the Swiss apostrophe
 * thousands separator (de-CH house style, matching the shared `formatMoney`): `1'234.56`.
 */
function chf(rappen: number): string {
  const abs = Math.abs(rappen);
  const sign = rappen < 0 ? '-' : '';
  const whole = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, "'");
  return `${sign}${whole}.${String(abs % 100).padStart(2, '0')}`;
}

interface VoucherRow {
  id: string;
  number: string;
  status: string;
  totalCostMinor: number;
  allocationMethod: string;
  effectiveDate: string;
  journalEntryId: string | null;
  isEstimated?: boolean;
}

interface Target {
  id: string;
  goodsReceiptLineId: string;
  itemId: string;
  baseQty: number;
  baseValueMinor: number;
  allocatedMinor: number;
  unitImpactMinor: number;
  movementId: string | null;
}

interface VoucherDetail {
  id: string;
  number: string;
  status: string;
  totalCostMinor: number;
  allocationMethod: string;
  effectiveDate: string;
  journalEntryId: string | null;
  reverseJournalEntryId: string | null;
  evvNumber?: string | null;
  lines: Array<{ id: string; componentType: string; amountBaseMinor: number; description: string | null }>;
  targets: Target[];
}

interface PreviewLine {
  targetId: string;
  itemId: string;
  baseValueMinor: number;
  share: number;
  allocatedMinor: number;
  unitImpactMinor: number;
}

interface Account {
  id: string;
  number: string;
  name: string;
}

/** A receipt line a voucher may target, as `landed_cost_sources` returns it. */
interface SourceLine {
  id: string;
  grNumber: string;
  receivedAt: string;
  supplierName: string | null;
  itemId: string;
  itemName: string | null;
  qty: number;
  valueMinor: number;
  heldBy: string | null;
  /** D236 ek-lc-weight: the item's measure (grams; cubic millimetres), null when the item has none. */
  weightMilli?: number | null;
  volumeMilli?: number | null;
}

/** A posted supplier bill a voucher may be made from. */
interface SourceBill {
  id: string;
  contactName: string | null;
  vendorReference: string | null;
  billDate: string;
  currency: string;
  netMinor: number;
  fxRate: string | null;
}

/** An item as the client needs it here: just enough to humanize the raw itemId in the allocation table. */
interface ItemLabel {
  id: string;
  name: string;
}

/** A row of the drawer's allocation table: preview while draft, or the persisted targets after. */
interface AllocRow {
  targetId: string;
  itemId: string;
  baseValueMinor: number;
  allocatedMinor: number;
  unitImpactMinor: number;
}

/** One cost line of the create form, as typed. */
interface CostDraft {
  key: string;
  componentType: string;
  amount: string;
  deductiblePercent: string;
}

const asArray = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const blankCost = (componentType = 'freight'): CostDraft => ({ key: newKey(), componentType, amount: '', deductiblePercent: '' });

/** The accounts a refusal of the voucher's stock account names, for its sentence. */
function accountsIn(e: Err): { account: string; stockAccount: string } {
  const { accountNumber, stockAccountNumber, settingShouldName } = e as { accountNumber?: string; stockAccountNumber?: string; settingShouldName?: { accountNumber?: string } };
  return { account: settingShouldName?.accountNumber ?? accountNumber ?? '', stockAccount: stockAccountNumber ?? '' };
}

const choiceOf = (b: SourceBill): HeldChoice => ({ id: b.id, label: `${b.contactName ?? ''} ${b.vendorReference ?? ''} ${b.currency} ${chf(b.netMinor)}`.trim() });
const billAmount = (b: SourceBill): string => chf(b.netMinor).replace(/'/g, '');

/** `embedded`: a tab of the Einkauf page, which carries the title and the help (UI pass 25.11.2026). */
export function LandedCosts({ embedded = false }: { embedded?: boolean } = {}): React.ReactElement {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const mayWrite = can(CAP.procurementLandedCost);
  const mayCancel = mayWrite && can(CAP.cancelBookings);
  const askReason = useAskReason();
  // Deep links: `?voucher=<id>` opens a voucher (the eVV Pendenz), `?fromBill=<id>` opens the create form
  // made from that posted bill (the seam a "Landkosten erfassen" on the bill screen can link to, ek-lc-from-bill).
  const [params, setParams] = usePageParams();
  const deepVoucher = params.get('voucher');
  const deepBill = params.get('fromBill');
  const deepBillDone = useRef(false);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<Err | null>(null);
  const [rows, setRows] = useState<VoucherRow[]>([]);
  const [search, setSearch] = useState('');
  // Every figure is the engine's, formatted for display only.
  const columns = useMemo<TableColumn<VoucherRow>[]>(
    () => [
      { key: 'number', name: true, header: t('landedCosts.col.number'), value: (r) => r.number },
      {
        key: 'status',
        header: t('landedCosts.col.status'),
        kind: 'status',
        value: (r) => t(`landedCosts.status.${r.status}`),
        render: (r) => <Status kind={STATUS_KIND[r.status] ?? 'neutral'} label={t(`landedCosts.status.${r.status}`)} />,
      },
      { key: 'method', header: t('landedCosts.col.method'), kind: 'category', value: (r) => t(`landedCosts.method.${r.allocationMethod}`) },
      { key: 'total', header: t('landedCosts.col.total'), kind: 'amount', value: (r) => ({ minor: r.totalCostMinor, currency: 'CHF' }), render: (r) => chf(r.totalCostMinor) },
      { key: 'date', header: t('landedCosts.col.date'), kind: 'date', value: (r) => r.effectiveDate },
    ],
    [t],
  );
  const needle = search.trim().toLowerCase();
  const keep = useCallback((r: VoucherRow) => needle === '' || r.number.toLowerCase().includes(needle), [needle]);
  const list = useTableList<VoucherRow>({ id: 'landed-costs', columns, rows, rowKey: voucherKey, loads: 'all', keep });
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [sourceLines, setSourceLines] = useState<SourceLine[]>([]);
  const [sourceBills, setSourceBills] = useState<SourceBill[]>([]);
  const [items, setItems] = useState<ItemLabel[]>([]);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<VoucherDetail | null>(null);
  const [preview, setPreview] = useState<PreviewLine[] | null>(null);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [creating, setCreating] = useState(false);
  // The pending write awaiting its alertdialog confirmation, or null when none is open.
  const [pendingWrite, setPendingWrite] = useState<'confirm' | 'reverse' | 'discard' | null>(null);
  const [reverseReason, setReverseReason] = useState('');
  // Manual split (ek-lc-manual): the percent typed per target of the open draft.
  const [manualPercent, setManualPercent] = useState<Record<string, string>>({});
  const [evvInput, setEvvInput] = useState('');

  // Create-form state.
  // A link from a bill has an entry of its own, which starts from the bill and stays with it: any other voucher begins with the button.
  const [linkedBill, setLinkedBill] = useState('');
  const linked = sourceBills.find((b) => b.id === linkedBill);
  const kept = useKeptForm(workspaceId, linkedBill === '' ? 'landedCosts.new' : `landedCosts.new?bill=${linkedBill}`, { onAct: () => setWriteError(null) });
  // Held as the rows themselves: one that was ticked and is no longer offered still travels, so it still shows and can be unticked.
  const [picked, setPicked] = useKept<SourceLine[]>(kept, 'formLines', []);
  const formLines = useMemo(() => new Set(picked.map((l) => l.id)), [picked]);
  const shownLines = useMemo(() => [...sourceLines, ...picked.filter((p) => !sourceLines.some((l) => l.id === p.id))], [sourceLines, picked]);
  const [formCosts, setFormCosts] = useKept<CostDraft[]>(kept, 'formCosts', () => [{ ...blankCost(), ...(linked === undefined ? {} : { amount: billAmount(linked) }) }], { revive: (held) => held.map((c) => ({ ...c, key: newKey() })) });
  const [formBill, setFormBill] = useKept<HeldChoice>(kept, 'formBill', linked === undefined ? NO_CHOICE : choiceOf(linked));
  const [formCurrency, setFormCurrency] = useKept<string>(kept, 'formCurrency', linked?.currency ?? 'CHF');
  const [formRate, setFormRate] = useKept(kept, 'formRate', linked?.fxRate ?? '');
  // The clearing account stands for the next voucher, also after one that came from a link.
  const [lastAccount, setLastAccount] = useState({ workspaceId, clr: NO_CHOICE });
  const [formClrAcc, setFormClrAcc] = useKept(kept, 'formClrAcc', lastAccount.workspaceId === workspaceId ? lastAccount.clr : NO_CHOICE, { beside: 'stays' });
  const [formVarAcc, setFormVarAcc] = useKept(kept, 'formVarAcc', NO_CHOICE);
  // D236 ek-lc-default-method: '' until the person chooses; the form then shows the workspace default
  // for the cost types and sends no method, so the engine applies `landed_costs.default_method.<type>`.
  const [formMethod, setFormMethod] = useKept<string>(kept, 'formMethod', '');
  const [defaultMethods, setDefaultMethods] = useState<Record<string, string>>({});
  // D236 ek-lc-weight: the measure typed per receipt line, in kg or litres.
  const [formMeasures, setFormMeasures] = useKept<Record<string, string>>(kept, 'formMeasures', {});
  // ek-lc-estimate (setting `landed_costs.estimates`, off by default): '' actual costs, 'estimate' an estimate,
  // or the id of the allocated estimate this voucher clears with the actual bill.
  const [estimatesOn, setEstimatesOn] = useState(false);
  const [formEstimate, setFormEstimate] = useKept(kept, 'formEstimate', NO_CHOICE);
  // One chosen always shows and always travels, also when the setting could not be read.
  const estimateShown = estimatesOn || formEstimate.id !== '';

  const loadList = useCallback(async () => {
    if (workspaceId === null) return;
    setLoading(true);
    setLoadError(null);
    const [listRes, accRes, srcRes, itemRes] = await Promise.all([
      client.call('landed_cost_list', { workspaceId }),
      client.call('list_accounts', { workspaceId }),
      client.call('landed_cost_sources', { workspaceId }),
      // The read model carries only itemId (no name): a client-side lookup humanizes it for display.
      // Purely cosmetic, never on the wire, so a denied or failed read just leaves the raw id showing.
      client.call('list_items', { workspaceId }),
    ]);
    if (isErr(listRes.body)) {
      setLoadError(listRes.body);
      setLoading(false);
      return;
    }
    setRows(asArray<VoucherRow>((listRes.body as { items?: unknown }).items));
    setAccounts(
      isErr(accRes.body)
        ? []
        : asArray<Record<string, unknown>>((accRes.body as { accounts?: unknown }).accounts).map((a) => ({
            id: str(a.id),
            number: str(a.number),
            name: str(a.name),
          })),
    );
    setSourceLines(isErr(srcRes.body) ? [] : asArray<SourceLine>((srcRes.body as { receiptLines?: unknown }).receiptLines));
    setSourceBills(isErr(srcRes.body) ? [] : asArray<SourceBill>((srcRes.body as { bills?: unknown }).bills));
    setItems(
      isErr(itemRes.body)
        ? []
        : asArray<Record<string, unknown>>((itemRes.body as { items?: unknown }).items)
            .filter((i) => typeof i.id === 'string')
            .map((i) => ({ id: str(i.id), name: str(i.name, str(i.id)) })),
    );
    setLoading(false);
  }, [client, workspaceId]);

  const loadDetail = useCallback(
    async (voucherId: string) => {
      if (workspaceId === null) return;
      const getRes = await client.call('landed_cost_get', { workspaceId, voucherId });
      if (isErr(getRes.body)) {
        setDetail(null);
        setPreview(null);
        return;
      }
      const v = (getRes.body as unknown as { voucher: VoucherDetail }).voucher;
      setDetail(v);
      setManualPercent({});
      setEvvInput('');
      if (v.status === 'draft' && v.allocationMethod !== 'manual') {
        const prevRes = await client.call('landed_cost_allocate_preview', { workspaceId, voucherId });
        setPreview(isErr(prevRes.body) ? null : asArray<PreviewLine>((prevRes.body as { lines?: unknown }).lines));
      } else {
        setPreview(null);
      }
    },
    [client, workspaceId],
  );

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void client.call('settings_get', { workspaceId, key: 'landed_costs.estimates' }).then(
      ({ body }) => {
        const setting = isErr(body) ? undefined : (body as { setting?: { value?: unknown } }).setting;
        if (live) setEstimatesOn(setting?.value === 'on');
      },
      () => undefined,
    );
    void Promise.all(
      COMPONENT_TYPES.map((type) =>
        client.call('settings_get', { workspaceId, key: `landed_costs.default_method.${type}` }).then(
          ({ body }) => {
            const value = isErr(body) ? undefined : (body as { setting?: { value?: unknown } }).setting?.value;
            return [type, typeof value === 'string' ? value : 'by_value'] as const;
          },
          () => [type, 'by_value'] as const,
        ),
      ),
    ).then((pairs) => {
      if (live) setDefaultMethods(Object.fromEntries(pairs));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);

  useEffect(() => {
    if (deepVoucher !== null && deepVoucher !== '') setSelectedId(deepVoucher);
  }, [deepVoucher]);

  useEffect(() => {
    if (selectedId !== null) void loadDetail(selectedId);
    else {
      setDetail(null);
      setPreview(null);
    }
  }, [selectedId, loadDetail]);

  const refresh = useCallback(async () => {
    await loadList();
    if (selectedId !== null) await loadDetail(selectedId);
  }, [loadList, loadDetail, selectedId]);

  const run = useCallback(
    async (tool: string, input: Record<string, unknown>): Promise<string | null> => {
      if (workspaceId === null) return null;
      setWriteError(null);
      const res = await client.call(tool, { workspaceId, idempotencyKey: newKey(), ...input });
      if (isErr(res.body)) {
        setWriteError(res.body);
        return null;
      }
      await refresh();
      const voucher = (res.body as { voucher?: { id?: unknown } }).voucher;
      return voucher !== undefined && typeof voucher.id === 'string' ? voucher.id : 'ok';
    },
    [client, workspaceId, refresh],
  );

  // ek-lc-from-bill: a posted bill fills the first cost line, the currency and the rate.
  const pickBill = useCallback(
    (billId: string) => {
      const bill = sourceBills.find((b) => b.id === billId);
      setFormBill(bill === undefined ? NO_CHOICE : choiceOf(bill));
      if (bill === undefined) return;
      setFormCurrency(bill.currency);
      setFormRate(bill.fxRate ?? '');
      setFormCosts((costs) => {
        const [first, ...rest] = costs.length > 0 ? costs : [blankCost()];
        return [{ ...(first as CostDraft), amount: billAmount(bill) }, ...rest];
      });
    },
    [sourceBills, setFormBill, setFormCurrency, setFormRate, setFormCosts],
  );

  useEffect(() => {
    if (deepBillDone.current || deepBill === null || !mayWrite) return;
    if (!sourceBills.some((b) => b.id === deepBill)) return;
    deepBillDone.current = true;
    setLinkedBill(deepBill);
    setCreating(true);
  }, [deepBill, sourceBills, mayWrite]);

  /** The link is done with: the next voucher is not the bill's. */
  const leaveLink = useCallback(() => {
    setLinkedBill('');
    setParams(
      (now) => {
        const next = new URLSearchParams(now);
        next.delete('fromBill');
        return next;
      },
      { replace: true },
    );
  }, [setParams]);
  const startVoucher = () => {
    leaveLink();
    setCreating(true);
  };

  const effectiveMethod = formMethod !== '' ? formMethod : defaultMethodOf(formCosts.map((c) => c.componentType), defaultMethods);

  // ek-lc-weight: the measure a line splits by, in the item's unit: the one typed here, else the item's own.
  const measureOf = useCallback(
    (lineId: string, method: MeasureMethod): number | null => {
      const typed = formMeasures[lineId];
      if (typed !== undefined && typed.trim() !== '') {
        const text = normaliseDecimalCh(typed);
        const value = text === null ? NaN : Math.round(Number(text) * MEASURE_SCALE[method]);
        return Number.isInteger(value) && value > 0 ? value : null;
      }
      const line = shownLines.find((l) => l.id === lineId);
      const own = method === 'by_weight' ? line?.weightMilli : line?.volumeMilli;
      return typeof own === 'number' && Number.isInteger(own) && own > 0 ? own : null;
    },
    [formMeasures, shownLines],
  );

  const submitCreate = useCallback(async () => {
    if (formClrAcc.id === '') return;
    if (formLines.size === 0) {
      setWriteError({ ok: false, error: 'nothing_to_allocate' });
      return;
    }
    const costLines: Array<Record<string, unknown>> = [];
    for (const c of formCosts) {
      const amountMinor = parseAmountCh(c.amount);
      if (amountMinor === null || amountMinor <= 0) {
        setWriteError({ ok: false, error: 'invalid_amount' });
        return;
      }
      const line: Record<string, unknown> = { componentType: c.componentType, amountMinor };
      if (c.componentType === 'import_vat' && c.deductiblePercent.trim() !== '') {
        // The deducted share in percent, two places, to basis points (exact: hundredths of a percent).
        const bp = parseAmountCh(c.deductiblePercent);
        if (bp === null || bp > 10000) {
          setWriteError({ ok: false, error: 'invalid_input' });
          return;
        }
        line.deductibleShareBp = bp;
      }
      costLines.push(line);
    }
    const input: Record<string, unknown> = {
      costLines,
      targetGrLineIds: [...formLines],
      clearingAccountId: formClrAcc.id,
      currency: formCurrency,
    };
    // ek-lc-default-method: a method the person chose travels; otherwise the engine's default applies.
    if (formMethod !== '') input.allocationMethod = formMethod;
    if (isMeasureMethod(effectiveMethod)) {
      const field = effectiveMethod === 'by_weight' ? 'weightMilli' : 'volumeMilli';
      const targetMeasures: Record<string, Record<string, number>> = {};
      for (const lineId of formLines) {
        const measure = measureOf(lineId, effectiveMethod);
        if (measure === null) {
          setWriteError({ ok: false, error: 'missing_measure' });
          return;
        }
        targetMeasures[lineId] = { [field]: measure };
      }
      input.targetMeasures = targetMeasures;
    }
    if (formCurrency !== 'CHF') {
      const rate = normaliseDecimalCh(formRate);
      if (rate !== null) input.fxRate = rate;
    }
    if (formVarAcc.id !== '') input.varianceAccountId = formVarAcc.id;
    if (formBill.id !== '') input.sourceBillIds = [formBill.id];
    if (formEstimate.id === 'estimate') input.isEstimated = true;
    else if (formEstimate.id !== '') input.trueUpOfVoucherId = formEstimate.id;
    const created = await run('landed_cost_voucher_create', { ...input, idempotencyKey: kept.key() });
    if (created !== null) {
      setCreating(false);
      setLastAccount({ workspaceId, clr: formClrAcc });
      leaveLink();
      if (created !== 'ok') setSelectedId(created);
    }
  }, [formClrAcc, formLines, formCosts, formMethod, effectiveMethod, measureOf, formCurrency, formRate, formVarAcc, formBill, formEstimate, run, kept, leaveLink, workspaceId]);

  // The alertdialog "yes": run the pending write, then close the confirm. The drawer reopens with the
  // refreshed voucher.
  const confirmPending = useCallback(async () => {
    if (detail === null || pendingWrite === null) return;
    if (pendingWrite === 'confirm') {
      const input: Record<string, unknown> = { voucherId: detail.id };
      if (detail.allocationMethod === 'manual') {
        const shares: Record<string, number> = {};
        for (const tg of detail.targets) {
          const pct = parseAmountCh(manualPercent[tg.id] ?? '');
          shares[tg.id] = pct === null ? 0 : pct / 10000;
        }
        input.manualShares = shares;
      }
      await run('landed_cost_allocate_confirm', input);
    } else if (pendingWrite === 'reverse') {
      const reason = optionalReason(reverseReason);
      await run('landed_cost_reverse', reason === undefined ? { voucherId: detail.id } : { voucherId: detail.id, reason });
      setReverseReason('');
    } else {
      await run('landed_cost_voucher_cancel', { voucherId: detail.id });
    }
    setPendingWrite(null);
  }, [detail, pendingWrite, run, manualPercent, reverseReason]);

  const fileEvv = useCallback(async () => {
    if (detail === null || evvInput.trim() === '') return;
    await run('landed_cost_set_evv', { voucherId: detail.id, evvNumber: evvInput.trim() });
  }, [detail, evvInput, run]);

  const errorText = useMemo(
    () => (e: Err | null): string | undefined => (e === null ? undefined : refusalText(t, e, { own: 'landedCosts.errors', params: accountsIn(e), ...(Number((e as { closed?: number }).closed ?? 0) > 0 ? { keys: { setting_names_other_account: 'landedCosts.errors.setting_names_other_account_closed' } } : {}) })),
    [t],
  );

  // The drawer's allocation table: the live preview while draft, else the persisted targets. All
  // figures render verbatim from the read verb; the allocation math is the engine's.
  const allocRows: AllocRow[] =
    preview !== null
      ? preview.map((l) => ({
          targetId: l.targetId,
          itemId: l.itemId,
          baseValueMinor: l.baseValueMinor,
          allocatedMinor: l.allocatedMinor,
          unitImpactMinor: l.unitImpactMinor,
        }))
      : (detail?.targets ?? []).map((tg) => ({
          targetId: tg.id,
          itemId: tg.itemId,
          baseValueMinor: tg.baseValueMinor,
          allocatedMinor: tg.allocatedMinor,
          unitImpactMinor: tg.unitImpactMinor,
        }));

  // itemId -> human name, for the allocation table (the read model carries no name). Cosmetic only.
  const itemNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const it of items) m.set(it.id, it.name);
    return m;
  }, [items]);

  const manualDraft = detail !== null && detail.status === 'draft' && detail.allocationMethod === 'manual';

  const allocColumns: DataTableColumn<AllocRow>[] = [
    {
      key: 'item',
      name: true,
      header: t('landedCosts.col.item'),
      // Humanize the raw itemId: show the item name, with the raw id surviving as a real tooltip
      // (aria-describedby, hover + focus, Escape-dismissible; never the title attribute). When the
      // id does not resolve (items unread or unknown), fall back to the raw id itself, plain.
      render: (l) => {
        const name = itemNameById.get(l.itemId);
        return name === undefined ? (
          l.itemId
        ) : (
          <Tooltip content={t('landedCosts.itemIdTooltip', { id: l.itemId })}>
            <span>{name}</span>
          </Tooltip>
        );
      },
    },
    { key: 'baseValue', header: t('landedCosts.col.baseValue'), numeric: true, render: (l) => chf(l.baseValueMinor) },
    ...(manualDraft
      ? [
          {
            key: 'share',
            header: t('landedCosts.col.share'),
            numeric: true,
            render: (l: AllocRow) => (
              <input
                className="field lc-share"
                inputMode="decimal"
                aria-label={t('landedCosts.form.shareFor', { item: itemNameById.get(l.itemId) ?? l.itemId })}
                value={manualPercent[l.targetId] ?? ''}
                onChange={(e) => setManualPercent((m) => ({ ...m, [l.targetId]: e.target.value }))}
                placeholder="0"
              />
            ),
          } satisfies DataTableColumn<AllocRow>,
        ]
      : [
          { key: 'allocated', header: t('landedCosts.col.allocated'), numeric: true, render: (l: AllocRow) => chf(l.allocatedMinor) } satisfies DataTableColumn<AllocRow>,
          { key: 'unitImpact', header: t('landedCosts.col.unitImpact'), numeric: true, render: (l: AllocRow) => chf(l.unitImpactMinor) } satisfies DataTableColumn<AllocRow>,
        ]),
  ];

  // The create form's receipt lines (ek-lc-picker, ek-lc-many): a checkbox per posted line; a line an
  // allocated voucher already holds is shown, disabled, so the person sees why it is not offered.
  const lineColumns: DataTableColumn<SourceLine>[] = [
    { key: 'receipt', header: t('landedCosts.col.receipt'), render: (l) => l.grNumber },
    { key: 'item', name: true, header: t('landedCosts.col.item'), render: (l) => l.itemName ?? l.itemId },
    { key: 'qty', header: t('landedCosts.col.qty'), numeric: true, render: (l) => String(l.qty) },
    { key: 'value', header: t('landedCosts.col.baseValue'), numeric: true, render: (l) => chf(l.valueMinor) },
    { key: 'held', header: t('landedCosts.col.heldBy'), render: (l) => l.heldBy ?? '' },
  ];
  // ek-lc-weight: under by weight / by volume each picked line shows its measure, the item's or one to type.
  if (isMeasureMethod(effectiveMethod)) {
    const method = effectiveMethod;
    const scale = MEASURE_SCALE[method];
    lineColumns.push({
      key: 'measure',
      header: t(`landedCosts.col.${method === 'by_weight' ? 'weightKg' : 'volumeL'}`),
      numeric: true,
      render: (l) => {
        const own = method === 'by_weight' ? l.weightMilli : l.volumeMilli;
        const placeholder = typeof own === 'number' && own > 0 ? String(own / scale) : '';
        return (
          <input
            className="field field--measure"
            inputMode="decimal"
            disabled={!formLines.has(l.id)}
            aria-label={t(`landedCosts.form.${method === 'by_weight' ? 'weightOf' : 'volumeOf'}`, { receipt: l.grNumber, item: l.itemName ?? l.itemId })}
            value={formMeasures[l.id] ?? placeholder}
            onChange={(e) => setFormMeasures((m) => ({ ...m, [l.id]: e.target.value }))}
          />
        );
      },
    });
  }

  const accountOptions = useMemo(
    () => [{ value: '', label: '·' }, ...accounts.map((a) => ({ value: a.id, label: `${a.number} ${a.name}` }))],
    [accounts],
  );

  const estimateOptions = [
    { value: '', label: t('landedCosts.form.estimateActual') },
    { value: 'estimate', label: t('landedCosts.form.estimateNew') },
    ...rows
      .filter((r) => r.isEstimated === true && r.status === 'allocated')
      .map((r) => ({ value: r.id, label: t('landedCosts.form.estimateClears', { number: r.number }) })),
  ];

  const updateCost = (key: string, patch: Partial<CostDraft>): void =>
    setFormCosts((costs) => costs.map((c) => (c.key === key ? { ...c, ...patch } : c)));

  // The disabled-create reason is exposed as a VISIBLE lock-note associated by aria-describedby, never
  // a hover-only `title` (DESIGN.md: real tooltips, never the title attribute; a lock is a fact stated
  // beside the control, reachable by focus, hover and touch). The note renders below the header.
  const createReasonId = 'lc-create-reason';
  const headerActions = (
    <button
      type="button"
      className="btn btn--primary"
      disabled={!mayWrite}
      aria-describedby={mayWrite ? undefined : createReasonId}
      onClick={() => (creating ? setCreating(false) : startVoucher())}
    >
      {t('landedCosts.create')}
    </button>
  );

  if (workspaceId === null) return <NoWorkspaceState />;

  const hasImportVat = detail !== null && detail.lines.some((l) => l.componentType === 'import_vat');

  return (
    <div className="landed-costs">
      {embedded ? (
        <div className="einkauf-tool">{headerActions}</div>
      ) : (
        <SurfaceHeader title={t('landedCosts.title')} help={<SurfaceHelp surface="LandedCosts" />} actions={<>{headerActions}<TableGear /></>} {...list.count} />
      )}

      <FilterBar
        searchValue={search}
        onSearchChange={setSearch}
        searchLabel={t('landedCosts.search')}
        searchPlaceholder={t('landedCosts.search')}
      />

      {!mayWrite ? (
        <p id={createReasonId} className="lock-note">
          {t('landedCosts.needsPermission')}
        </p>
      ) : null}

      <DetailDrawer
        open={creating && mayWrite}
        onClose={() => setCreating(false)}
        title={t('landedCosts.create')}
        closeLabel={t('landedCosts.close')}
        kept={kept}
        footer={
          <button type="button" className="btn btn--primary" onClick={() => void submitCreate()}>
            {t('landedCosts.form.submit')}
          </button>
        }
      >
        {writeError !== null ? <ErrorBanner error={writeError} message={errorText(writeError)} /> : null}
        <div className="form-stack">
          {sourceBills.length > 0 || formBill.id !== '' ? (
            <Field label={t('landedCosts.form.fromBill')}>
              <Select
                value={formBill.id}
                disabled={linkedBill !== ''}
                onChange={pickBill}
                options={withHeldChoice([{ value: '', label: '·' }, ...sourceBills.map(choiceOf).map((b) => ({ value: b.id, label: b.label }))], formBill)}
                ariaLabel={t('landedCosts.form.fromBill')}
              />
            </Field>
          ) : null}
          {formCosts.map((c, i) => (
            <div className="form-line" key={c.key}>
              <Field label={t('landedCosts.form.component')} size="short">
                <Select
                  value={c.componentType}
                  onChange={(v) => updateCost(c.key, { componentType: v })}
                  options={COMPONENT_TYPES.map((x) => ({ value: x, label: t(`landedCosts.component.${x}`) }))}
                  ariaLabel={t('landedCosts.form.component')}
                />
              </Field>
              <Field label={t('landedCosts.form.amount', { currency: formCurrency })} size="amount">
                <input className="field" inputMode="decimal" value={c.amount} onChange={(e) => updateCost(c.key, { amount: e.target.value })} placeholder="0.00" />
              </Field>
              {c.componentType === 'import_vat' ? (
                <Field
                  label={t('landedCosts.form.deductiblePercent')}
                  size="code"
                  explain="importVat"
                >
                  <input className="field" inputMode="decimal" value={c.deductiblePercent} onChange={(e) => updateCost(c.key, { deductiblePercent: e.target.value })} placeholder="0" />
                </Field>
              ) : null}
              {formCosts.length > 1 ? (
                <IconButton
                  icon="remove"
                  small
                  context={t('landedCosts.form.costLine', { n: i + 1 })}
                  onClick={() => setFormCosts((costs) => costs.filter((x) => x.key !== c.key))}
                />
              ) : null}
            </div>
          ))}
          <div className="form-line">
            <IconButton icon="add" small context={t('landedCosts.form.addCostLine')} onClick={() => setFormCosts((costs) => [...costs, blankCost('insurance')])} />
          </div>
          <div className="form-line">
            <Field label={t('landedCosts.form.currency')} size="code">
              <Select
                value={formCurrency}
                onChange={setFormCurrency}
                options={(CURRENCIES as readonly string[]).includes(formCurrency) ? CURRENCIES.map((x) => ({ value: x, label: x })) : [...CURRENCIES, formCurrency].map((x) => ({ value: x, label: x }))}
                ariaLabel={t('landedCosts.form.currency')}
              />
            </Field>
            {formCurrency !== 'CHF' ? (
              <Field label={t('landedCosts.form.fxRate')} size="code">
                <input className="field" inputMode="decimal" value={formRate} onChange={(e) => setFormRate(e.target.value)} placeholder="0.0000" />
              </Field>
            ) : null}
            <Field label={t('landedCosts.form.method')} size="short">
              <Select
                value={effectiveMethod}
                onChange={setFormMethod}
                options={METHODS.map((m) => ({ value: m, label: t(`landedCosts.method.${m}`) }))}
                ariaLabel={t('landedCosts.form.method')}
              />
            </Field>
          </div>
          <DataTable
            columns={lineColumns}
            rows={shownLines}
            rowKey={(l) => l.id}
            caption={t('landedCosts.form.receiptLines')}
            selection={{
              isSelected: (l) => formLines.has(l.id),
              onToggle: (l) => setPicked((now) => (now.some((p) => p.id === l.id) ? now.filter((p) => p.id !== l.id) : [...now, l])),
              label: (l) => t('landedCosts.form.pickLine', { receipt: l.grNumber, item: l.itemName ?? l.itemId }),
              isDisabled: (l) => l.heldBy !== null && !formLines.has(l.id),
              allLabel: t('landedCosts.form.pickAll'),
              onToggleAll: (next) => setPicked(next ? sourceLines.filter((l) => l.heldBy === null) : []),
            }}
          />
          <Field label={t('landedCosts.form.clearingAccount')}>
            <Select value={formClrAcc.id} onChange={(id) => setFormClrAcc(choiceFrom(accountOptions, id))} options={withHeldChoice(accountOptions, formClrAcc)} ariaLabel={t('landedCosts.form.clearingAccount')} />
          </Field>
          <Field label={t('landedCosts.form.varianceAccount')} explain="varianceAccount">
            <Select value={formVarAcc.id} onChange={(id) => setFormVarAcc(choiceFrom(accountOptions, id))} options={withHeldChoice(accountOptions, formVarAcc)} ariaLabel={t('landedCosts.form.varianceAccount')} />
          </Field>
          {estimateShown ? (
            <Field label={t('landedCosts.form.estimate')}>
              <Select
                value={formEstimate.id}
                onChange={(id) => setFormEstimate(choiceFrom(estimateOptions, id))}
                options={withHeldChoice(estimateOptions, formEstimate)}
                ariaLabel={t('landedCosts.form.estimate')}
              />
            </Field>
          ) : null}
        </div>
      </DetailDrawer>

      {writeError !== null && !creating && detail === null ? <ErrorBanner error={writeError} message={errorText(writeError)} /> : null}

      <DataTable
        list={list}
        caption={t('landedCosts.list.caption')}
        loading={loading}
        error={loadError ?? undefined}
        onRetry={() => void loadList()}
        skeletonRows={5}
        onRowClick={(r) => setSelectedId(r.id)}
        rowLabel={(r) => r.number}
        isRowCurrent={(r) => r.id === selectedId}
        rowClassName={(r) => (r.status === 'reversed' || r.status === 'cancelled' ? 'lc-row--reversed' : undefined)}
        emptyState={
          search.trim() !== '' ? (
            <EmptyState title={t('landedCosts.empty')} filtered={{ onClear: () => setSearch(''), clearLabel: t('landedCosts.clearSearch') }} />
          ) : (
            <EmptyState title={t('landedCosts.empty')} {...(mayWrite ? { action: { label: t('landedCosts.create'), onClick: startVoucher } } : {})} />
          )
        }
      />

      <DetailDrawer
        open={detail !== null}
        onClose={() => setSelectedId(null)}
        title={detail !== null ? `${detail.number} · ${t(`landedCosts.status.${detail.status}`)}` : ''}
        closeLabel={t('landedCosts.close')}
        // While the alertdialog confirm is open, the drawer stands its trap and Escape down so the
        // child dialog owns focus and a stray Escape closes only the confirm.
        trapActive={pendingWrite === null}
        footer={
          detail !== null ? (
            <>
              {detail.journalEntryId !== null ? (
                <span className="lc-journal">
                  {t('landedCosts.journal')}: {detail.journalEntryId}
                </span>
              ) : null}
              {/* K-08: Stornieren and Verwerfen are destructive, so they live in the foot's overflow (each
                  still asks first); capitalising is the commit of a money write behind its confirm, the
                  one role of the tint. */}
              {detail.status === 'allocated' && mayCancel ? (
                <OverflowMenu
                  label={t('landedCosts.moreActions', { number: detail.number })}
                  items={[{ key: 'reverse', label: t('landedCosts.reverse'), danger: true, onSelect: () => setPendingWrite('reverse') }]}
                />
              ) : null}
              {detail.status === 'draft' && mayWrite ? (
                <OverflowMenu
                  label={t('landedCosts.moreActions', { number: detail.number })}
                  items={[{ key: 'discard', label: t('landedCosts.discard'), danger: true, onSelect: () => setPendingWrite('discard') }]}
                />
              ) : null}
              {detail.status === 'draft' && mayWrite ? (
                <button type="button" className="btn btn--accent" data-money-commit="landed_cost_allocate_confirm" onClick={() => setPendingWrite('confirm')}>
                  {t('landedCosts.confirm')}
                </button>
              ) : null}
            </>
          ) : undefined
        }
      >
        {detail !== null && writeError !== null && pendingWrite === null && !creating ? (
          <ErrorBanner error={writeError} message={errorText(writeError)} />
        ) : null}
        {detail !== null ? (
          <DataTable
            columns={allocColumns}
            rows={allocRows}
            rowKey={(l) => l.targetId}
            caption={t('landedCosts.detail.caption')}
            emptyState={<EmptyState title={t('landedCosts.detail.empty')} />}
          />
        ) : null}
        {detail !== null && hasImportVat && detail.status !== 'cancelled' ? (
          <div className="form-line lc-evv">
            {detail.evvNumber !== null && detail.evvNumber !== undefined && detail.evvNumber !== '' ? (
              <Field label={t('landedCosts.evv.label')} size="name">
                <span>{detail.evvNumber}</span>
              </Field>
            ) : (
              <>
                <Field label={t('landedCosts.evv.label')} size="name">
                  <input className="field" value={evvInput} onChange={(e) => setEvvInput(e.target.value)} disabled={!mayWrite} />
                </Field>
                {mayWrite ? <IconButton icon="done" small context={t('landedCosts.evv.save')} onClick={() => void fileEvv()} /> : null}
              </>
            )}
          </div>
        ) : null}
      </DetailDrawer>

      <Modal
        open={pendingWrite !== null}
        onClose={() => setPendingWrite(null)}
        role={ALERT_DIALOG}
        title={
          pendingWrite === 'reverse'
            ? t('landedCosts.reverseDialog.title')
            : pendingWrite === 'discard'
              ? t('landedCosts.discardDialog.title')
              : t('landedCosts.confirmDialog.title')
        }
        closeLabel={t('landedCosts.confirmDialog.cancel')}
        describedById="lc-confirm-body"
        footer={
          <>
            <button type="button" className="btn btn--secondary" onClick={() => setPendingWrite(null)}>
              {t('landedCosts.confirmDialog.cancel')}
            </button>
            <button
              type="button"
              className={pendingWrite === 'confirm' ? 'btn btn--accent' : 'btn btn--danger'}
              data-money-commit={pendingWrite === 'confirm' ? 'landed_cost_allocate_confirm' : undefined}
              onClick={() => void confirmPending()}
            >
              {pendingWrite === 'reverse' ? t('landedCosts.reverse') : pendingWrite === 'discard' ? t('landedCosts.discard') : t('landedCosts.confirm')}
            </button>
          </>
        }
      >
        <div id="lc-confirm-body">
          <p>
            {pendingWrite === 'reverse'
              ? t('landedCosts.reverseDialog.body')
              : pendingWrite === 'discard'
                ? t('landedCosts.discardDialog.body')
                : t('landedCosts.confirmDialog.body', { total: detail !== null ? chf(detail.totalCostMinor) : '' })}
          </p>
          {/* C4: the shared consequence line. It renders nothing while the landed_cost verbs carry a
              null dialCapability (NEEDS-ENGINE-DATA), and lights up automatically if one is added. */}
          {pendingWrite !== 'discard' ? (
            <ConsequenceLine verb={pendingWrite === 'reverse' ? 'landed_cost_reverse' : 'landed_cost_allocate_confirm'} />
          ) : null}
        </div>
        {pendingWrite === 'reverse' && askReason ? (
          <Field label={t('landedCosts.reverseDialog.reason')} id="lc-reverse-reason">
            <input className="field" id="lc-reverse-reason" value={reverseReason} onChange={(e) => setReverseReason(e.target.value)} />
          </Field>
        ) : null}
        {pendingWrite !== null && writeError !== null ? <ErrorBanner error={writeError} message={errorText(writeError)} /> : null}
      </Modal>
    </div>
  );
}
