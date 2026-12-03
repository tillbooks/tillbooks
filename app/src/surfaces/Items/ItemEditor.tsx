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
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { PageViewMenu } from '../../components/PageViewMenu';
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
  idemKey,
  isIncomeAccount,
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
}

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
}: ItemEditorProps) {
  const t = useT();
  const { locale } = useI18n();
  const labelOf = (l: { en: string; 'de-CH': string }) => (locale === 'en' ? l.en : l['de-CH']);
  const client = useClient();
  const [marginView] = usePref<string>('items.margin_view');

  // G23: the item form as this workspace and this person see it. Until it loads, the standard form.
  const [form, setForm] = useState<ItemForm | null>(null);
  const [personHidden, setPersonHidden] = usePref<Record<string, string[]>>('forms.hidden_groups');
  useEffect(() => {
    let live = true;
    void client.call('forms_get', { workspaceId, entityKind: 'item' }).then(({ body }) => {
      if (live && !isErr(body)) setForm((body as unknown as { form: ItemForm }).form);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  const mine = (personHidden as Record<string, string[]> | undefined)?.item ?? [];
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
      unit: seed?.unit ?? '',
      categoryId: seed?.categoryId ?? '',
      trackStock: seed?.trackStock === true,
      reorderPoint: seed?.reorderPointQty !== undefined && seed?.reorderPointQty !== null ? String(seed.reorderPointQty) : '',
      description: seed?.description ?? '',
      note: mode === 'edit' ? item?.note ?? '' : '',
      status: mode === 'edit' ? item?.status ?? 'active' : 'active',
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
  const [currency, setCurrency] = useState(initial.currency);
  const [taxCode, setTaxCode] = useState(initial.taxCode);
  const [revenueAccountId, setRevenueAccountId] = useState(initial.revenueAccountId);
  const [unit, setUnit] = useState(initial.unit);
  const [categoryId, setCategoryId] = useState(initial.categoryId);
  const [trackStock, setTrackStock] = useState(initial.trackStock);
  const [reorderPoint, setReorderPoint] = useState(initial.reorderPoint);
  const [description, setDescription] = useState(initial.description);
  const [note, setNote] = useState(initial.note);
  const [status, setStatus] = useState(initial.status);

  const restore = () => {
    setName(initial.name);
    setSku(initial.sku);
    setKind(initial.kind);
    setPrice(initial.price);
    setCostPrice(initial.costPrice);
    setCurrency(initial.currency);
    setTaxCode(initial.taxCode);
    setRevenueAccountId(initial.revenueAccountId);
    setUnit(initial.unit);
    setCategoryId(initial.categoryId);
    setTrackStock(initial.trackStock);
    setReorderPoint(initial.reorderPoint);
    setDescription(initial.description);
    setNote(initial.note);
    setStatus(initial.status);
  };
  // A reloaded record (after a save, or the next item) re-seeds the page form.
  useEffect(() => {
    if (presentation === 'page') restore();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial]);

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
  const [priceError, setPriceError] = useState<string | null>(null);
  const [costPriceError, setCostPriceError] = useState<string | null>(null);
  const [taxError, setTaxError] = useState<string | null>(null);
  const [revenueError, setRevenueError] = useState<string | null>(null);
  const [stockError, setStockError] = useState<string | null>(null);
  const [textError, setTextError] = useState<string | null>(null);
  const [formError, setFormError] = useState<Err | null>(null);
  const [saving, setSaving] = useState(false);

  const incomeAccounts = accounts.filter(isIncomeAccount);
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
  if (unit !== initial.unit) changed.push(t('item.field.unit'));
  if (categoryId !== initial.categoryId) changed.push(t('item.field.category'));
  if (trackStock !== initial.trackStock || reorderPoint !== initial.reorderPoint) changed.push(t('item.field.track_stock'));
  if (description !== initial.description) changed.push(t('item.field.description'));
  if (note !== initial.note) changed.push(t('item.field.note'));

  // A09 stored `unit` as free text and D00 narrowed it to ITEM_UNITS, so an item written before that
  // can hold a word the picker does not offer. Rendering it as its own option is what makes the
  // narrowing visible instead of destructive (the engine accepts it back unchanged).
  const legacyUnit = unit !== '' && !(ITEM_UNITS as readonly string[]).includes(unit) ? unit : null;

  async function handleSave(nextStatus?: string) {
    setNameError(null);
    setSkuError(null);
    setPriceError(null);
    setCostPriceError(null);
    setTaxError(null);
    setRevenueError(null);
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
      sku: sku.trim() !== '',
      kind: kind !== '',
      cost_price: costPrice.trim() !== '',
      unit: unit !== '',
      tax_code: taxCode !== '',
      category: categoryId !== '',
      revenue_account: revenueAccountId !== '',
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
      currency,
      defaultTaxCode: taxCode === '' ? null : taxCode,
      revenueAccountId: revenueAccountId === '' ? null : revenueAccountId,
      unit: unit === '' ? null : unit,
      categoryId: categoryId === '' ? null : categoryId,
      costPriceMinor: costMinor,
      trackStock: isService ? false : trackStock,
      reorderPointQty: reorderQty,
      description: description.trim() === '' ? null : description,
      note: note.trim() === '' ? null : note,
      status: nextStatus ?? status,
    };

    let saved: Item | undefined;
    if (mode === 'create') {
      const resp = await client.call('create_item', {
        workspaceId,
        name: trimmedName,
        defaultUnitPriceMinor: priceMinor,
        ...common,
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
        patch: { name: trimmedName, defaultUnitPriceMinor: priceMinor, ...common },
      });
      if (isErr(resp.body)) {
        finishError(resp.body);
        return;
      }
      saved = (resp.body as { item?: Item }).item;
    }

    setSaving(false);
    onSaved(saved);
    if (presentation === 'drawer') onClose();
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
    const group = groupOfError[err.error];
    if (group !== undefined && isHidden(group)) {
      setFormError(err);
      return;
    }
    if (err.error === 'invalid_revenue_account') setRevenueError(t('item.invalidRevenueAccount'));
    else if (err.error === 'unknown_tax_code') setTaxError(t('item.unknownTaxCode'));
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
    <Field label={label(t('item.field.sku'), 'sku')} error={need('sku', skuError)} size="code">
      <input className="field" value={sku} aria-required={requiredByForm.has('sku')} onChange={(event) => setSku(event.target.value)} />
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
  const facts = marginFacts(priceMinorNow, costMinorNow);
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
          <Field label={label(t('item.field.unit'), 'unit')} error={need('unit')} size="short">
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
      <Field label={label(t('item.field.cost_price'), 'cost_price')} error={need('cost_price', costPriceError)} size="amount">
        <input
          className="field item-num"
          value={costPrice}
          inputMode="decimal"
          placeholder="0.00"
          aria-required={requiredByForm.has('cost_price')}
          onChange={(event) => setCostPrice(event.target.value)}
        />
      </Field>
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
  const hideable = (form?.groups ?? []).filter((g) => g.personMayHide && g.hiddenBy !== 'workspace' && g.hiddenBy !== 'standard');
  const gear =
    form === null || hideable.length === 0 ? null : (
      <PageViewMenu
        keys={['forms.hidden_groups']}
        allHref="/forms"
        name={t('forms.editor.gear')}
        extra={() => (
          <div role="group" aria-label={t('forms.editor.gear')} className="item-form-hide">
            {hideable.map((g) => (
              <label key={g.key} className="item-checkbox">
                <input
                  type="checkbox"
                  checked={!mine.includes(g.key)}
                  onChange={(event) => {
                    const next = event.target.checked ? mine.filter((k) => k !== g.key) : [...mine, g.key];
                    void setPersonHidden({ ...((personHidden as Record<string, string[]> | undefined) ?? {}), item: next });
                  }}
                />
                <span>{labelOf(g.label)}</span>
              </label>
            ))}
          </div>
        )}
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
