/**
 * C02 US-C02.6 (slice S5a, D232): the quote form with everything the engine takes, so a quote's lines
 * are right before the customer sees them: contact, currency, validity, intro and closing text, and per
 * position the text, quantity, unit price, VAT code and the "Option" toggle (US-C02.11).
 *
 * Create calls `quotes_create`; a draft opens the same form and saves through `quotes_update` (before
 * S5a no Studio path edited a draft). The totals line shows the required total and, apart, the options'
 * subtotal (S5.4: an option never counts in the total). A non-draft quote never opens here: the engine
 * refuses a patch on it, and the drawer offers no edit.
 *
 * D00 S1 (merged 23.11.2026): the line text is the shared `ItemPicker`. A line picked from an item in this
 * form is sent with `fillFromItem: true`, so the ENGINE prices it once (contact list, line date, item code);
 * what the person typed over the pick wins. "Artikel anlegen" opens the item form and returns with the new
 * item picked. A stored line carries its item and fill stamp back unchanged.
 *
 * Built in the Quotes surface over the shared controls (Field, Select, TaxCodePicker, ItemPicker,
 * IconButton) rather than inside `Documents/DocumentEditor.tsx`, which belongs to another owner.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney } from '../../i18n';
import { ErrorBanner } from '../../components/states';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { CurrencyPicker } from '../Documents/CurrencyPicker';
import { DetailDrawer } from '../../components/DetailDrawer';
import { IconButton } from '../../components/IconButton';
import { TaxCodePicker } from '../Vat/TaxCodePicker';
import type { VatCode } from '../Vat/types';
import { ItemPicker, type PickerItem } from '../Documents/ItemPicker';
import { ItemEditor } from '../Items/ItemEditor';
import type { Account as ItemAccount, Category as ItemCategory, VatCode as ItemVatCode } from '../Items/model';
import { bookToday } from '../../lib/bookDay';

const newKey = () => crypto.randomUUID();

export interface EditorLine {
  key: string;
  itemId: string;
  description: string;
  quantity: string;
  price: string;
  taxCode: string;
  optional: boolean;
  /** D00 S1: the text a pick in THIS form put in the field; set only on a line picked here (a fill act). */
  pickedText?: string;
  /** True once the person chose the VAT code on a picked line: the call then states it and it wins. */
  taxTouched?: boolean;
  /** D00 S1: the stored fill stamp of a line loaded from a draft, sent back unchanged. */
  filledFromItemAt?: string | null;
}

export interface EditorDraft {
  contactId: string;
  currency: string;
  validUntil: string;
  intro: string;
  outro: string;
  lines: EditorLine[];
}

let seq = 0;
export function blankLine(): EditorLine {
  seq += 1;
  return { key: `ql${seq}`, itemId: '', description: '', quantity: '1', price: '', taxCode: '', optional: false };
}

export const EMPTY_DRAFT = (): EditorDraft => ({ contactId: '', currency: 'CHF', validUntil: '', intro: '', outro: '', lines: [blankLine()] });

/** Francs text to integer Rappen; null when it is not a readable amount. */
export function toMinor(value: string): number | null {
  const parsed = Number.parseFloat(value.replace(/'/g, '').replace(',', '.'));
  if (Number.isNaN(parsed) || parsed < 0) return null;
  return Math.round(parsed * 100);
}

/** Quantity text to integer thousandths (2.5 -> 2500); null when unreadable. */
export function toMilli(value: string): number | null {
  const parsed = Number.parseFloat(value.replace(/'/g, '').replace(',', '.'));
  if (Number.isNaN(parsed) || parsed <= 0) return null;
  return Math.round(parsed * 1000);
}

const fromMinor = (minor: number) => (minor / 100).toFixed(2);
const fromMilli = (milli: number) => String(milli / 1000);

/** A line as the payload reads it: the form's line, or the bare shape D00 S1's own tests send. */
export type PayloadLine = Pick<EditorLine, 'description' | 'price'> &
  Partial<Pick<EditorLine, 'itemId' | 'quantity' | 'taxCode' | 'optional' | 'pickedText' | 'taxTouched' | 'filledFromItemAt'>>;

/**
 * The line the quote verbs take: every field the form STATES, nothing invented. A line picked here (D00 S1)
 * goes with its item and `fillFromItem: true`, plus only what the person typed over the pick; any other line
 * goes as written (an item line without a typed price is priced by the engine through D00, a free line needs
 * one).
 */
export function quoteLinePayload(line: PayloadLine): Record<string, unknown> {
  const price = toMinor(line.price);
  const itemId = typeof line.itemId === 'string' && line.itemId !== '' ? line.itemId : null;
  if (itemId !== null && line.pickedText !== undefined) {
    const out: Record<string, unknown> = { itemId, fillFromItem: true };
    if (line.description !== line.pickedText && line.description.trim() !== '') out.description = line.description;
    if (line.price.trim() !== '' && price !== null) out.unitPriceMinor = price;
    if (line.quantity !== undefined && line.quantity.trim() !== '' && line.quantity !== '1') out.quantityMilli = toMilli(line.quantity) ?? -1;
    if (line.taxTouched === true) out.taxCode = line.taxCode === '' || line.taxCode === undefined ? null : line.taxCode;
    if (line.optional === true) out.optional = true;
    return out;
  }
  const out: Record<string, unknown> = { description: line.description };
  if (line.quantity !== undefined) out.quantityMilli = toMilli(line.quantity) ?? -1;
  if (itemId !== null) out.itemId = itemId;
  if (price !== null) out.unitPriceMinor = price;
  else if (itemId === null) out.unitPriceMinor = -1;
  if (line.taxCode !== undefined) out.taxCode = line.taxCode === '' ? null : line.taxCode;
  if (line.optional !== undefined) out.optional = line.optional;
  if (typeof line.filledFromItemAt === 'string') out.filledFromItemAt = line.filledFromItemAt;
  return out;
}

/** The S5a name of the same payload, kept for its tests. */
export const linePayload = quoteLinePayload;

function lineAmount(line: EditorLine): number {
  const price = toMinor(line.price) ?? 0;
  const milli = toMilli(line.quantity) ?? 0;
  return Math.round((price * milli) / 1000);
}

/** Read a quote's stored lines and fields back into the form (a draft opened for editing). */
export function draftFromQuote(body: Record<string, unknown>): EditorDraft {
  const doc = (body.document ?? {}) as Record<string, unknown>;
  const lines = Array.isArray(body.lines) ? (body.lines as Record<string, unknown>[]) : [];
  return {
    contactId: typeof doc.contactId === 'string' ? doc.contactId : '',
    currency: typeof doc.currency === 'string' ? doc.currency : 'CHF',
    validUntil: typeof doc.validUntil === 'string' ? doc.validUntil : '',
    intro: typeof doc.intro === 'string' ? doc.intro : '',
    outro: typeof doc.outro === 'string' ? doc.outro : '',
    lines:
      lines.length === 0
        ? [blankLine()]
        : lines.map((l) => ({
            ...blankLine(),
            itemId: typeof l.itemId === 'string' ? l.itemId : '',
            description: typeof l.description === 'string' ? l.description : '',
            quantity: typeof l.quantityMilli === 'number' ? fromMilli(l.quantityMilli) : '1',
            price: typeof l.unitPriceMinor === 'number' ? fromMinor(l.unitPriceMinor) : '',
            taxCode: typeof l.taxCode === 'string' ? l.taxCode : '',
            optional: l.optional === true,
            ...(typeof l.filledFromItemAt === 'string' ? { filledFromItemAt: l.filledFromItemAt } : {}),
          })),
  };
}

export interface QuoteEditorProps {
  /** null: a new quote; otherwise the id of the DRAFT being edited. */
  quoteId: string | null;
  contacts: Map<string, string>;
  onSaved: () => void;
  onClose: () => void;
  errorText: (error: Err) => string;
}

interface ItemForm {
  accounts: ItemAccount[];
  categories: ItemCategory[];
  vatCodes: ItemVatCode[];
  baseCurrency: string;
}

export function QuoteEditor({ quoteId, contacts, onSaved, onClose, errorText }: QuoteEditorProps) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [draft, setDraft] = useState<EditorDraft>(EMPTY_DRAFT);
  const [codes, setCodes] = useState<VatCode[]>([]);
  // D00 S1: the catalog for the line picker (null: unreadable, a plain field), and "Artikel anlegen".
  const [catalog, setCatalog] = useState<PickerItem[] | null>(null);
  const [createItemFor, setCreateItemFor] = useState<number | null>(null);
  const [itemForm, setItemForm] = useState<ItemForm | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [loading, setLoading] = useState(quoteId !== null);
  // The ledger base currency, read once: the shared CurrencyPicker needs it to judge the rate and the QR part.
  const [baseCurrency, setBaseCurrency] = useState('');

  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    void client.call('get_company_profile', { workspaceId }).then(({ body }) => {
      if (live && !isErr(body)) setBaseCurrency((body.profile as { baseCurrency?: string | null } | undefined)?.baseCurrency ?? '');
    });
    void client.call('vat_codes', { workspaceId }).then(({ body }) => {
      if (live && !isErr(body)) setCodes(((body as { taxCodes?: VatCode[] }).taxCodes ?? []).filter((c) => c.active));
    });
    void client.call('list_items', { workspaceId }).then(({ body }) => {
      if (live) setCatalog(isErr(body) ? null : ((body.items as PickerItem[]) ?? []));
    });
    if (quoteId !== null) {
      void client.call('quotes_get', { workspaceId, quoteId }).then(({ body }) => {
        if (!live) return;
        if (isErr(body)) setError(body);
        else setDraft(draftFromQuote(body as unknown as Record<string, unknown>));
        setLoading(false);
      });
    }
    return () => {
      live = false;
    };
  }, [client, workspaceId, quoteId]);

  const setLine = (index: number, patch: Partial<EditorLine>) => {
    setDraft((d) => {
      const lines = d.lines.slice();
      lines[index] = { ...lines[index], ...patch };
      return { ...d, lines };
    });
  };

  /** D00 S1: picking an item into line `index`; the engine fills it at save (price, code, text). */
  const pickInto = useCallback((index: number, item: PickerItem) => {
    setDraft((d) => {
      const lines = d.lines.slice();
      lines[index] = { ...lines[index], itemId: item.id, description: item.name, pickedText: item.name, price: '', taxTouched: false };
      return { ...d, lines };
    });
  }, []);

  /** "Artikel anlegen": the item form takes the drawer's place and returns with the new item picked. */
  const openCreateItem = useCallback(
    async (index: number) => {
      if (workspaceId === null) return;
      const [accounts, categories, vat, profile] = await Promise.all([
        client.call('list_accounts', { workspaceId }),
        client.call('item_categories_list', { workspaceId }),
        client.call('vat_codes', { workspaceId }),
        client.call('get_company_profile', { workspaceId }),
      ]);
      const base = isErr(profile.body) ? null : ((profile.body.profile as { baseCurrency?: string | null } | undefined)?.baseCurrency ?? null);
      setItemForm({
        accounts: isErr(accounts.body) ? [] : ((accounts.body.accounts as ItemAccount[]) ?? []),
        categories: isErr(categories.body) ? [] : ((categories.body.categories as ItemCategory[]) ?? []),
        vatCodes: isErr(vat.body) ? [] : ((vat.body.taxCodes as ItemVatCode[]) ?? []),
        baseCurrency: base ?? '',
      });
      setCreateItemFor(index);
    },
    [client, workspaceId],
  );

  const afterItemCreated = useCallback(async () => {
    if (workspaceId === null) return;
    const known = new Set((catalog ?? []).map((i) => i.id));
    const { body } = await client.call('list_items', { workspaceId });
    const index = createItemFor;
    setCreateItemFor(null);
    if (isErr(body)) return;
    const items = (body.items as PickerItem[]) ?? [];
    setCatalog(items);
    const created = items.find((i) => !known.has(i.id));
    if (created !== undefined && index !== null) pickInto(index, created);
  }, [client, workspaceId, catalog, createItemFor, pickInto]);

  const totals = useMemo(() => {
    let required = 0;
    let options = 0;
    for (const line of draft.lines) {
      if (line.optional) options += lineAmount(line);
      else required += lineAmount(line);
    }
    return { required, options };
  }, [draft.lines]);

  const save = useCallback(async () => {
    if (workspaceId === null) return;
    setError(null);
    const lines = draft.lines
      .filter((l) => l.description.trim() !== '' || l.price.trim() !== '' || l.itemId !== '')
      .map(quoteLinePayload);
    const fields = {
      ...(draft.contactId === '' ? {} : { contactId: draft.contactId }),
      currency: draft.currency,
      ...(draft.validUntil === '' ? {} : { validUntil: draft.validUntil }),
      intro: draft.intro,
      outro: draft.outro,
      lines,
    };
    const response =
      quoteId === null
        ? await client.call('quotes_create', { workspaceId, ...fields, idempotencyKey: newKey() })
        : await client.call('quotes_update', { workspaceId, quoteId, patch: fields, idempotencyKey: newKey() });
    if (isErr(response.body)) {
      setError(response.body);
      return;
    }
    onSaved();
  }, [client, workspaceId, quoteId, draft, onSaved]);

  if (createItemFor !== null && itemForm !== null && workspaceId !== null) {
    return (
      <ItemEditor
        mode="create"
        workspaceId={workspaceId}
        accounts={itemForm.accounts}
        vatCodes={itemForm.vatCodes}
        categories={itemForm.categories}
        baseCurrency={itemForm.baseCurrency}
        onClose={() => setCreateItemFor(null)}
        onSaved={() => void afterItemCreated()}
      />
    );
  }

  const title = quoteId === null ? t('quotes.action.create') : t('quotes.action.edit');
  return (
    <DetailDrawer
      open
      onClose={onClose}
      title={title}
      closeLabel={t('quotes.drawer.close')}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            {t('quotes.editor.discard')}
          </button>
          <button type="submit" form="quotes-editor-form" className="btn btn--primary" disabled={loading}>
            {t('quotes.editor.save')}
          </button>
        </>
      }
    >
      {error !== null && <ErrorBanner message={errorText(error)} />}
      <form
        id="quotes-editor-form"
        className="quotes-editor"
        aria-label={title}
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <Field label={t('quotes.field.contact')}>
          <Select
            value={draft.contactId}
            onChange={(value) => setDraft({ ...draft, contactId: value })}
            options={[{ value: '', label: t('quotes.field.contactPick') }, ...[...contacts.entries()].map(([id, name]) => ({ value: id, label: name }))]}
            ariaLabel={t('quotes.field.contact')}
          />
        </Field>
        <div className="quotes-editor-row">
          <Field label={t('quotes.field.currency')} size="short">
            <CurrencyPicker
              value={draft.currency}
              onChange={(value) => setDraft({ ...draft, currency: value })}
              baseCurrency={baseCurrency}
              iban={null}
              issueDate={bookToday()}
              posts={false}
              isInvoice={false}
            />
          </Field>
          <Field label={t('quotes.field.valid_until')} size="date">
            <input type="date" className="field" value={draft.validUntil} onChange={(e) => setDraft({ ...draft, validUntil: e.target.value })} />
          </Field>
        </div>
        <Field label={t('quotes.field.intro')}>
          <textarea className="field" rows={2} value={draft.intro} onChange={(e) => setDraft({ ...draft, intro: e.target.value })} />
        </Field>

        <fieldset className="quotes-lines">
          <legend>{t('quotes.field.lines')}</legend>
          {draft.lines.map((line, index) => (
            <div key={line.key} className="quotes-line-row quotes-line-row--full">
              {catalog === null ? (
                <input
                  type="text"
                  className="field quotes-line-desc"
                  aria-label={t('quotes.field.lineDesc')}
                  value={line.description}
                  placeholder={t('quotes.field.lineDesc')}
                  onChange={(e) => setLine(index, { description: e.target.value })}
                />
              ) : (
                <ItemPicker
                  className="field quotes-line-desc"
                  ariaLabel={t('quotes.field.lineDesc')}
                  placeholder={t('quotes.field.lineDesc')}
                  value={line.description}
                  items={catalog}
                  onChange={(text) => setLine(index, { description: text })}
                  onPick={(item) => pickInto(index, item)}
                  onCreate={() => void openCreateItem(index)}
                />
              )}
              <input
                type="text"
                inputMode="decimal"
                className="field quotes-line-qty t-num"
                aria-label={t('quotes.field.lineQty')}
                value={line.quantity}
                onChange={(e) => setLine(index, { quantity: e.target.value })}
              />
              <input
                type="text"
                inputMode="decimal"
                className="field quotes-line-price t-num"
                aria-label={t('quotes.field.linePrice')}
                value={line.price}
                placeholder="1'500.00"
                onChange={(e) => setLine(index, { price: e.target.value })}
              />
              <TaxCodePicker
                ariaLabel={t('quotes.field.lineTax')}
                codes={codes}
                value={line.taxCode}
                onChange={(code) => setLine(index, { taxCode: code, taxTouched: true })}
              />
              <label className="quotes-line-option" title={t('quotes.field.optionalHint')}>
                <input type="checkbox" checked={line.optional} onChange={(e) => setLine(index, { optional: e.target.checked })} />
                {t('quotes.field.optional')}
              </label>
              {draft.lines.length > 1 && (
                <IconButton
                  icon="remove"
                  small
                  name={t('quotes.action.removeLine')}
                  context={String(index + 1)}
                  onClick={() => setDraft({ ...draft, lines: draft.lines.filter((_, i) => i !== index) })}
                />
              )}
            </div>
          ))}
          <button type="button" className="btn btn--secondary btn--sm" onClick={() => setDraft({ ...draft, lines: [...draft.lines, blankLine()] })}>
            {t('quotes.action.addLine')}
          </button>
        </fieldset>

        <dl className="quotes-editor-totals">
          <dt>{t('quotes.field.total')}</dt>
          <dd className="t-money">{formatMoney(totals.required, draft.currency)}</dd>
          {totals.options > 0 && (
            <>
              <dt>{t('quotes.field.optionsTotal')}</dt>
              <dd className="t-money">{formatMoney(totals.options, draft.currency)}</dd>
            </>
          )}
        </dl>

        <Field label={t('quotes.field.outro')}>
          <textarea className="field" rows={2} value={draft.outro} onChange={(e) => setDraft({ ...draft, outro: e.target.value })} />
        </Field>
      </form>
    </DetailDrawer>
  );
}
