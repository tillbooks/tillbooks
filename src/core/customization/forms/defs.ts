/**
 * G23 (D227 layer 3, D230): THE FORM DEFINITIONS, code side. One `FormDef` per `entity_kind` that has a form:
 * its field groups in their standard order, each field with whether the form always asks for it, whether a
 * workspace may require it, and the closed list it may be prefilled from.
 *
 * A workspace stores only what it changed (`form_layout`, `./layouts.ts`), resolved over this definition on
 * every read (U1), so a later build may add a group or a field and every workspace sees it.
 *
 * THE RULES A DEFINITION KEEPS (asserted at load):
 *  - Keys are lower case and FOREVER (U2): a retired group or field moves to `retiredGroups` /
 *    `retiredFields` with its successor or `null`, never deleted, never reused.
 *  - A group holding an `alwaysRequired` field is LOCKED (derived): nobody hides it.
 *  - `alwaysRequired` means the FORM always asks for it, not that the engine refuses it.
 *  - A prefill is a closed list of a field that never changes what posts or what stock is worth. An account, a
 *    VAT code, a currency, a price and the stock switch are layer 5 or record data, never a form prefill.
 */

import { ITEM_KINDS, ITEM_STATUSES, ITEM_UNITS } from '../../sales/itemEnums.js';
import type { LocalisedText } from '../../settings/registry.js';
import { entityKindDef } from '../entities.js';

export interface FormFieldDef {
  readonly key: string;
  readonly label: LocalisedText;
  readonly alwaysRequired: boolean;
  readonly requirable: boolean;
  readonly prefill?: { readonly type: 'enum'; readonly values: readonly string[] };
}

/**
 * When a group shows on a record at all, beyond the layout (D228 point 8): `variants` only on an item that has
 * variants or is one, `custom_fields` only while the kind has custom fields defined. A group without it always
 * shows when the layout shows it. The record surface applies it; `forms_get` carries it so an agent knows too.
 */
export type FormGroupPresence = 'variants' | 'custom_fields' | 'set';

export interface FormGroupDef {
  readonly key: string;
  readonly label: LocalisedText;
  readonly fields: readonly FormFieldDef[];
  /** Off in the standard layout: shown only when the workspace switches it on (the layout's `shown`). */
  readonly defaultHidden?: boolean;
  readonly presence?: FormGroupPresence;
}

export interface FormDef {
  readonly entityKind: string;
  readonly label: LocalisedText;
  readonly groups: readonly FormGroupDef[];
  readonly retiredGroups: Readonly<Record<string, string | null>>;
  readonly retiredFields: Readonly<Record<string, string | null>>;
}

function field(key: string, de: string, en: string, opts: Partial<Omit<FormFieldDef, 'key' | 'label'>> = {}): FormFieldDef {
  return { key, label: { en, 'de-CH': de }, alwaysRequired: opts.alwaysRequired ?? false, requirable: opts.requirable ?? false, ...(opts.prefill ? { prefill: opts.prefill } : {}) };
}

/** THE FORMS. Append a form, or a group or field inside one; never reorder a shipped key away. */
export const FORM_DEFS: readonly FormDef[] = [
  // The Artikel record (D00, D228 point 8: the owner's form bar of 23.11.2026 is the standard layout). On:
  // Texte, Verkauf, Einkauf, Lager, Varianten, Zahlen, Verlauf, Eigene Felder; off: Notiz. Verkauf holds the
  // always-asked price, so it is LOCKED: no layout and no person hides the output VAT code or the revenue
  // account (D00 §6b). A group the D00 stories add later (Sprachen, Logistik, Set, Lieferanten, ...) joins with
  // the story that builds its fields, so no key is committed before its fields exist.
  {
    entityKind: 'item',
    label: { en: 'Item', 'de-CH': 'Artikel' },
    groups: [
      {
        key: 'basics',
        label: { en: 'Basics', 'de-CH': 'Grunddaten' },
        fields: [
          field('name', 'Bezeichnung', 'Name', { alwaysRequired: true }),
          field('sku', 'Artikelnummer', 'Item number', { requirable: true }),
          field('kind', 'Art', 'Kind', { requirable: true, prefill: { type: 'enum', values: ITEM_KINDS } }),
          // US-D00.10: a workspace that prepares items before selling them prefills `draft`.
          field('status', 'Status', 'Status', { prefill: { type: 'enum', values: ITEM_STATUSES } }),
        ],
      },
      { key: 'category', label: { en: 'Category', 'de-CH': 'Kategorie' }, fields: [field('category', 'Kategorie', 'Category', { requirable: true })] },
      {
        key: 'texts',
        label: { en: 'Texts', 'de-CH': 'Texte' },
        fields: [field('description', 'Beschreibung auf Offerte und Rechnung', 'Description on quote and invoice', { requirable: true })],
      },
      {
        key: 'sales',
        label: { en: 'Sales', 'de-CH': 'Verkauf' },
        fields: [
          field('sales_price', 'Verkaufspreis', 'Sales price', { alwaysRequired: true }),
          field('currency', 'Währung', 'Currency'),
          field('unit', 'Einheit', 'Unit', { requirable: true, prefill: { type: 'enum', values: ITEM_UNITS } }),
          field('tax_code', 'MWST-Code', 'VAT code', { requirable: true }),
          field('revenue_account', 'Ertragskonto', 'Revenue account', { requirable: true }),
        ],
      },
      {
        key: 'purchase',
        label: { en: 'Purchase', 'de-CH': 'Einkauf' },
        fields: [
          field('cost_price', 'Einstandspreis', 'Cost price', { requirable: true }),
          // US-D00.14a
          field('input_tax_code', 'MWST-Code Einkauf', 'Input VAT code', { requirable: true }),
          field('expense_account', 'Aufwandkonto', 'Expense account', { requirable: true }),
        ],
      },
      {
        key: 'stock',
        label: { en: 'Stock', 'de-CH': 'Lager' },
        fields: [field('track_stock', 'Lager führen', 'Track stock'), field('reorder_point', 'Meldebestand', 'Reorder point')],
      },
      { key: 'options', label: { en: 'Variants', 'de-CH': 'Varianten' }, presence: 'variants', fields: [field('variants', 'Varianten', 'Variants')] },
      { key: 'figures', label: { en: 'Figures', 'de-CH': 'Zahlen' }, fields: [field('sales_figures', 'Menge, Umsatz, Marge', 'Quantity, turnover, margin')] },
      { key: 'history', label: { en: 'History', 'de-CH': 'Verlauf' }, fields: [field('change_history', 'Verlauf', 'History')] },
      {
        key: 'custom_fields',
        label: { en: 'Custom fields', 'de-CH': 'Eigene Felder' },
        presence: 'custom_fields',
        fields: [field('custom_field_values', 'Eigene Felder', 'Custom fields')],
      },
      { key: 'note', label: { en: 'Note', 'de-CH': 'Notiz' }, defaultHidden: true, fields: [field('note', 'Interne Notiz', 'Internal note')] },
      // D00 S4a (US-D00.18): the components of a set, on in the owner's standard layout and shown only on a set
      // (presence `set`); appended, so no shipped key moves.
      { key: 'set_components', label: { en: 'Set', 'de-CH': 'Set' }, presence: 'set', fields: [field('components', 'Bestandteile', 'Components')] },
      // D00 slice G3 (US-D00.41, .46): the stock type, sold and purchased, the sale block. Off by default (D278: a
      // one-person book draws no new group); appended, so no shipped key moves.
      {
        key: 'type',
        label: { en: 'Type', 'de-CH': 'Typ' },
        defaultHidden: true,
        fields: [
          field('stock_type', 'Lagerart', 'Stock type'),
          field('is_sold', 'Wird verkauft', 'Sold'),
          field('is_purchased', 'Wird eingekauft', 'Purchased'),
          field('sale_block', 'Verkaufssperre', 'Sale block'),
        ],
      },
    ],
    // The editor's first seven groups (G23 at 0da623de5) fold into the owner's Verkauf and Einkauf (23.11.2026):
    // the price, the currency and unit, the VAT code and the revenue account are Verkauf; the cost price moved to
    // Einkauf as a field, so its old group `prices` maps to Verkauf, where the price it was named for lives.
    retiredGroups: { prices: 'sales', units: 'sales', tax: 'sales', accounting: 'sales' },
    retiredFields: {},
  },
  // D239 (B01 pj-set-forms): the Zeiteintrag form. On: Erfassung (project, day, duration; always asked, so
  // locked), Tätigkeit, Phase, Notiz. Off by default (the picks' "aus als Standard"): Von/Bis, verrechnete Zeit,
  // Verweis, Ansprechperson, Reise. The engine accepts every field whatever the layout shows (D172: the form
  // decides what is ASKED, never what is allowed).
  {
    entityKind: 'time_entry',
    label: { en: 'Time entry', 'de-CH': 'Zeiteintrag' },
    groups: [
      {
        key: 'capture',
        label: { en: 'Capture', 'de-CH': 'Erfassung' },
        fields: [
          field('project', 'Projekt', 'Project', { alwaysRequired: true }),
          field('day', 'Tag', 'Day', { alwaysRequired: true }),
          field('duration', 'Dauer', 'Duration', { alwaysRequired: true }),
          field('billable', 'Verrechenbar', 'Billable'),
        ],
      },
      { key: 'activity', label: { en: 'Activity', 'de-CH': 'Tätigkeit' }, fields: [field('activity', 'Tätigkeit', 'Activity', { requirable: true })] },
      { key: 'phase', label: { en: 'Phase', 'de-CH': 'Phase' }, fields: [field('phase', 'Phase', 'Phase')] },
      { key: 'notes', label: { en: 'Note', 'de-CH': 'Notiz' }, fields: [field('notes', 'Notiz', 'Note', { requirable: true })] },
      {
        key: 'from_to',
        label: { en: 'From and to', 'de-CH': 'Von und bis' },
        defaultHidden: true,
        fields: [field('started_time', 'Von', 'From'), field('ended_time', 'Bis', 'To')],
      },
      {
        key: 'billable_split',
        label: { en: 'Billed time', 'de-CH': 'Verrechnete Zeit' },
        defaultHidden: true,
        fields: [field('billable_minutes', 'Verrechnet', 'Billed')],
      },
      { key: 'external', label: { en: 'Reference', 'de-CH': 'Verweis' }, defaultHidden: true, fields: [field('external_ref', 'Ticket oder Termin', 'Ticket or appointment')] },
      { key: 'contact', label: { en: 'Contact person', 'de-CH': 'Ansprechperson' }, defaultHidden: true, fields: [field('contact_person', 'Ansprechperson', 'Contact person')] },
      {
        key: 'travel',
        label: { en: 'Travel', 'de-CH': 'Reise' },
        defaultHidden: true,
        fields: [field('travel_minutes', 'Reisezeit', 'Travel time'), field('travel_km', 'Kilometer', 'Kilometres'), field('travel_cost', 'Reisekosten', 'Travel cost')],
      },
    ],
    retiredGroups: {},
    retiredFields: {},
  },
  // D239 (B00 pj-proj-form, pj-set-forms): the project form. The basics are always asked; every other group is
  // shown or hidden here, and the record's own optional groups start hidden (an empty project form is short).
  {
    entityKind: 'project',
    label: { en: 'Project', 'de-CH': 'Projekt' },
    groups: [
      {
        key: 'basics',
        label: { en: 'Project', 'de-CH': 'Projekt' },
        fields: [
          field('name', 'Name', 'Name', { alwaysRequired: true }),
          field('client', 'Kunde', 'Client', { alwaysRequired: true }),
          field('code', 'Nummer', 'Number'),
        ],
      },
      {
        key: 'billing',
        label: { en: 'Billing', 'de-CH': 'Verrechnung' },
        fields: [field('billing_method', 'Verrechnung', 'Billing'), field('fixed_fee', 'Pauschale', 'Fixed fee'), field('currency', 'Währung', 'Currency')],
      },
      {
        key: 'budget',
        label: { en: 'Budget', 'de-CH': 'Budget' },
        fields: [field('budget', 'Budget', 'Budget'), field('budget_hours', 'Stunden', 'Hours')],
      },
      { key: 'dates', label: { en: 'Dates', 'de-CH': 'Daten' }, fields: [field('starts_on', 'Start', 'Start'), field('ends_on', 'Ende', 'End')] },
      { key: 'team', label: { en: 'Team', 'de-CH': 'Team' }, defaultHidden: true, fields: [field('manager', 'Verantwortlich', 'Responsible')] },
      {
        key: 'customer',
        label: { en: 'At the client', 'de-CH': 'Beim Kunden' },
        defaultHidden: true,
        fields: [field('contact_person', 'Ansprechperson', 'Contact person'), field('customer_reference', 'Bestellnummer', 'Order number')],
      },
      { key: 'more', label: { en: 'More', 'de-CH': 'Mehr' }, defaultHidden: true, fields: [field('description', 'Beschreibung', 'Description'), field('parent', 'Hauptprojekt', 'Parent project'), field('kind', 'Art', 'Kind')] },
    ],
    retiredGroups: {},
    retiredFields: {},
  },
  // The Anlage record (D241, area 11, row an-set-forms). Basics holds the always-asked name, so it is LOCKED. The
  // groups whose feature the owner picked "aus als Standard" start off: the purchase in a foreign currency
  // (an-stamm-fx), the insurance value (an-stamm-insurance), the VAT facts (an-ch-vat-zeitwert, an-ch-private-use),
  // the lease (an-ch-leasing) and the Anhang facts (an-ch-anhang). Hiding a group never empties its values: the
  // Studio sends them as they are. No field is a prefill: every one either posts or is the record's own data.
  {
    entityKind: 'asset',
    label: { en: 'Fixed asset', 'de-CH': 'Anlage' },
    groups: [
      {
        key: 'basics',
        label: { en: 'Basics', 'de-CH': 'Grunddaten' },
        fields: [
          field('name', 'Bezeichnung', 'Name', { alwaysRequired: true }),
          field('category', 'Kategorie', 'Category'),
          field('acquisition', 'Anschaffungsdatum und Kosten', 'Acquisition date and cost'),
          field('depreciation_start', 'Abschreibungsbeginn', 'Depreciation start'),
          field('method', 'Methode, Nutzungsdauer und Satz', 'Method, useful life and rate'),
          field('residual_value', 'Restwert', 'Residual value'),
          field('cost_center', 'Kostenstelle', 'Cost centre'),
          field('location', 'Standort und verantwortliche Person', 'Location and responsible person'),
          field('notes', 'Notizen', 'Notes'),
        ],
      },
      {
        key: 'purchase',
        label: { en: 'Purchase', 'de-CH': 'Kauf' },
        fields: [field('supplier', 'Lieferant', 'Supplier'), field('purchase_document', 'Kaufbeleg', 'Purchase document')],
      },
      {
        key: 'fx',
        label: { en: 'Foreign currency', 'de-CH': 'Fremdwährung' },
        defaultHidden: true,
        fields: [field('purchase_currency', 'Währung, Betrag und Kurs', 'Currency, amount and rate')],
      },
      {
        key: 'tracking',
        label: { en: 'Tracking', 'de-CH': 'Kennzeichnung' },
        fields: [
          field('serial', 'Seriennummer', 'Serial number'),
          field('barcode', 'Barcode', 'Barcode'),
          field('maker', 'Hersteller und Modell', 'Manufacturer and model'),
          field('warranty', 'Garantie bis', 'Warranty until'),
        ],
      },
      {
        key: 'insurance',
        label: { en: 'Insurance', 'de-CH': 'Versicherung' },
        defaultHidden: true,
        fields: [field('insurance_value', 'Versicherungswert', 'Insurance value')],
      },
      {
        key: 'vat',
        label: { en: 'VAT', 'de-CH': 'MWST' },
        defaultHidden: true,
        fields: [
          field('input_tax', 'Vorsteuer', 'Input tax'),
          field('property_kind', 'Beweglich oder unbeweglich', 'Movable or immovable'),
          field('private_share', 'Privatanteil', 'Private share'),
        ],
      },
      {
        key: 'leasing',
        label: { en: 'Leasing', 'de-CH': 'Leasing' },
        defaultHidden: true,
        fields: [field('ownership', 'Eigentum oder Leasing', 'Owned or leased'), field('lease', 'Leasingschuld und Ende', 'Lease debt and end')],
      },
      {
        key: 'anhang',
        label: { en: 'Notes to the accounts', 'de-CH': 'Anhang' },
        defaultHidden: true,
        fields: [field('pledged', 'Verpfändet', 'Pledged'), field('retention_of_title', 'Eigentumsvorbehalt', 'Retention of title')],
      },
    ],
    retiredGroups: {},
    retiredFields: {},
  },
  // D237 (area 07, kr-set-forms): the supplier bill. Kopf holds what every bill asks (supplier, date, amount, VAT
  // code, account), so it is LOCKED; the dates, the currency, the payment reference and Mehr are groups a workspace
  // switches; Mehr and the received date are off in the standard layout (the picks' "aus als Standard").
  {
    entityKind: 'vendor_bill',
    label: { en: 'Supplier bill', 'de-CH': 'Kreditorenrechnung' },
    groups: [
      {
        key: 'head',
        label: { en: 'Bill', 'de-CH': 'Rechnung' },
        fields: [
          field('vendor', 'Lieferant', 'Supplier', { alwaysRequired: true }),
          field('bill_date', 'Rechnungsdatum', 'Invoice date', { alwaysRequired: true }),
          field('amount', 'Betrag', 'Amount', { alwaysRequired: true }),
          field('tax_code', 'MWST-Code', 'VAT code', { alwaysRequired: true }),
          field('expense_account', 'Konto', 'Account', { alwaysRequired: true }),
          field('vendor_reference', 'Rechnungsnummer', 'Invoice number', { requirable: true }),
          field('due_date', 'Fällig am', 'Due on', { requirable: true }),
        ],
      },
      { key: 'dates', label: { en: 'Dates', 'de-CH': 'Daten' }, defaultHidden: true, fields: [field('supply_date', 'Leistungsdatum', 'Supply date', { requirable: true }), field('received_date', 'Eingangsdatum', 'Date received', { requirable: true })] },
      { key: 'currency', label: { en: 'Currency', 'de-CH': 'Währung' }, fields: [field('currency', 'Währung', 'Currency'), field('fx_rate', 'Kurs', 'Rate')] },
      { key: 'lines', label: { en: 'Lines', 'de-CH': 'Positionen' }, fields: [field('lines', 'Positionen', 'Lines')] },
      { key: 'payment', label: { en: 'Payment', 'de-CH': 'Zahlung' }, fields: [field('payment_reference', 'Zahlungsreferenz', 'Payment reference', { requirable: true }), field('payment_message', 'Mitteilung', 'Message')] },
      { key: 'more', label: { en: 'More', 'de-CH': 'Mehr' }, defaultHidden: true, fields: [field('title', 'Titel', 'Title', { requirable: true }), field('note', 'Interne Notiz', 'Internal note'), field('owner', 'Zuständig', 'Owner', { requirable: true })] },
      { key: 'receipt', label: { en: 'Receipt', 'de-CH': 'Beleg' }, fields: [field('receipt', 'Beleg', 'Receipt', { requirable: true })] },
      { key: 'custom_fields', label: { en: 'Custom fields', 'de-CH': 'Eigene Felder' }, presence: 'custom_fields', fields: [field('custom_field_values', 'Eigene Felder', 'Custom fields')] },
    ],
    retiredGroups: {},
    retiredFields: {},
  },
];

const KEY = /^[a-z][a-z0-9_]*$/;

/** Whether a group is locked: it holds a field the form always asks for. */
export function isLockedGroup(group: FormGroupDef): boolean {
  return group.fields.some((f) => f.alwaysRequired);
}

/** Throws on a malformed definition; runs at module load and is exported for the guard suite. */
export function assertFormDefs(defs: readonly FormDef[]): void {
  const kinds = new Set<string>();
  for (const def of defs) {
    if (entityKindDef(def.entityKind) === undefined) throw new Error(`form defs: '${def.entityKind}' is not an OP3 entity kind`);
    if (kinds.has(def.entityKind)) throw new Error(`form defs: '${def.entityKind}' has two forms`);
    kinds.add(def.entityKind);
    const groups = new Set<string>();
    const fields = new Set<string>();
    for (const g of def.groups) {
      if (!KEY.test(g.key) || groups.has(g.key)) throw new Error(`form defs: '${def.entityKind}' group '${g.key}' is malformed or repeated`);
      groups.add(g.key);
      if (g.fields.length === 0) throw new Error(`form defs: '${def.entityKind}.${g.key}' has no field`);
      for (const f of g.fields) {
        if (!KEY.test(f.key) || fields.has(f.key)) throw new Error(`form defs: '${def.entityKind}' field '${f.key}' is malformed or repeated`);
        fields.add(f.key);
        if (f.alwaysRequired && f.requirable) throw new Error(`form defs: '${def.entityKind}.${f.key}' is always required, so it is not requirable`);
        if (f.prefill !== undefined && f.prefill.values.length < 2) throw new Error(`form defs: '${def.entityKind}.${f.key}' prefill needs a choice`);
      }
      if (g.defaultHidden === true && isLockedGroup(g)) throw new Error(`form defs: '${def.entityKind}.${g.key}' is locked, so it cannot be off by default`);
    }
    for (const [old, next] of Object.entries(def.retiredGroups)) {
      if (groups.has(old)) throw new Error(`form defs: retired group '${old}' is live again`);
      if (next !== null && !groups.has(next)) throw new Error(`form defs: the successor '${next}' of '${old}' is not live`);
    }
    for (const [old, next] of Object.entries(def.retiredFields)) {
      if (fields.has(old)) throw new Error(`form defs: retired field '${old}' is live again`);
      if (next !== null && !fields.has(next)) throw new Error(`form defs: the successor '${next}' of '${old}' is not live`);
    }
  }
}

assertFormDefs(FORM_DEFS);

export function formDef(entityKind: unknown): FormDef | undefined {
  return typeof entityKind === 'string' ? FORM_DEFS.find((d) => d.entityKind === entityKind) : undefined;
}

/** The field def by key, with its group. */
export function formField(def: FormDef, key: string): { group: FormGroupDef; field: FormFieldDef } | undefined {
  for (const group of def.groups) {
    const f = group.fields.find((x) => x.key === key);
    if (f !== undefined) return { group, field: f };
  }
  return undefined;
}
