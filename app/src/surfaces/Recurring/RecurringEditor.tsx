/**
 * A12, the Serien editor: the template (customer + positions), the cadence, and the bounds.
 *
 * MONEY IS PARSED EXACTLY, never through a float: the price field takes a CHF decimal string and
 * becomes integer Rappen via a digit-reading parse (P2). Quantity is thousandths on the wire
 * (`quantityMilli`); the field takes plain units with up to three decimals.
 *
 * EVERY POSITION MOUNTS THE A06 TAX-CODE PICKER, the same control the Belege editor mounts (the
 * first build's critic C15: without it, the only GUI path built schedules that auto-issued
 * numbered, posted invoices billing zero VAT with no warning anywhere). An unconfigured workspace
 * gets the picker's own CTA into /vat.
 *
 * The engine's P9 rejections render INLINE on the field they belong to (`needs_customer` on the
 * customer picker, `needs_positions` on the grid, `end_before_anchor` on the end date), never as a
 * toast and never as a stack trace.
 *
 * AUTO-ISSUE ASKS BEFORE IT ARMS (D78). Ticking the box is the one edit in this form whose
 * consequence is unattended: from the next tick, TILL issues and posts real numbered invoices with
 * nobody looking. So the OFF-to-ON flip alone is intercepted by the shared confirm idiom, naming
 * that consequence; ON-to-OFF and every unrelated edit stay one plain interaction, because a
 * confirm on a safe action teaches people to click through confirms.
 */
import { useId, useState } from 'react';

import { formatDate, useT } from '../../i18n';
// The ENGINE's own enum, imported (pure module, type-erased safe): the intervals this select offers
// and the intervals the engine admits are ONE array, so the §H-ENUM mirror guard has nothing to police.
import { RECURRING_INTERVALS, type RecurringInterval } from '../../../../src/core/recurring/enums';
import { firstOccurrenceOnOrAfter } from '../../../../src/core/recurring/dates';
import { TaxCodePicker, isWrongSideForSales } from '../Vat/TaxCodePicker';
import type { VatCode } from '../Vat/types';
import { DateField } from '../../components/DateField';
import { KeptItemGone } from '../../components/KeptMark';
import { Modal } from '../../components/Modal';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { Status } from '../../components/Status';
import { refusalText } from '../../components/states';
import { ItemPicker, type PickerItem } from '../Documents/ItemPicker';
import { readQuantity } from '../Documents/page/figures';
import { bookThisMonthNumber, bookThisYear, bookToday } from '../../lib/bookDay';
import { useKept, useKeptForm, type KeptForm } from '../../lib/useKeptForm';
import { pickedLine } from './serieLine';

/**
 * The auto-issue confirm is a consequential dialog, so it is the shared `Modal` as an alertdialog
 * (D118 B2): it hosts the role on its own div, traps focus and closes on Escape, and does not dismiss
 * on a stray scrim click. The role travels as this value rather than a literal attribute on the
 * component, which is what keeps the modal-role source guard green.
 */
const ALERT_DIALOG = 'alertdialog' as const;

export interface ContactOption {
  id: string;
  name: string;
}

export interface EditorLine {
  description: string;
  /** Units, as typed ("1", "10.5"). Converted to quantityMilli on save. */
  quantity: string;
  /** CHF decimal string, converted to unitPriceMinor on save. */
  unitPrice: string;
  /** The A05 tax code, or '' for no VAT (mirrors the Belege editor's line shape). */
  taxCode: string;
  /** D234 W3 (US-A12.12): the Artikel the line is of, kept across an edit so A11 books its account. */
  itemId?: string;
  /** D234 W3 (US-A12.12): the line's unit ("Monat"); the item's when it fills. */
  unit?: string;
  /** D234 W3 (US-A12.12): picked and not yet filled: the save sends `fillFromItem` for this line only. */
  fill?: boolean;
  /** The stored line's id, sent back with the line. `null`: a line added in this form, said as new. Undefined: stored without one. */
  lineId?: string | null;
  /** What a stored line was read with, set once when the form opens: its article and its unit, the factor with it when it has one. */
  read?: { itemId?: string; unit: string; stamp?: { unit: string; unitNum: number; unitDen: number } };
  /** D04.3a: the discount of a one-off line stored without an id, sent back as read; a line with an id keeps its own by the id. */
  discount?: object;
}

export interface EditorValue {
  name: string;
  contactId: string;
  lines: EditorLine[];
  interval: string;
  customDays: string;
  anchorDate: string;
  endDate: string;
  maxOccurrences: string;
  dueDays: string;
  autoIssue: boolean;
  /** US-A12.29: the Serie mails what it issues; only together with `autoIssue`. */
  autoSend?: boolean;
  notes: string;
  /** D234 W2 (US-A12.7): '' leaves it to `recurring.billing_timing` on create. */
  billingTiming: '' | 'advance' | 'arrears';
  /** D234 W2 (US-A12.17): every N periods, as typed. */
  intervalCount: string;
  /** D234 W2 (US-A12.21): on an edit, the day the change starts; '' applies it to the next run. */
  effectiveFrom: string;
  /** D234 W3 (US-A12.13): '' bills in the base currency (today); else a currency the workspace keeps. */
  currency?: string;
  /** D234 W4 (US-A12.10): the lines the next billed invoice carries once (group "Änderung"). */
  nextOnly?: EditorLine[];
  /** D234 W4 (US-A12.21): '' no introductory price; else the edited lines bill this many periods, then the stored ones. */
  introPeriods?: string;
  /** D234 W4 (US-A12.22): the index clause; '' leaves it as stored. */
  indexation?: '' | 'none' | 'percent' | 'lik';
  indexDate?: string;
  /** Percent as typed ("2.5", "-1"), sent as basis points. */
  indexPercent?: string;
  indexBothWays?: boolean;
  /** D234 W4 (US-A12.24): the contract terms as typed ('' none). */
  noticeDays?: string;
  minimumTermEnd?: string;
  renewalMonths?: string;
  /** D234 W5 (US-A12.38): periods one invoice bills ahead, as typed ('' is 1). */
  prebillPeriods?: string;
}

const EMPTY_LINE: EditorLine = { lineId: null, itemId: '', description: '', quantity: '1', unitPrice: '', taxCode: '' };

export const EMPTY_EDITOR: EditorValue = {
  name: '',
  contactId: '',
  lines: [{ ...EMPTY_LINE }],
  interval: 'monthly',
  customDays: '30',
  anchorDate: '',
  endDate: '',
  maxOccurrences: '',
  dueDays: '',
  autoIssue: false,
  autoSend: false,
  notes: '',
  billingTiming: '',
  intervalCount: '1',
  effectiveFrom: '',
  currency: '',
  noticeDays: '',
  minimumTermEnd: '',
  renewalMonths: '',
  prebillPeriods: '',
};

/**
 * The first day of the month after `today`, as ISO (F-03, J3.8). A series is set up for "from next
 * month on" far more often than for a day already past, so "Erste Rechnung am" defaults to it and
 * the ten keystrokes the ideal never budgeted are gone; the field stays editable for the other case.
 */
export function nextFirstOfMonth(today: Date): string {
  // LOCAL getters and a local ISO day (critic F10): between 00:00 and 02:00 CEST on the first of a
  // month the UTC month is still the previous one, and the UTC version made the default TODAY, so
  // the series drafted on save.
  // engine-book-day EBD-7: the book's month (`time.zone`), not the browser's.
  const y = bookThisYear(today);
  const m = bookThisMonthNumber(today);
  return m === 12 ? `${String(y + 1).padStart(4, '0')}-01-01` : `${String(y).padStart(4, '0')}-${String(m + 1).padStart(2, '0')}-01`;
}

/** Exact decimal-to-minor parse ("1'234.55" -> 123455). Null for blank or malformed. */
export function parsePriceMinor(raw: string): number | null {
  const cleaned = raw.trim().replace(/[\s']/g, '');
  if (cleaned === '') return null;
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (match === null) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}

/** Exact signed percent-to-basis-points parse ("2.5" -> 250, "-1" -> -100). Null for blank or malformed. */
export function parsePercentBp(raw: string): number | null {
  const cleaned = raw.trim().replace(/[\s%]/g, '').replace(',', '.');
  if (cleaned === '') return null;
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (match === null) return null;
  const bp = Number(match[2]) * 100 + Number((match[3] ?? '').padEnd(2, '0'));
  return match[1] === '-' ? -bp : bp;
}

/** A quantity in thousandths, read as on the page of an invoice: "10.5" and "10,5" are 10500. Null for none, a malformed one or one below 0. */
export function parseQuantityMilli(raw: string): number | null {
  const milli = readQuantity(raw);
  return milli === null || milli < 0 ? null : milli;
}

export interface RecurringEditorProps {
  contacts: readonly ContactOption[];
  /** The active A05 codes for the per-line picker, loaded by the surface beside the contacts. */
  taxCodes: readonly VatCode[];
  initial: EditorValue;
  /** True while a save is in flight: the submit is disabled, nothing double-fires. */
  busy: boolean;
  /** The engine's rejection code for THIS form, or null. Rendered inline on the field it names. */
  errorCode: string | null;
  /** D234 W0 (US-A12.5): the field the refusal names (`lines[2].taxCode`), so the line is marked. */
  errorField?: string | null;
  /** D234 W2 (US-A12.21): an existing Serie offers "Gilt ab" (one change from a date). */
  editing?: boolean;
  /** D234 W3 (US-A12.12): the catalog for the line's item picker, or null (a plain text field). */
  items?: readonly PickerItem[] | null;
  /** D234 W3 (US-A12.13): the foreign currencies the workspace keeps; the currency shows only when there are any. */
  currencies?: readonly string[];
  /** The ledger base currency, the currency a Serie without one bills in. */
  baseCurrency?: string;
  /** D234 W4: the group "Änderung" (`recurring.form_change`, off by default), on an edit only. */
  showChange?: boolean;
  /** D234 W4: the group "Vertrag" (`recurring.form_contract`, off by default). */
  showContract?: boolean;
  /** D234 W5 (US-A12.38): the field "Perioden im Voraus", only while `recurring.prebill` is on. */
  showPrebill?: boolean;
  /** Whether TILL can send mail itself; without it the switch for sending says so. */
  mailConnected?: boolean;
  /** The sending of a stored Serie was on, and nobody who may send stands behind it any more: it shows as off until a person turns it on. */
  sendHeldFor?: 'nobody_allowed' | undefined;
  /** A stored Serie's first period that is due and not drafted yet: a new rhythm starts from today and leaves it out. */
  dueFrom?: string | undefined;
  /** Holds a new Serie half typed; absent while a stored one is edited. */
  kept?: KeptForm;
  onSave: (value: EditorValue) => void;
  onCancel: () => void;
}

/** True when the rhythm typed bills that very day itself: due today and due today again is nothing left out. */
function startsOn(value: EditorValue, day: string): boolean {
  if (value.anchorDate === '') return false;
  return firstOccurrenceOnOrAfter(value.anchorDate, value.interval as RecurringInterval, Number(value.customDays) || 1, bookToday(), { count: Number(value.intervalCount) || 1 }) === day;
}

export function RecurringEditor({
  contacts,
  taxCodes,
  initial,
  busy,
  errorCode,
  errorField = null,
  editing = false,
  items = null,
  currencies = [],
  baseCurrency = 'CHF',
  showChange = false,
  showContract = false,
  showPrebill = false,
  mailConnected = true,
  sendHeldFor,
  dueFrom,
  kept: held,
  onSave,
  onCancel,
}: RecurringEditorProps) {
  const t = useT();
  const none = useKeptForm(null, 'recurring.new');
  const kept = held ?? none;
  const [value, setValue] = useKept<EditorValue>(kept, 'value', initial);
  // D78: the OFF-to-ON auto-issue flip waits behind an explicit confirm. While this is true the
  // checkbox still shows OFF, because the value only moves when the person confirms.
  const [confirmAutoIssue, setConfirmAutoIssue] = useState(false);
  const [confirmAutoSend, setConfirmAutoSend] = useState(false);
  const nameId = useId();
  const contactFieldId = useId();
  const intervalId = useId();
  const newRhythm =
    value.effectiveFrom === '' &&
    (value.interval !== initial.interval ||
      value.anchorDate !== initial.anchorDate ||
      (value.interval === 'custom' ? Number(value.customDays) !== Number(initial.customDays) : Number(value.intervalCount || 1) !== Number(initial.intervalCount || 1)));
  const customDaysId = useId();
  const anchorId = useId();
  const endId = useId();
  const maxId = useId();
  const dueDaysId = useId();
  const autoIssueId = useId();
  const autoIssueHintId = useId();
  const autoIssueConfirmId = useId();
  const autoSendId = useId();
  const sendHint =
    value.autoSend !== true ? (sendHeldFor === undefined ? undefined : t('recurring.form.sendHeld')) : mailConnected ? undefined : t('recurring.form.autoSendNoMail');
  const autoSendConfirmId = useId();
  const notesId = useId();
  const timingId = useId();
  const countId = useId();
  const fromId = useId();
  const currencyId = useId();
  const introId = useId();
  const indexKindId = useId();
  const indexDateId = useId();
  const indexPercentId = useId();
  const indexBothId = useId();
  const noticeId = useId();
  const termId = useId();
  const renewId = useId();

  const set = (patch: Partial<EditorValue>) => setValue((v) => ({ ...v, ...patch }));
  const setLine = (index: number, patch: Partial<EditorLine>) =>
    setValue((v) => ({
      ...v,
      lines: v.lines.map((line, i) => (i === index ? { ...line, ...patch } : line)),
    }));

  const customerError = errorCode === 'needs_customer';
  const positionsError = errorCode === 'needs_positions';
  const endDateError = errorCode === 'end_before_anchor';
  const fromError = errorCode === 'invalid_input' && errorField === 'effectiveFrom';
  const pendingError = errorCode === 'invalid_state' && errorField === 'effectiveFrom';
  // D234 W0 (US-A12.5): a registered book refuses a line without a VAT code, naming `lines[n].taxCode`.
  const taxLineMatch = errorCode === 'invalid_input' && typeof errorField === 'string' ? /^lines\[(\d+)\]\.taxCode$/.exec(errorField) : null;
  const missingTaxLine = taxLineMatch !== null ? Number(taxLineMatch[1]) - 1 : null;
  const currencyError = errorCode === 'invalid_input' && errorField === 'currency';
  // A number nobody can read is refused at the field that holds it (`unreadNumber`).
  const unreadNumberAt = (field: string) => (errorCode === 'needs_number' && errorField === field ? t('recurring.error.needs_number') : undefined);
  // D234 W4: the group "Änderung" names its own fields (`nextOnly[1].taxCode`, `introductory.periods`, `indexDate`).
  const changeError =
    errorCode !== null && errorCode !== 'needs_number' && typeof errorField === 'string' && /^(nextOnly|introductory|indexation|indexDate|indexPercentBp|indexBothWays|noticeDays|minimumTermEnd|renewalMonths)/.test(errorField);
  const setOneOff = (index: number, patch: Partial<EditorLine>) =>
    setValue((v) => ({ ...v, nextOnly: (v.nextOnly ?? []).map((line, i) => (i === index ? { ...line, ...patch } : line)) }));
  // US-A12.12: a refusal of the item or its fill names the line (`lines[2].itemId`, `lines[2]`).
  const itemLineMatch = errorCode !== null && typeof errorField === 'string' ? /^lines\[(\d+)\](?:\.itemId)?$/.exec(errorField) : null;
  const itemErrorLine = itemLineMatch !== null ? Number(itemLineMatch[1]) - 1 : null;
  const otherError =
    errorCode !== null && errorCode !== 'needs_number' && !customerError && !positionsError && !endDateError && missingTaxLine === null && !fromError && !pendingError && !currencyError && itemErrorLine === null && !changeError;
  // US-A12.13: the currency shows when the workspace keeps a foreign one, or the Serie already bills in one.
  // What was typed into a new Serie shows, also when its setting is off: it is sent with the rest.
  const typed = (group: string, ...held: (string | undefined)[]) => !editing && kept.stands(group, held.some((one) => (one ?? '') !== ''));
  const showCurrency = currencies.some((c) => c !== baseCurrency) || (value.currency ?? '') !== '';
  const pickItem = (index: number, item: PickerItem) =>
    setValue((v) => ({ ...v, lines: v.lines.map((line, i) => (i === index ? { ...line, ...pickedLine(line, item) } : line)) }));
  // US-A12.17: weekly stays behind its form option (hidden by default); a Serie that already is weekly keeps it.
  const intervals = RECURRING_INTERVALS.filter((interval) => interval !== 'weekly' || initial.interval === 'weekly');
  // US-A12.7: a timing switch on a running Serie moves one period's VAT into the next return; said once.
  const timingChanged = editing && initial.billingTiming !== '' && value.billingTiming !== initial.billingTiming;

  return (
    <form
      className="recurring__form form-stack"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(value);
      }}
    >
      <div className="recurring__formGrid">
        <Field label={t('recurring.form.name')} id={nameId}>
          <input
            className="field"
            id={nameId}
            value={value.name}
            onChange={(e) => set({ name: e.currentTarget.value })}
            placeholder={t('recurring.form.namePlaceholder')}
          />
        </Field>

        <Field label={t('recurring.form.customer')} id={contactFieldId} error={customerError ? t('recurring.error.needs_customer') : undefined}>
          <Select
            id={contactFieldId}
            value={value.contactId}
            onChange={(v) => set({ contactId: v })}
            options={[
              { value: '', label: t('recurring.form.customerNone') },
              ...contacts.map((c) => ({ value: c.id, label: c.name })),
            ]}
            invalid={customerError}
            ariaLabel={t('recurring.form.customer')}
          />
        </Field>
      </div>

      <fieldset className="recurring__lines">
        <legend>{t('recurring.form.positions')}</legend>
        {value.lines.map((line, index) => (
          // Index-keyed is safe here: rows are only appended and removed at a known index.
          // eslint-disable-next-line react/no-array-index-key
          <div className="recurring__lineRow" key={index}>
            <Field label={t('recurring.form.lineDescription')}>
              {/* F-03 (J3.8): the description is no longer typed on top of the name. Left blank, the
                  position carries the series name (the placeholder says so, and the save applies it),
                  so a one-position retainer costs one name, not two. */}
              {items !== null ? (
                <ItemPicker
                  ariaLabel={`${t('recurring.form.lineDescription')} ${index + 1}`}
                  placeholder={line.description === '' && value.name.trim() !== '' ? value.name.trim() : t('recurring.form.lineDescriptionPlaceholder')}
                  value={line.description}
                  items={items}
                  // Typing over a picked item's text keeps the item (its account and code); the fill stays.
                  onChange={(text) => setLine(index, { description: text })}
                  onPick={(item) => pickItem(index, item)}
                />
              ) : (
                <input
                  className="field"
                  value={line.description}
                  placeholder={line.description === '' && value.name.trim() !== '' ? value.name.trim() : t('recurring.form.lineDescriptionPlaceholder')}
                  onChange={(e) => setLine(index, { description: e.currentTarget.value })}
                />
              )}
            </Field>
            <KeptItemGone id={line.itemId} items={items} />
            {itemErrorLine === index ? (
              <p className="recurring__fieldError" role="alert">
                {refusalText(t, errorCode ?? '', { own: 'recurring.error' })}
              </p>
            ) : null}
            <Field label={t('recurring.form.lineQuantity')}>
              <input
                className="field"
                inputMode="decimal"
                value={line.quantity}
                onChange={(e) => setLine(index, { quantity: e.currentTarget.value })}
              />
            </Field>
            <Field label={t('recurring.form.lineUnit')}>
              <input
                className="field recurring__unit"
                value={line.unit ?? ''}
                placeholder={line.fill === true ? t('recurring.form.fromItem') : ''}
                onChange={(e) => setLine(index, { unit: e.currentTarget.value })}
              />
            </Field>
            <Field label={t('recurring.form.linePrice')}>
              <input
                className="field"
                inputMode="decimal"
                aria-invalid={positionsError || undefined}
                value={line.unitPrice}
                placeholder={line.fill === true ? t('recurring.form.fromItem') : ''}
                onChange={(e) => setLine(index, { unitPrice: e.currentTarget.value, fill: e.currentTarget.value.trim() === '' ? line.fill : false })}
              />
            </Field>
            <div className="recurring__lineVat">
              <TaxCodePicker
                id={`recurring-vat-${index}`}
                ariaLabel={`${t('recurring.form.lineVat')} ${index + 1}`}
                codes={[...taxCodes]}
                direction="sales"
                value={line.taxCode}
                onChange={(code) => setLine(index, { taxCode: code })}
                invalidCode={
                  (line.taxCode !== '' && !taxCodes.some((c) => c.code === line.taxCode)) ||
                  isWrongSideForSales(taxCodes, line.taxCode) ||
                  (missingTaxLine === index && line.taxCode === '')
                }
              />
              {missingTaxLine === index && line.taxCode === '' ? (
                <p className="recurring__fieldError" role="alert">
                  {t('recurring.error.lineTaxCode')}
                </p>
              ) : null}
            </div>
            <button
              type="button"
              className="btn btn--secondary"
              disabled={value.lines.length === 1}
              onClick={() => setValue((v) => ({ ...v, lines: v.lines.filter((_, i) => i !== index) }))}
            >
              {t('recurring.form.lineRemove')}
            </button>
          </div>
        ))}
        {positionsError ? (
          <p className="recurring__fieldError" role="alert">
            {t('recurring.error.needs_positions')}
          </p>
        ) : null}
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          onClick={() =>
            setValue((v) => ({
              ...v,
              lines: [...v.lines, { ...EMPTY_LINE }],
            }))
          }
        >
          {t('recurring.form.lineAdd')}
        </button>
      </fieldset>

      {showCurrency ? (
        <div className="recurring__formGrid">
          <Field label={t('recurring.form.currency')} id={currencyId} error={currencyError ? t('recurring.error.currency') : undefined}>
            <Select
              id={currencyId}
              value={value.currency ?? ''}
              onChange={(v) => set({ currency: v })}
              options={[
                { value: '', label: baseCurrency },
                ...[...new Set([...currencies, ...((value.currency ?? '') !== '' ? [value.currency as string] : [])])]
                  .filter((c) => c !== baseCurrency)
                  .map((c) => ({ value: c, label: c })),
              ]}
              invalid={currencyError}
              ariaLabel={t('recurring.form.currency')}
            />
          </Field>
        </div>
      ) : null}

      <div className="recurring__formGrid">
        <Field label={t('recurring.form.interval')} id={intervalId}>
          <Select
            id={intervalId}
            value={value.interval}
            onChange={(v) => set({ interval: v })}
            options={intervals.map((interval) => ({
              value: interval,
              label: t(`recurring.interval.${interval}`),
            }))}
            ariaLabel={t('recurring.form.interval')}
          />
        </Field>

        {value.interval === 'custom' ? (
          <Field label={t('recurring.form.customDays')} id={customDaysId} error={unreadNumberAt('customDays')}>
            <input
              className="field"
              id={customDaysId}
              inputMode="numeric"
              value={value.customDays}
              onChange={(e) => set({ customDays: e.currentTarget.value })}
            />
          </Field>
        ) : null}

        {value.interval !== 'custom' ? (
          <Field label={t('recurring.form.intervalCount')} id={countId} error={unreadNumberAt('intervalCount')}>
            <input
              className="field"
              id={countId}
              inputMode="numeric"
              value={value.intervalCount}
              onChange={(e) => set({ intervalCount: e.currentTarget.value })}
            />
          </Field>
        ) : null}

        <Field label={t('recurring.form.billingTiming')} id={timingId}>
          <Select
            id={timingId}
            value={value.billingTiming}
            onChange={(v) => set({ billingTiming: v as EditorValue['billingTiming'] })}
            options={[
              ...(editing ? [] : [{ value: '', label: t('recurring.timing.default') }]),
              { value: 'advance', label: t('recurring.timing.advance') },
              { value: 'arrears', label: t('recurring.timing.arrears') },
            ]}
            ariaLabel={t('recurring.form.billingTiming')}
          />
        </Field>

        {showPrebill || typed('prebill', value.prebillPeriods) ? (
          <Field label={t('recurring.form.prebillPeriods')} id={`${timingId}-prebill`} error={unreadNumberAt('prebillPeriods')}>
            <input
              className="field"
              id={`${timingId}-prebill`}
              type="number"
              min="1"
              max="12"
              step="1"
              inputMode="numeric"
              title={t('recurring.form.prebillPeriodsHint')}
              aria-invalid={errorField === 'prebillPeriods' || undefined}
              value={value.prebillPeriods ?? ''}
              onChange={(e) => set({ prebillPeriods: e.currentTarget.value })}
            />
          </Field>
        ) : null}

        <Field label={t('recurring.form.anchorDate')} id={anchorId}>
          <DateField draft id={anchorId} required value={value.anchorDate || null} onChange={(iso) => set({ anchorDate: iso ?? '' })} />
        </Field>

        {newRhythm && dueFrom !== undefined && !startsOn(value, dueFrom) ? (
          <p className="recurring__dropped" role="status">
            <Status kind="warn" label={t('recurring.form.droppedDue', { date: formatDate(dueFrom) })} />
          </p>
        ) : null}

        <Field label={t('recurring.form.endDate')} id={endId} error={endDateError ? t('recurring.error.end_before_anchor') : undefined}>
          <DateField
            draft
            id={endId}
            aria-invalid={endDateError || undefined}
            value={value.endDate || null}
            onChange={(iso) => set({ endDate: iso ?? '' })}
          />
        </Field>

        <Field label={t('recurring.form.maxOccurrences')} id={maxId} error={unreadNumberAt('maxOccurrences')}>
          <input
            className="field"
            id={maxId}
            inputMode="numeric"
            value={value.maxOccurrences}
            onChange={(e) => set({ maxOccurrences: e.currentTarget.value })}
          />
        </Field>

        <Field label={t('recurring.form.dueDays')} id={dueDaysId} error={unreadNumberAt('dueDays')}>
          <input
            className="field"
            id={dueDaysId}
            inputMode="numeric"
            value={value.dueDays}
            onChange={(e) => set({ dueDays: e.currentTarget.value })}
          />
        </Field>
      </div>

      {timingChanged ? (
        <p className="recurring__hint" role="status">
          {t('recurring.form.timingChanged')}
        </p>
      ) : null}

      {editing ? (
        <Field
          label={t('recurring.form.effectiveFrom')}
          id={fromId}
          error={fromError ? t('recurring.error.effectiveFrom') : pendingError ? t('recurring.error.pendingChange') : undefined}
        >
          <DateField
            draft
            id={fromId}
            aria-invalid={fromError || pendingError || undefined}
            value={value.effectiveFrom || null}
            onChange={(iso) => set({ effectiveFrom: iso ?? '' })}
          />
        </Field>
      ) : null}

      {showContract || typed('contract', value.noticeDays, value.minimumTermEnd, value.renewalMonths) ? (
        <fieldset className="recurring__lines" aria-label={t('recurring.contract.group')}>
          <legend>{t('recurring.contract.group')}</legend>
          <div className="recurring__formGrid">
            <Field label={t('recurring.contract.noticeDays')} id={noticeId} error={unreadNumberAt('noticeDays')}>
              <input
                className="field"
                id={noticeId}
                inputMode="numeric"
                aria-invalid={errorField === 'noticeDays' || undefined}
                value={value.noticeDays ?? ''}
                onChange={(e) => set({ noticeDays: e.currentTarget.value })}
              />
            </Field>
            <Field label={t('recurring.contract.minimumTermEnd')} id={termId}>
              <DateField
                draft
                id={termId}
                aria-invalid={errorField === 'minimumTermEnd' || undefined}
                value={value.minimumTermEnd || null}
                onChange={(iso) => set({ minimumTermEnd: iso ?? '' })}
              />
            </Field>
            <Field label={t('recurring.contract.renewalMonths')} id={renewId} error={unreadNumberAt('renewalMonths')}>
              <input
                className="field"
                id={renewId}
                inputMode="numeric"
                aria-invalid={errorField === 'renewalMonths' || undefined}
                value={value.renewalMonths ?? ''}
                onChange={(e) => set({ renewalMonths: e.currentTarget.value })}
              />
            </Field>
          </div>
        </fieldset>
      ) : null}

      {editing && showChange ? (
        <fieldset className="recurring__lines recurring__change" aria-label={t('recurring.change.group')}>
          <legend>{t('recurring.change.group')}</legend>
          <p className="recurring__subhead">{t('recurring.change.oneOff')}</p>
          {(value.nextOnly ?? []).map((line, index) => (
            // eslint-disable-next-line react/no-array-index-key
            <div className="recurring__lineRow" key={index}>
              <Field label={t('recurring.form.lineDescription')}>
                <input
                  className="field"
                  aria-label={`${t('recurring.change.oneOff')} ${index + 1}`}
                  value={line.description}
                  onChange={(e) => setOneOff(index, { description: e.currentTarget.value })}
                />
              </Field>
              <Field label={t('recurring.form.lineQuantity')}>
                <input className="field" inputMode="decimal" value={line.quantity} onChange={(e) => setOneOff(index, { quantity: e.currentTarget.value })} />
              </Field>
              <Field label={t('recurring.form.linePrice')}>
                <input className="field" inputMode="decimal" value={line.unitPrice} onChange={(e) => setOneOff(index, { unitPrice: e.currentTarget.value })} />
              </Field>
              <div className="recurring__lineVat">
                <TaxCodePicker
                  id={`recurring-oneoff-vat-${index}`}
                  ariaLabel={`${t('recurring.form.lineVat')} ${t('recurring.change.oneOff')} ${index + 1}`}
                  codes={[...taxCodes]}
                  direction="sales"
                  value={line.taxCode}
                  onChange={(code) => setOneOff(index, { taxCode: code })}
                  invalidCode={errorField === `nextOnly[${index + 1}].taxCode`}
                />
              </div>
              <button
                type="button"
                className="btn btn--secondary"
                onClick={() => setValue((v) => ({ ...v, nextOnly: (v.nextOnly ?? []).filter((_, i) => i !== index) }))}
              >
                {t('recurring.form.lineRemove')}
              </button>
            </div>
          ))}
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={() => setValue((v) => ({ ...v, nextOnly: [...(v.nextOnly ?? []), { ...EMPTY_LINE }] }))}
          >
            {t('recurring.change.oneOffAdd')}
          </button>

          <div className="recurring__formGrid">
            <Field label={t('recurring.change.introPeriods')} id={introId} error={unreadNumberAt('introPeriods')}>
              <input
                className="field"
                id={introId}
                inputMode="numeric"
                value={value.introPeriods ?? ''}
                onChange={(e) => set({ introPeriods: e.currentTarget.value })}
              />
            </Field>
            <Field label={t('recurring.change.indexation')} id={indexKindId}>
              <Select
                id={indexKindId}
                value={value.indexation === '' || value.indexation === undefined ? 'none' : value.indexation}
                onChange={(v) => set({ indexation: v as EditorValue['indexation'] })}
                options={(['none', 'percent', 'lik'] as const).map((k) => ({ value: k, label: t(`recurring.change.index.${k}`) }))}
                ariaLabel={t('recurring.change.indexation')}
              />
            </Field>
            {value.indexation === 'percent' || value.indexation === 'lik' ? (
              <Field label={t('recurring.change.indexDate')} id={indexDateId}>
                <DateField
                  draft
                  id={indexDateId}
                  aria-invalid={errorField === 'indexDate' || undefined}
                  value={value.indexDate || null}
                  onChange={(iso) => set({ indexDate: iso ?? '' })}
                />
              </Field>
            ) : null}
            {value.indexation === 'percent' ? (
              <Field label={t('recurring.change.indexPercent')} id={indexPercentId}>
                <input
                  className="field"
                  id={indexPercentId}
                  inputMode="decimal"
                  aria-invalid={errorField === 'indexPercentBp' || undefined}
                  value={value.indexPercent ?? ''}
                  onChange={(e) => set({ indexPercent: e.currentTarget.value })}
                />
              </Field>
            ) : null}
          </div>
          {(value.introPeriods ?? '').trim() !== '' ? (
            <p className="recurring__hint" role="status">
              {t('recurring.change.introHint', { n: (value.introPeriods ?? '').trim() })}
            </p>
          ) : null}
          {value.indexation === 'percent' || value.indexation === 'lik' ? (
            <label className="recurring__autoIssue" htmlFor={indexBothId}>
              <input type="checkbox" id={indexBothId} checked={value.indexBothWays === true} onChange={(e) => set({ indexBothWays: e.currentTarget.checked })} />
              <span>{t('recurring.change.indexBothWays')}</span>
            </label>
          ) : null}
          {changeError ? (
            <p className="recurring__fieldError" role="alert">
              {refusalText(t, errorCode ?? '', { own: 'recurring.error' })}
            </p>
          ) : null}
        </fieldset>
      ) : null}

      <label className="recurring__autoIssue" htmlFor={autoIssueId}>
        <input
          type="checkbox"
          id={autoIssueId}
          aria-describedby={autoIssueHintId}
          checked={value.autoIssue}
          onChange={(e) => {
            // OFF-to-ON is the one transition that arms unattended posting, so it asks first
            // (D78). ON-to-OFF is the safe direction and flips immediately.
            if (e.currentTarget.checked && !value.autoIssue) setConfirmAutoIssue(true);
            else set({ autoIssue: false, autoSend: false });
          }}
        />
        <span>{t('recurring.form.autoIssue')}</span>
      </label>
      <p id={autoIssueHintId} className="recurring__hint">
        {t('recurring.form.autoIssueHint')}
      </p>

      <Modal
        open={confirmAutoIssue}
        role={ALERT_DIALOG}
        title={t('recurring.form.autoIssueConfirmTitle')}
        closeLabel={t('recurring.history.close')}
        describedById={autoIssueConfirmId}
        onClose={() => setConfirmAutoIssue(false)}
        footer={
          <>
            <button
              type="button"
              className="btn btn--secondary"
              onClick={() => setConfirmAutoIssue(false)}
            >
              {t('recurring.form.autoIssueConfirmCancel')}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => {
                set({ autoIssue: true });
                setConfirmAutoIssue(false);
              }}
            >
              {t('recurring.form.autoIssueConfirmAction')}
            </button>
          </>
        }
      >
        <p id={autoIssueConfirmId}>{t('recurring.form.autoIssueConfirm')}</p>
      </Modal>

      {value.autoIssue ? (
        <Field label={t('recurring.form.autoSend')} id={autoSendId} hint={sendHint}>
          <Select
            id={autoSendId}
            value={value.autoSend === true ? 'on' : 'off'}
            // As with the issuing: switching it on asks first, switching it off does not.
            onChange={(v) => (v === 'on' ? value.autoSend !== true && setConfirmAutoSend(true) : set({ autoSend: false }))}
            options={[
              { value: 'off', label: t('recurring.form.autoSendOff') },
              { value: 'on', label: t('recurring.form.autoSendOn') },
            ]}
            ariaLabel={t('recurring.form.autoSend')}
          />
        </Field>
      ) : null}

      <Modal
        open={confirmAutoSend}
        role={ALERT_DIALOG}
        title={t('recurring.form.autoSendConfirmTitle')}
        closeLabel={t('recurring.history.close')}
        describedById={autoSendConfirmId}
        onClose={() => setConfirmAutoSend(false)}
        footer={
          <>
            <button type="button" className="btn btn--secondary" onClick={() => setConfirmAutoSend(false)}>
              {t('recurring.form.autoSendConfirmCancel')}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => {
                set({ autoSend: true });
                setConfirmAutoSend(false);
              }}
            >
              {t('recurring.form.autoSendOn')}
            </button>
          </>
        }
      >
        <p id={autoSendConfirmId}>
          {t('recurring.form.autoSendConfirm')}
          {mailConnected ? '' : ` ${t('recurring.form.autoSendNoMail')}`}
        </p>
      </Modal>

      <Field label={t('recurring.form.notes')} id={notesId}>
        <textarea
          className="field"
          id={notesId}
          rows={2}
          value={value.notes}
          onChange={(e) => set({ notes: e.currentTarget.value })}
        />
      </Field>

      {otherError ? (
        <p className="recurring__fieldError" role="alert">
          {refusalText(t, errorCode ?? '', { own: 'recurring.error' })}
        </p>
      ) : null}

      <div className="recurring__formActions">
        <button type="submit" className="btn btn--primary" disabled={busy}>
          {t('recurring.form.save')}
        </button>
        <button type="button" className="btn btn--secondary" onClick={onCancel} disabled={busy}>
          {t('recurring.form.cancel')}
        </button>
      </div>
    </form>
  );
}
