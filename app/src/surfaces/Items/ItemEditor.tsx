/**
 * ItemEditor, the form of a single item (D00 §6, extending A09's US-A09.2), drawn two ways:
 *
 *  - `presentation="page"` (D228 point 8, the owner's pick "Artikelseite", `items.record_open = page`): the head
 *    (title, status, Artikelnummer, Art, Kategorie), the form card left (Texte, Verkauf, Varianten, Einkauf, Eigene
 *    Felder, Notiz), the side column right (Lager, Zahlen, Verlauf), and the save bar once a value changed. On a
 *    phone it is one column with the side cards after the form (CSS). `ItemPage` loads the record and hands in the
 *    crumb and the read-only blocks (`side`).
 *  - `presentation="drawer"` (`items.record_open = sheet`): the same groups in a sheet from the right.
 *
 * Collects the A09 fields (name, sales price as integer Rappen via P2, currency, a default VAT code from A05, a
 * revenue account restricted to A01 income accounts), the D00 master fields (SKU, kind, unit, cost price,
 * category, the stock dials) and US-D00.10's description, note and draft state. A variant preselects and inherits
 * its parent's defaults (the engine copies them at creation). Create calls `create_item`; edit calls `update_item`
 * with a patch. Structured rejections surface inline on their field (spec §6 error state).
 *
 * G23 (D230), THE FORM LAYOUT: the groups are the `item` form's groups (`forms_get`), drawn in the workspace's
 * order; a hidden group (by the workspace, by the standard, or by this person) is left out, its values still sent
 * as they are, never emptied; a required field is marked and blocks Speichern while empty; a new item starts with
 * the form's prefill. A group with a `presence` shows only when the item has it (variants, custom fields). Verkauf
 * is locked: no layout hides the output VAT code or the revenue account.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { PageViewMenu } from '../../components/PageViewMenu';
import { FormHide, hideableGroups, useHiddenGroups } from './FormHide';
import { usePref } from '../../lib/prefs';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useI18n, useT } from '../../i18n';
import { ErrorBanner } from '../../components/states';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Select } from '../../components/Select';
import { Field } from '../../components/Field';
import { IconButton } from '../../components/IconButton';
import { Status } from '../../components/Status';
import type { Err } from '../../lib/client';
import {
  CURRENCIES,
  ITEM_KINDS,
  ITEM_STATUSES,
  ITEM_UNITS,
  ITEM_STOCK_TYPES,
  BLOCK_LEVELS,
  idemKey,
  isExpenseAccount,
  isIncomeAccount,
  isPurchaseCode,
  marginFacts,
  minorToInput,
  parseAmountToMinor,
  parseWholeQty,
  type Account,
  type Category,
  type Item,
  type VatCode,
} from './model';

/** G23: the `item` form as `forms_get` answers it (the parts this editor reads). */
export interface ItemForm {
  groups: {
    key: string;
    label: { en: string; 'de-CH': string };
    hiddenBy: 'workspace' | 'standard' | 'person' | null;
    personMayHide: boolean;
    presence?: string | null;
    fields: { key: string; requiredBy: 'form' | 'workspace' | null; prefill: string | null }[];
  }[];
}

/**
 * The standard groups of the `item` form (`src/core/customization/forms/defs.ts`), until it loads, and the ones the
 * standard keeps off. A read-only group (Varianten, Zahlen, Verlauf, Eigene Felder) draws only what `side` hands in.
 */
export const STANDARD_GROUPS = ['basics', 'category', 'texts', 'sales', 'purchase', 'stock', 'options', 'figures', 'history', 'custom_fields', 'note', 'set_components'];
const STANDARD_OFF = ['note'];

/** The page's two columns (D228 point 8): what describes and sells the item left, its state right. */
export const SIDE_GROUPS = ['stock', 'figures', 'history'];
/** In the page head, not a card: the name, the Artikelnummer, the Art, the Kategorie. */
const HEAD_GROUPS = ['basics', 'category'];

export interface ItemEditorProps {
  mode: 'create' | 'edit';
  workspaceId: string;
  accounts: Account[];
  vatCodes: VatCode[];
  categories: Category[];
  /** The item being edited. Ignored in create mode. */
  item?: Item;
  /** When set, create mode is creating a VARIANT of this parent (D00 US-D00.2). */
  variantOf?: Item;
  baseCurrency: string;
  onClose: () => void;
  /** After a write; a create hands back the new item. */
  onSaved: (saved?: Item) => void;
  /** `drawer` (default, `items.record_open = sheet`) or `page` (the owner's pick). */
  presentation?: 'drawer' | 'page';
  /** Page only: the crumb line (back, previous and next, the record menu). */
  crumb?: ReactNode;
  /** The read-only group bodies (`options`, `figures`, `history`, `custom_fields`, the stock on hand). */
  side?: Partial<Record<string, ReactNode>>;
  /** Which presence-gated groups the item has (`variants`, `custom_fields`). */
  presence?: readonly string[];
  /** Page only: the fields that hold unsaved typing, named as the item history names them. */
  onUnsaved?: (fields: string[]) => void;
  /** Page only: the field a put-back wrote; the next reload shows it, typed over or not. */
  putBack?: { current: string | null };
}

/** Form fields the item history names otherwise. Lagerführung follows the stock type there. */
const HISTORY_FIELD: Readonly<Record<string, string>> = {
  price: 'defaultUnitPriceMinor',
  costPrice: 'costPriceMinor',
  taxCode: 'defaultTaxCode',
  trackStock: 'stockType',
  reorderPoint: 'reorderPointQty',
};

export function ItemEditor({
  mode,
  workspaceId,
  accounts,
  vatCodes,
  categories,
  item,
  variantOf,
  baseCurrency,
  onClose,
  onSaved,
  presentation = 'drawer',
  crumb,
  side = {},
  presence = [],
  onUnsaved,
  putBack,
}: ItemEditorProps) {
  const t = useT();
  const { locale } = useI18n();
  const labelOf = (l: { en: string; 'de-CH': string }) => (locale === 'en' ? l.en : l['de-CH']);
  const client = useClient();
  const [marginView] = usePref<string>('items.margin_view');

  // G23: the item form as this workspace and this person see it. Until it loads, the standard form.
  const [form, setForm] = useState<ItemForm | null>(null);
  const { mine } = useHiddenGroups();
  useEffect(() => {
    let live = true;
    void client.call('forms_get', { workspaceId, entityKind: 'item' }).then(({ body }) => {
      if (live && !isErr(body)) setForm((body as unknown as { form: ItemForm }).form);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  const groupOrder = form?.groups.map((g) => g.key) ?? STANDARD_GROUPS;
  const isHidden = (key: string): boolean => {
    const g = form?.groups.find((x) => x.key === key);
    if (g === undefined) return form === null && STANDARD_OFF.includes(key);
    if (g.presence !== undefined && g.presence !== null && !presence.includes(g.presence)) return true;
    return g.hiddenBy === 'workspace' || g.hiddenBy === 'standard' || (g.personMayHide && mine.includes(key));
  };
  const requiredByForm = new Set(
    (form?.groups ?? []).flatMap((g) => g.fields.filter((f) => f.requiredBy === 'workspace').map((f) => f.key)),
  );
  const prefill = (field: string): string | null =>
    form?.groups.flatMap((g) => g.fields).find((f) => f.key === field)?.prefill ?? null;
  const [requiredErrors, setRequiredErrors] = useState<Set<string>>(new Set());

  // A new variant seeds its editable fields from the parent so the operator sees the inherited values;
  // the engine snapshots them regardless of what is sent.
  const seed = mode === 'edit' ? item : variantOf;
  const initial = useMemo(
    () => ({
      name: mode === 'edit' ? item?.name ?? '' : '',
      sku: mode === 'edit' ? item?.sku ?? '' : '',
      kind: seed?.kind ?? '',
      price: seed !== undefined ? minorToInput(seed.defaultUnitPriceMinor) : '',
      costPrice: seed?.costPriceMinor !== undefined && seed?.costPriceMinor !== null ? minorToInput(seed.costPriceMinor) : '',
      currency: seed?.currency ?? baseCurrency,
      taxCode: seed?.defaultTaxCode ?? '',
      revenueAccountId: seed?.revenueAccountId ?? '',
      expenseAccountId: seed?.expenseAccountId ?? '',
      purchaseTaxCode: seed?.purchaseTaxCode ?? '',
      unit: seed?.unit ?? '',
      categoryId: seed?.categoryId ?? '',
      trackStock: seed?.trackStock === true,
      reorderPoint: seed?.reorderPointQty !== undefined && seed?.reorderPointQty !== null ? String(seed.reorderPointQty) : '',
      description: seed?.description ?? '',
      note: mode === 'edit' ? item?.note ?? '' : '',
      status: mode === 'edit' ? item?.status ?? 'active' : 'active',
      // D00 G3: '' on a new item means "as Lagerführung says" (the engine derives it).
      stockType: mode === 'edit' ? item?.stockType ?? '' : '',
      isSold: mode === 'edit' ? item?.isSold !== false : true,
      isPurchased: mode === 'edit' ? item?.isPurchased !== false : true,
      saleBlock: mode === 'edit' ? item?.saleBlock ?? 'none' : 'none',
      saleBlockReason: mode === 'edit' ? item?.saleBlockReason ?? '' : '',
    }),
    // The record identity, not every render: a reload after a save re-seeds the form.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mode, item, variantOf, baseCurrency],
  );

  const [name, setName] = useState(initial.name);
  const [sku, setSku] = useState(initial.sku);
  const [kind, setKind] = useState(initial.kind);
  const [price, setPrice] = useState(initial.price);
  const [costPrice, setCostPrice] = useState(initial.costPrice);
  // Typed here, also when it is the amount that stood there: only then the cost is sent (it replaces the exact one learned
  // from an order, which a save of another field must keep).
  const [costTyped, setCostTyped] = useState(false);
  const [currency, setCurrency] = useState(initial.currency);
  const [taxCode, setTaxCode] = useState(initial.taxCode);
  const [revenueAccountId, setRevenueAccountId] = useState(initial.revenueAccountId);
  const [expenseAccountId, setExpenseAccountId] = useState(initial.expenseAccountId);
  const [purchaseTaxCode, setPurchaseTaxCode] = useState(initial.purchaseTaxCode);
  const [unit, setUnit] = useState(initial.unit);
  const [categoryId, setCategoryId] = useState(initial.categoryId);
  const [trackStock, setTrackStock] = useState(initial.trackStock);
  const [reorderPoint, setReorderPoint] = useState(initial.reorderPoint);
  const [description, setDescription] = useState(initial.description);
  const [note, setNote] = useState(initial.note);
  const [status, setStatus] = useState(initial.status);
  const [stockType, setStockType] = useState(initial.stockType);
  const [isSold, setIsSold] = useState(initial.isSold);
  const [isPurchased, setIsPurchased] = useState(initial.isPurchased);
  const [saleBlock, setSaleBlock] = useState(initial.saleBlock);
  const [saleBlockReason, setSaleBlockReason] = useState(initial.saleBlockReason);

  const entered: typeof initial = {
    name, sku, kind, price, costPrice, currency, taxCode, revenueAccountId, expenseAccountId, purchaseTaxCode, unit, categoryId, trackStock, reorderPoint, description, note, status, stockType, isSold, isPurchased, saleBlock, saleBlockReason,
  };
  const setters: { [K in keyof typeof initial]: (value: (typeof initial)[K]) => void } = {
    name: setName,
    sku: setSku,
    kind: setKind,
    price: setPrice,
    costPrice: setCostPrice,
    currency: setCurrency,
    taxCode: setTaxCode,
    revenueAccountId: setRevenueAccountId,
    expenseAccountId: setExpenseAccountId,
    purchaseTaxCode: setPurchaseTaxCode,
    unit: setUnit,
    categoryId: setCategoryId,
    trackStock: setTrackStock,
    reorderPoint: setReorderPoint,
    description: setDescription,
    note: setNote,
    status: setStatus,
    stockType: setStockType,
    isSold: setIsSold,
    isPurchased: setIsPurchased,
    saleBlock: setSaleBlock,
    saleBlockReason: setSaleBlockReason,
  };
  /** What the form was last seeded with (or saved as): a field that differs from it holds typing nobody saved. */
  const seeded = useRef(initial);
  const seedField = <K extends keyof typeof initial>(key: K) => setters[key](initial[key]);
  const fieldKeys = Object.keys(setters) as (keyof typeof initial)[];
  const restore = () => {
    fieldKeys.forEach(seedField);
    setCostTyped(false);
  };
  // A reloaded record (after a save, a status change, a value put back) re-seeds the page form. What was typed and not
  // saved stays, except the field a put-back named: the person agreed there to let the typing go.
  useEffect(() => {
    if (presentation !== 'page') return;
    const taken = putBack?.current ?? null;
    for (const key of fieldKeys) if (entered[key] === seeded.current[key] || (HISTORY_FIELD[key] ?? key) === taken) seedField(key);
    seeded.current = initial;
    if (taken === 'costPriceMinor') setCostTyped(false); // the cost put back is the record's, not typing
    if (putBack !== undefined) putBack.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial]);
  const unsaved = fieldKeys.filter((key) => entered[key] !== initial[key]).map((key) => HISTORY_FIELD[key] ?? key).join(' ');
  useEffect(() => {
    onUnsaved?.(unsaved === '' ? [] : unsaved.split(' '));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unsaved]);

  // G23: a new item (not a variant, which inherits its parent) starts with the form's prefill.
  useEffect(() => {
    if (mode !== 'create' || variantOf !== undefined || form === null) return;
    const k = prefill('kind');
    const u = prefill('unit');
    const s = prefill('status');
    if (k !== null) setKind((cur) => (cur === '' ? k : cur));
    if (u !== null) setUnit((cur) => (cur === '' ? u : cur));
    if (s !== null) setStatus(s);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form]);

  const [nameError, setNameError] = useState<string | null>(null);
  const [skuError, setSkuError] = useState<string | null>(null);
  const [unitError, setUnitError] = useState<string | null>(null);
  const [priceError, setPriceError] = useState<string | null>(null);
  const [costPriceError, setCostPriceError] = useState<string | null>(null);
  const [taxError, setTaxError] = useState<string | null>(null);
  const [revenueError, setRevenueError] = useState<string | null>(null);
  const [expenseError, setExpenseError] = useState<string | null>(null);
  const [purchaseTaxError, setPurchaseTaxError] = useState<string | null>(null);
  const [stockError, setStockError] = useState<string | null>(null);
  const [textError, setTextError] = useState<string | null>(null);
  const [formError, setFormError] = useState<Err | null>(null);
  const [saving, setSaving] = useState(false);

  // US-D00.71: the number a new item gets while its field stays empty; null when numbers are not given automatically.
  const [nextSku, setNextSku] = useState<string | null>(null);
  useEffect(() => {
    if (mode !== 'create') return;
    let live = true;
    void client.call('item_number_ranges', { workspaceId, ...(kind !== '' ? { kind } : {}), ...(categoryId !== '' ? { categoryId } : {}) }).then(({ body }) => {
      if (live) setNextSku(isErr(body) ? null : ((body as { nextNumber?: string | null }).nextNumber ?? null));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, mode, kind, categoryId]);

  const incomeAccounts = accounts.filter(isIncomeAccount);
  const purchaseAccounts = accounts.filter(isExpenseAccount);
  const purchaseCodes = vatCodes.filter(isPurchaseCode);
  const isService = kind === 'service';

  // The fields that differ from what was loaded, by their own label (the save bar names them).
  const changed: string[] = [];
  if (name !== initial.name) changed.push(t('item.name'));
  if (sku !== initial.sku) changed.push(t('item.field.sku'));
  if (kind !== initial.kind) changed.push(t('item.field.kind'));
  if (price !== initial.price) changed.push(t('item.field.sales_price'));
  if (costPrice !== initial.costPrice) changed.push(t('item.field.cost_price'));
  if (currency !== initial.currency) changed.push(t('item.currency'));
  if (taxCode !== initial.taxCode) changed.push(t('item.taxCode'));
  if (revenueAccountId !== initial.revenueAccountId) changed.push(t('item.revenueAccount'));
  if (expenseAccountId !== initial.expenseAccountId) changed.push(t('item.expenseAccount'));
  if (purchaseTaxCode !== initial.purchaseTaxCode) changed.push(t('item.purchaseTaxCode'));
  if (unit !== initial.unit) changed.push(t('item.field.unit'));
  if (categoryId !== initial.categoryId) changed.push(t('item.field.category'));
  if (trackStock !== initial.trackStock || reorderPoint !== initial.reorderPoint) changed.push(t('item.field.track_stock'));
  if (description !== initial.description) changed.push(t('item.field.description'));
  if (note !== initial.note) changed.push(t('item.field.note'));
  if (stockType !== initial.stockType) changed.push(t('item.field.stock_type'));
  if (isSold !== initial.isSold) changed.push(t('item.field.is_sold'));
  if (isPurchased !== initial.isPurchased) changed.push(t('item.field.is_purchased'));
  if (saleBlock !== initial.saleBlock || saleBlockReason !== initial.saleBlockReason) changed.push(t('item.field.sale_block'));

  // A09 stored `unit` as free text and D00 narrowed it to ITEM_UNITS, so an item written before that
  // can hold a word the picker does not offer. Rendering it as its own option is what makes the
  // narrowing visible instead of destructive (the engine accepts it back unchanged).
  const legacyUnit = unit !== '' && !(ITEM_UNITS as readonly string[]).includes(unit) ? unit : null;

  async function handleSave(nextStatus?: string) {
    setNameError(null);
    setSkuError(null);
    setUnitError(null);
    setPriceError(null);
    setCostPriceError(null);
    setTaxError(null);
    setRevenueError(null);
    setExpenseError(null);
    setPurchaseTaxError(null);
    setStockError(null);
    setTextError(null);
    setFormError(null);
    setRequiredErrors(new Set());

    const trimmedName = name.trim();
    const priceMinor = parseAmountToMinor(price);
    const costMinor = costPrice.trim() === '' ? null : parseAmountToMinor(costPrice);
    // Whole units, the stock ledger's unit (lg-use-qty-unit): a fraction is refused beside the field.
    const reorderQty = reorderPoint.trim() === '' ? null : parseWholeQty(reorderPoint);
    let invalid = false;
    if (trimmedName === '') {
      setNameError(t('item.nameRequired'));
      invalid = true;
    }
    if (priceMinor === null) {
      setPriceError(t('item.priceRequired'));
      invalid = true;
    }
    // On the EINSTANDSPREIS field, not on the Verkaufspreis (D15/C3): the reason sits beside its field.
    if (costPrice.trim() !== '' && costMinor === null) {
      setCostPriceError(t('item.costPriceRequired'));
      invalid = true;
    }
    if (reorderPoint.trim() !== '' && reorderQty === null) {
      setStockError(t('errors.invalid_reorder_point'));
      invalid = true;
    }
    // G23: the fields this workspace's form requires (a hidden group never holds one).
    const empty = new Set<string>();
    const filled: Record<string, boolean> = {
      sku: sku.trim() !== '' || nextSku !== null,
      kind: kind !== '',
      cost_price: costPrice.trim() !== '',
      unit: unit !== '',
      tax_code: taxCode !== '',
      category: categoryId !== '',
      revenue_account: revenueAccountId !== '',
      expense_account: expenseAccountId !== '',
      input_tax_code: purchaseTaxCode !== '',
      description: description.trim() !== '',
    };
    for (const key of requiredByForm) if (filled[key] === false) empty.add(key);
    setRequiredErrors(empty);
    if (empty.size > 0) invalid = true;
    if (invalid || priceMinor === null) return;

    setSaving(true);

    const common = {
      sku: sku.trim() === '' ? null : sku.trim(),
      kind: kind === '' ? null : kind,
      ...(currency === '' ? {} : { currency }),
      defaultTaxCode: taxCode === '' ? null : taxCode,
      revenueAccountId: revenueAccountId === '' ? null : revenueAccountId,
      expenseAccountId: expenseAccountId === '' ? null : expenseAccountId,
      purchaseTaxCode: purchaseTaxCode === '' ? null : purchaseTaxCode,
      unit: unit === '' ? null : unit,
      categoryId: categoryId === '' ? null : categoryId,
      costPriceMinor: costMinor,
      trackStock: isService ? false : trackStock,
      reorderPointQty: reorderQty,
      description: description.trim() === '' ? null : description,
      note: note.trim() === '' ? null : note,
      status: nextStatus ?? status,
      isSold,
      isPurchased,
      saleBlock,
      saleBlockReason: saleBlock === 'none' || saleBlockReason.trim() === '' ? null : saleBlockReason.trim(),
    };
    // D00 G3 (R2): a changed stock type is sent instead of Lagerführung (the engine sets track_stock from it).
    const stockTypeChanged = stockType !== initial.stockType && stockType !== '';
    const typed: Omit<typeof common, 'trackStock'> & { trackStock?: boolean; stockType?: string } = stockTypeChanged
      ? { ...common, trackStock: undefined, stockType }
      : common;

    let saved: Item | undefined;
    if (mode === 'create') {
      const resp = await client.call('create_item', {
        workspaceId,
        name: trimmedName,
        defaultUnitPriceMinor: priceMinor,
        ...typed,
        sku: common.sku ?? undefined,
        variantOfId: variantOf?.id,
        idempotencyKey: idemKey('item'),
      });
      if (isErr(resp.body)) {
        finishError(resp.body);
        return;
      }
      saved = (resp.body as { item?: Item }).item;
    } else {
      const itemId = item?.id;
      if (itemId === undefined) {
        setSaving(false);
        return;
      }
      const resp = await client.call('update_item', {
        workspaceId,
        itemId,
        patch: { name: trimmedName, defaultUnitPriceMinor: priceMinor, ...typed, costPriceMinor: costTyped ? costMinor : undefined },
      });
      if (isErr(resp.body)) {
        finishError(resp.body);
        return;
      }
      saved = (resp.body as { item?: Item }).item;
    }

    seeded.current = entered; // saved: the reload shows the record, not the typing
    setSaving(false);
    setCostTyped(false);
    onSaved(saved);
    if (presentation === 'drawer') onClose();
  }

  /** What holds the main unit, as the engine counted it: `An Lager: 5, Lagerbewegungen: 1`. */
  function unitHolders(err: Err): string {
    const held = (err as { heldBy?: unknown }).heldBy;
    return (Array.isArray(held) ? (held as { kind: string; count: number }[]) : []).map((h) => t(`item.unitHeldBy.${h.kind}`, { n: h.count })).join(', ');
  }

  function finishError(err: Err) {
    setSaving(false);
    // G23: a field whose group the form hides has no place on the page, so its refusal reads in the banner.
    const groupOfError: Record<string, string> = {
      invalid_revenue_account: 'sales',
      unknown_tax_code: 'sales',
      invalid_cost_price: 'purchase',
      invalid_reorder_point: 'stock',
      services_not_stockable: 'stock',
      stock_on_hand_nonzero: 'stock',
      text_too_long: 'texts',
    };
    // The purchase fields answer with the names of the sales ones (`unknown_tax_code`), so the refused field decides.
    const purchaseField = err.field === 'expenseAccountId' || err.field === 'purchaseTaxCode' ? err.field : null;
    const group = purchaseField !== null ? 'purchase' : groupOfError[err.error];
    if (group !== undefined && isHidden(group)) {
      setFormError(err);
      return;
    }
    if (purchaseField === 'expenseAccountId') setExpenseError(t(err.error === 'purchase_account_is_inventory' ? 'errors.purchase_account_is_inventory' : 'errors.invalid_purchase_account'));
    else if (purchaseField === 'purchaseTaxCode') setPurchaseTaxError(t('item.invalidPurchaseTaxCode'));
    else if (err.error === 'invalid_revenue_account') setRevenueError(t('item.invalidRevenueAccount'));
    else if (err.error === 'unknown_tax_code') setTaxError(t('item.unknownTaxCode'));
    else if (err.error === 'main_unit_in_use') setUnitError(t('item.error.main_unit_in_use', { held: unitHolders(err) }));
    else if (err.error === 'sku_taken') setSkuError(t('item.error.sku_taken'));
    else if (err.error === 'invalid_price') setPriceError(t('errors.invalid_price'));
    else if (err.error === 'invalid_cost_price') setCostPriceError(t('errors.invalid_cost_price'));
    else if (err.error === 'invalid_reorder_point') setStockError(t('errors.invalid_reorder_point'));
    else if (err.error === 'services_not_stockable') setStockError(t('item.error.services_not_stockable'));
    else if (err.error === 'stock_on_hand_nonzero') setStockError(t('item.error.stock_on_hand_nonzero'));
    else if (err.error === 'text_too_long') setTextError(t('item.error.text_too_long'));
    else setFormError(err);
  }

  // G23: the editor's rows, one entry per field group of the `item` form (`forms_get`).
  const label = (text: string, field: string) => (requiredByForm.has(field) ? `${text} *` : text);
  const need = (field: string, other: string | null = null): string | null =>
    requiredErrors.has(field) ? t('forms.editor.required') : other;

  const nameField = (
    <Field label={t('item.name')} error={nameError} size="full">
      <input className="field" value={name} onChange={(event) => setName(event.target.value)} />
    </Field>
  );
  const skuField = (
    <Field label={label(t('item.field.sku'), 'sku')} error={need('sku', skuError)} size="code" info={nextSku === null ? undefined : t('item.skuNext', { number: nextSku })}>
      <input className="field item-coming" value={sku} placeholder={nextSku ?? undefined} aria-required={requiredByForm.has('sku')} onChange={(event) => setSku(event.target.value)} />
    </Field>
  );
  const kindField = (
    <Field label={label(t('item.field.kind'), 'kind')} error={need('kind')} size="short">
      <Select
        value={kind}
        onChange={(value) => setKind(value)}
        options={[{ value: '', label: t('item.kindNone') }, ...ITEM_KINDS.map((k) => ({ value: k, label: t(`item.kind.${k}`) }))]}
        ariaLabel={t('item.field.kind')}
        required={requiredByForm.has('kind')}
      />
    </Field>
  );
  const categoryField = (
    <Field label={label(t('item.field.category'), 'category')} error={need('category')} size="short">
      <Select
        value={categoryId ?? ''}
        onChange={(value) => setCategoryId(value)}
        options={[{ value: '', label: t('item.categoryNone') }, ...categories.map((category) => ({ value: category.id, label: category.name }))]}
        ariaLabel={t('item.field.category')}
        required={requiredByForm.has('category')}
      />
    </Field>
  );

  const priceMinorNow = parseAmountToMinor(price);
  const costMinorNow = costPrice.trim() === '' ? null : parseAmountToMinor(costPrice);
  // The cost is in the company's currency (US-D00.49): beside a price in another one there is no margin to show.
  const facts = (currency ?? baseCurrency) === baseCurrency ? marginFacts(priceMinorNow, costMinorNow) : null;
  const marginLine =
    facts === null ? null : (
      <p className="item-fact" data-testid="item-margin">
        {marginView !== 'markup' && (
          <span>
            {t('item.figures.margin')} <b>{facts.marginPct}</b>
          </span>
        )}
        {marginView !== 'margin' && (
          <span>
            {t('item.figures.markup')} <b>{facts.markupPct ?? '-'}</b>
          </span>
        )}
      </p>
    );

  const GROUPS: Record<string, ReactNode> = {
    basics: (
      <>
        {nameField}
        <div className="item-row2">
          {skuField}
          {kindField}
        </div>
      </>
    ),
    category: categoryField,
    texts: (
      <Field label={label(t('item.field.description'), 'description')} error={need('description', textError)} size="full">
        <textarea
          className="field item-textarea"
          rows={4}
          value={description}
          aria-required={requiredByForm.has('description')}
          onChange={(event) => setDescription(event.target.value)}
        />
      </Field>
    ),
    sales: (
      <>
        <div className="item-row2">
          <Field label={t('item.field.sales_price')} error={priceError} size="amount">
            <input className="field item-num" value={price} inputMode="decimal" placeholder="0.00" onChange={(event) => setPrice(event.target.value)} />
          </Field>
          <Field label={t('item.currency')} size="code">
            <Select
              value={currency ?? baseCurrency}
              onChange={(value) => setCurrency(value)}
              options={CURRENCIES.map((code) => ({ value: code, label: code }))}
              ariaLabel={t('item.currency')}
            />
          </Field>
          <Field label={label(t('item.field.unit'), 'unit')} error={need('unit', unitError)} size="short">
            <Select
              value={unit ?? ''}
              onChange={(value) => setUnit(value)}
              options={[
                { value: '', label: t('item.unitNone') },
                ...(legacyUnit !== null ? [{ value: legacyUnit, label: legacyUnit }] : []),
                ...ITEM_UNITS.map((u) => ({ value: u, label: t(`item.unit.${u}`) })),
              ]}
              ariaLabel={t('item.field.unit')}
              required={requiredByForm.has('unit')}
            />
          </Field>
        </div>
        <Field label={label(t('item.taxCode'), 'tax_code')} error={need('tax_code', taxError)}>
          <Select
            value={taxCode ?? ''}
            onChange={(value) => setTaxCode(value)}
            options={[{ value: '', label: t('item.taxNone') }, ...vatCodes.map((code) => ({ value: code.code, label: code.label }))]}
            invalid={taxError !== null || requiredErrors.has('tax_code')}
            ariaLabel={t('item.taxCode')}
            required={requiredByForm.has('tax_code')}
          />
        </Field>
        <Field label={label(t('item.revenueAccount'), 'revenue_account')} error={need('revenue_account', revenueError)}>
          <Select
            value={revenueAccountId ?? ''}
            onChange={(value) => setRevenueAccountId(value)}
            options={[
              { value: '', label: t('item.revenueNone') },
              ...incomeAccounts.map((account) => ({ value: account.id, label: `${account.number} ${account.name}` })),
            ]}
            invalid={revenueError !== null || requiredErrors.has('revenue_account')}
            ariaLabel={t('item.revenueAccount')}
            required={requiredByForm.has('revenue_account')}
          />
        </Field>
        {marginLine}
      </>
    ),
    purchase: (
      <>
        <Field label={label(t('item.field.cost_price'), 'cost_price')} error={need('cost_price', costPriceError)} size="amount">
          <input
            className="field item-num"
            value={costPrice}
            inputMode="decimal"
            placeholder="0.00"
            aria-required={requiredByForm.has('cost_price')}
            onChange={(event) => {
              setCostPrice(event.target.value);
              setCostTyped(true);
            }}
          />
        </Field>
        <Field label={label(t('item.purchaseTaxCode'), 'input_tax_code')} error={need('input_tax_code', purchaseTaxError)}>
          <Select
            value={purchaseTaxCode}
            onChange={(value) => setPurchaseTaxCode(value)}
            options={[
              { value: '', label: t('item.taxNone') },
              ...(purchaseTaxCode !== '' && !purchaseCodes.some((c) => c.code === purchaseTaxCode) ? [{ value: purchaseTaxCode, label: purchaseTaxCode }] : []),
              ...purchaseCodes.map((code) => ({ value: code.code, label: code.label })),
            ]}
            invalid={purchaseTaxError !== null || requiredErrors.has('input_tax_code')}
            ariaLabel={t('item.purchaseTaxCode')}
            required={requiredByForm.has('input_tax_code')}
          />
        </Field>
        <Field label={label(t('item.expenseAccount'), 'expense_account')} error={need('expense_account', expenseError)}>
          <Select
            value={expenseAccountId}
            onChange={(value) => setExpenseAccountId(value)}
            options={[
              { value: '', label: t('item.revenueNone') },
              ...accounts.filter((a) => a.id === expenseAccountId && !isExpenseAccount(a)).map((a) => ({ value: a.id, label: `${a.number} ${a.name}` })),
              ...purchaseAccounts.map((account) => ({ value: account.id, label: `${account.number} ${account.name}` })),
            ]}
            invalid={expenseError !== null || requiredErrors.has('expense_account')}
            ariaLabel={t('item.expenseAccount')}
            required={requiredByForm.has('expense_account')}
          />
        </Field>
      </>
    ),
    stock: (
      // Stock dials (D00 US-D00.5): products only. A service disables the toggle rather than silently accepting
      // a flag the engine would refuse (services_not_stockable).
      <div className="item-field">
        <div className="item-check-row">
          <label className="item-checkbox">
            <input type="checkbox" checked={trackStock && !isService} disabled={isService} onChange={(event) => setTrackStock(event.target.checked)} />
            <span>{t('item.field.track_stock')}</span>
          </label>
          {isService && <IconButton icon="info" small context={t('item.error.services_not_stockable')} />}
        </div>
        {trackStock && !isService && (
          <Field label={t('item.field.reorder_point_qty')} size="amount">
            <input className="field item-num" value={reorderPoint} inputMode="numeric" placeholder="0" onChange={(event) => setReorderPoint(event.target.value)} />
          </Field>
        )}
        {stockError !== null && (
          <p className="field-error" role="alert">
            {stockError}
          </p>
        )}
        {side.stock}
      </div>
    ),
    type: (
      // D00 G3 (US-D00.41, .46): the stock type, sold and purchased, the sale block. Hidden by default (form group `type`).
      <div className="item-field">
        <Field label={t('item.field.stock_type')} size="name">
          <Select
            value={stockType}
            onChange={(value) => setStockType(value)}
            options={[
              ...(stockType === '' ? [{ value: '', label: t(trackStock ? 'item.stockType.stocked' : 'item.stockType.not_stocked') }] : []),
              ...ITEM_STOCK_TYPES.map((v) => ({ value: v, label: t(`item.stockType.${v}`) })),
            ]}
            ariaLabel={t('item.field.stock_type')}
          />
        </Field>
        <div className="item-check-row">
          <label className="item-checkbox">
            <input type="checkbox" checked={isSold} onChange={(event) => setIsSold(event.target.checked)} />
            <span>{t('item.field.is_sold')}</span>
          </label>
          <label className="item-checkbox">
            <input type="checkbox" checked={isPurchased} onChange={(event) => setIsPurchased(event.target.checked)} />
            <span>{t('item.field.is_purchased')}</span>
          </label>
        </div>
        <Field label={t('item.field.sale_block')} size="short">
          <Select
            value={saleBlock}
            onChange={(value) => setSaleBlock(value)}
            options={BLOCK_LEVELS.map((v) => ({ value: v, label: t(`item.block.${v}`) }))}
            ariaLabel={t('item.field.sale_block')}
          />
        </Field>
        {saleBlock !== 'none' && (
          <Field label={t('item.field.sale_block_reason')} size="full">
            <input className="field" value={saleBlockReason} maxLength={500} onChange={(event) => setSaleBlockReason(event.target.value)} />
          </Field>
        )}
      </div>
    ),
    note: (
      <Field label={t('item.field.note')} size="full">
        <textarea className="field item-textarea" rows={3} value={note} onChange={(event) => setNote(event.target.value)} />
      </Field>
    ),
    options: side.options,
    figures: side.figures,
    history: side.history,
    custom_fields: side.custom_fields,
    set_components: side.set_components,
  };

  const groupLabel = (key: string): string => {
    const g = form?.groups.find((x) => x.key === key);
    return g !== undefined ? labelOf(g.label) : t(`item.group.${key}`);
  };
  const visible = groupOrder.filter((key) => !isHidden(key) && GROUPS[key] !== undefined && GROUPS[key] !== null);

  // G23: the person's own hide, in a gear (groups the form lets them hide).
  const hideable = hideableGroups(form);
  const gear =
    form === null || (hideable.length === 0 && presentation !== 'page') ? null : (
      <PageViewMenu
        keys={presentation === 'page' ? ['items.page_layout', 'forms.hidden_groups'] : ['forms.hidden_groups']}
        allHref="/forms"
        name={t('forms.editor.gear')}
        extra={() => (hideable.length === 0 ? null : <FormHide groups={hideable} />)}
      />
    );

  if (presentation === 'page') {
    const dirty = mode === 'create' || changed.length > 0;
    const cardOf = (keys: string[]) =>
      keys.length === 0 ? null : (
        <div className="item-card">
          {keys.map((key) => (
            <section key={key} className="item-group" data-form-group={key} aria-label={groupLabel(key)}>
              <h2 className="item-group__head">{groupLabel(key)}</h2>
              <div className="form-stack">{GROUPS[key]}</div>
            </section>
          ))}
        </div>
      );
    const left = visible.filter((k) => !SIDE_GROUPS.includes(k) && !HEAD_GROUPS.includes(k));
    const right = visible.filter((k) => SIDE_GROUPS.includes(k));
    const title = mode === 'create' ? (variantOf !== undefined ? t('item.createVariantTitle', { name: variantOf.name }) : t('item.new')) : initial.name;
    const statusMark =
      status === 'draft' ? <Status kind="pending" label={t('item.status.draft')} /> : item?.archived === true ? <Status kind="inactive" label={t('item.archived')} /> : null;
    return (
      <div className="item-page" data-testid="item-page">
        {dirty && (
          <div className="item-savebar" role="region" aria-label={t('item.page.unsaved')}>
            <span className="item-savebar__what">
              {mode === 'create' ? t('item.new') : `${t('item.page.unsaved')}: ${changed.join(', ')}`}
            </span>
            <button type="button" className="btn btn--secondary" onClick={() => (mode === 'create' ? onClose() : restore())}>
              {mode === 'create' ? t('item.cancel') : t('item.page.discard')}
            </button>
            <button type="button" className="btn btn--primary" disabled={saving} onClick={() => void handleSave()}>
              {t('item.save')}
            </button>
          </div>
        )}
        {crumb}
        <div className="item-head">
          <div className="item-head__title">
            <h1 className="item-head__name">{title}</h1>
            {statusMark}
            {gear}
          </div>
          {formError !== null && <ErrorBanner error={formError} />}
          <div className="item-head__fields">
            {!isHidden('basics') && (
              <>
                {nameField}
                {skuField}
                {kindField}
              </>
            )}
            {!isHidden('category') && categoryField}
            {mode === 'create' && (
              <Field label={t('item.field.status')} size="short">
                <Select
                  value={status}
                  onChange={(value) => setStatus(value)}
                  options={ITEM_STATUSES.map((s) => ({ value: s, label: t(`item.status.${s}`) }))}
                  ariaLabel={t('item.field.status')}
                />
              </Field>
            )}
          </div>
        </div>
        <div className="item-columns">
          <div className="item-col">{cardOf(left)}</div>
          <div className="item-col item-col--side">{cardOf(right)}</div>
        </div>
      </div>
    );
  }

  const title = mode === 'edit' ? t('item.editTitle') : variantOf !== undefined ? t('item.createVariantTitle', { name: variantOf.name }) : t('item.new');

  const footer = (
    <>
      <button type="button" className="btn btn--secondary" onClick={onClose}>
        {t('item.cancel')}
      </button>
      <button type="button" className="btn btn--primary" disabled={saving} onClick={() => void handleSave()}>
        {t('item.save')}
      </button>
    </>
  );

  return (
    <DetailDrawer open onClose={onClose} title={title} closeLabel={t('item.close')} footer={footer} headerExtra={gear}>
      <div className="form-stack">
        {formError !== null && <ErrorBanner error={formError} />}

        {visible.map((key) => (
          <div key={key} data-form-group={key} className="form-stack">
            {GROUPS[key]}
          </div>
        ))}
      </div>
    </DetailDrawer>
  );
}
