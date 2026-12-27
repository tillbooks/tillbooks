/**
 * The ESTV form, and S3, the Ziffer drill-down.
 *
 * THE WHOLE FORM RENDERS, not only the boxes with figures in them. The filer's task here is matching
 * this screen against a paper return, and a form showing only its filled-in boxes is not that form.
 * `form-lines.ts` holds the box list; the payload fills it in.
 *
 * THE ZERO RULE, AND ITS ONE EXCEPTION. The canon says a zero renders `-` and never a fabricated
 * figure. On a tax form that needs an exception, and it is stated once: DECLARED figures (289, 299,
 * 399, 479, 500) always render a number, including `CHF 0.00`, because a filer who sees `-` beside
 * "Zu bezahlender Betrag" cannot tell zero from unknown. DETAIL lines with no contributing entries
 * render `-`, which means "nothing of this kind happened", which is exactly what the canon wants.
 * The Saldo Steueranrechnung (470 / 471 / 479) is the one declared box that still renders `-`,
 * because TILL does not compute it at all and a nil there would be a claim nobody made.
 *
 * S3, THE DRILL-DOWN. A row with contributing entries carries a disclosure control that expands a
 * capped entry table IN PLACE. Expanding in place rather than navigating to the Journal is what
 * keeps the return the operator was checking on screen. Each entry row opens the Journal's own
 * `EntryDrawer` in view mode, which already exists and is not redesigned here.
 *
 * NO CAP SINCE 12.12.2026 (r-all-rows). The drill reads `vat_period_checks` one page at a time and a
 * «Mehr» button loads the next page in place, so every booking behind a Ziffer is reachable here. Each
 * row carries its receipt mark (r-beleg-clip); the whole row selects the booking and opens the receipt
 * column, the open-booking icon opens the view-only `EntryDrawer` (r-open-entry), and «nur ohne Beleg»
 * narrows the page to bookings with no receipt (r-check-belege).
 */
import { Fragment, type MouseEvent, type ReactNode } from 'react';

import { useT, formatDate } from '../../i18n';
import { PHONE, useMedia } from '../../lib/useMedia';
import { IconButton } from '../../components/IconButton';
import { ReceiptMark } from '../../components/Buchungszeile/ReceiptMark';
import { receiptStateOf } from '../../components/Buchungszeile/receipt';
import { Skeleton } from '../../components/states';
import { Tooltip } from '../../components/Tooltip';
import { ChevronGlyph, ClipGlyph } from './glyphs';
import { EnteredRows } from './EnteredBoxes';
import type { EnteredBox, FormRow, RenderedSection } from './model';
import { figure, type Unit } from './money';

/** One contributing journal entry, as far as the drill-down needs it. */
export interface DrillEntry {
  id: string;
  date: string;
  ref: string | null;
  description: string | null;
  /** Receipts on the booking (its own files and those on the record it was booked from); undefined where the read did not say. */
  receiptCount?: number;
  /** The Bank list's rule: no file and the statement is not the voucher (a statement-covered booking is fine). */
  needsReceipt?: boolean;
  counterparty?: string | null;
  baseMinor?: number | null;
  taxMinor?: number | null;
}

export interface DrillState {
  loading: boolean;
  failed: boolean;
  entries: DrillEntry[];
  /** How many entries the Ziffer really has (under the filter), which can exceed `entries.length`. */
  total: number;
  /** A further page is loading below the rows already shown. */
  loadingMore?: boolean;
  /** «nur ohne Beleg» is on. */
  onlyMissing?: boolean;
  /** The Ziffer's bookings summed under the filter (the sum line). `taxMinor` null: the Ziffer has no Steuer box. */
  sum?: { baseMinor: number; taxMinor: number | null };
}

/** What a drill row and its page controls do; absent, the drill is the plain list it was. */
export interface DrillActions {
  /** The booking whose receipt column is open, or null. */
  selectedId: string | null;
  onSelect: (entryId: string) => void;
  onMore: () => void;
  /** US-A07.17: take a figure entered by hand out of the return; absent where that is not possible. */
  onRemoveEntered?: (entry: EnteredBox) => void;
  /** What opens below the selected row (`vat.return_receipt_open = inline`). */
  detail?: ReactNode;
}

/** The first line of the form: the method, the period and the company's number. */
export interface FormHead {
  method: string;
  from: string;
  to: string;
  vatNumber: string | null;
}

export interface FormLineTableProps {
  sections: RenderedSection[];
  currency: Unit;
  /** The Ziffer currently expanded, or null. */
  expanded: string | null;
  drill: DrillState | null;
  onToggle: (code: string) => void;
  onOpenEntry: (entryId: string) => void;
  /** True on Saldo, where the Steueranrechnung footnote applies. */
  saldo: boolean;
  /** The drill's row and page actions (the MWST-Abrechnung screen of 12.12.2026). */
  actions?: DrillActions;
  /** `vat.return_form_rows`: `with_value` hides a detail line with no figure; declared lines always show. */
  formRows?: 'with_value' | 'all';
  /** `vat.return_form_look`: `estv` draws the form like the ESTV's own (parts, Ziffer boxes, Satz, boxed fields). */
  look?: 'list' | 'estv';
  /** The statutory rate per Ziffer from the payload (`lines[].rateBp`), for the ESTV look's Satz column. */
  rates?: ReadonlyMap<string, number | null>;
  /** `vat.return_form_labels` (D272): `short` names on the row, the official wording on hover; `official` on the row. */
  labels?: 'short' | 'official';
  /** The period's bookings without a receipt (`vat_period_checks.withoutReceipt.entryIds`): the warn clip per Ziffer. */
  missing?: ReadonlySet<string>;
  /** The «ohne Beleg» chip is on: only the Ziffern with a booking missing its receipt are drawn. */
  onlyMissing?: boolean;
  head?: FormHead;
}

/** The Ziffern with a short name (D272, round 4). Any other Ziffer keeps its official wording. */
const SHORT = new Set(['200', '205', '220', '221', '225', '230', '235', '280', '289', '299', '303', '313', '343', '383', '399', '400', '405', '410', '415', '420', '479', '500', '510', '900', '910']);

/** The words on the row: the short name unless `official`, which is the engine's label. */
function rowLabel(t: ReturnType<typeof useT>, row: FormRow, labels: 'short' | 'official'): string {
  return labels === 'short' && SHORT.has(row.code) && row.legacy !== true ? t(`vat.return.short.${row.shortKey ?? row.code}`) : row.label;
}

/** How many of the Ziffer's bookings are without a receipt. */
function missingIn(row: FormRow, missing: ReadonlySet<string> | undefined): number {
  if (missing === undefined || missing.size === 0) return 0;
  let n = 0;
  for (const id of row.entryIds) if (missing.has(id)) n += 1;
  return n;
}

/** The warn clip with its count, the words on hover (a mark, not a control). */
function MissingMark({ count }: { count: number }) {
  const t = useT();
  if (count === 0) return null;
  const words = count === 1 ? t('vat.return.zMissingOne') : t('vat.return.zMissing', { count });
  return (
    <Tooltip content={words}>
      <span className="vr-zmark" role="img" tabIndex={0} aria-label={words}>
        <ClipGlyph className="vr-zmark-glyph" />
        <span className="t-money">{count}</span>
      </span>
    </Tooltip>
  );
}

/**
 * THE WHOLE ZIFFER ROW IS THE TARGET (D272): a click anywhere on a row with bookings opens it below itself. The
 * chevron button in the row stays the keyboard control (Enter, Space, `aria-expanded`), so the table keeps its
 * row semantics; a click on any other button in the row (the mark, a link) is that button's own.
 */
function rowClick(drillable: boolean, onToggle: () => void) {
  if (!drillable) return undefined;
  return (e: MouseEvent<HTMLTableRowElement>) => {
    // A button, link or field in the row (the chevron included) handles its own click.
    if ((e.target as HTMLElement).closest('button, a, input') !== null) return;
    onToggle();
  };
}

function shown(rows: FormRow[], formRows: 'with_value' | 'all', only?: { missing?: ReadonlySet<string> }): FormRow[] {
  // The «ohne Beleg» chip: the Ziffern whose bookings miss a receipt, never a total (200 sums every turnover line).
  if (only !== undefined) return rows.filter((r) => r.declared !== true && r.code !== '200' && missingIn(r, only.missing) > 0);
  if (formRows === 'all') return rows;
  return rows.filter((r) => r.declared === true || (r.baseMinor ?? 0) !== 0 || (r.taxMinor ?? 0) !== 0 || r.entryIds.length > 0 || r.entered !== undefined);
}

/** `-` for an empty box: an en dash, which is what the rest of the Studio uses for absence. */
const DASH = '–';

export function FormLineTable({
  sections,
  currency,
  expanded,
  drill,
  onToggle,
  onOpenEntry,
  saldo,
  actions,
  formRows = 'all',
  look = 'list',
  rates,
  labels = 'short',
  missing,
  onlyMissing = false,
  head,
}: FormLineTableProps) {
  const only = onlyMissing ? { missing } : undefined;
  return (
    <Form
      sections={sections}
      currency={currency}
      expanded={expanded}
      drill={drill}
      onToggle={onToggle}
      onOpenEntry={onOpenEntry}
      saldo={saldo}
      actions={actions}
      rates={rates}
      formRows={formRows}
      boxed={look === 'estv'}
      labels={labels}
      missing={missing}
      only={only}
      head={head}
    />
  );
}


function DrillPanel({
  drill,
  known,
  onOpenEntry,
  actions,
  currency,
}: {
  drill: DrillState | null;
  known: number;
  onOpenEntry: (entryId: string) => void;
  actions?: DrillActions;
  currency: Unit;
}) {
  const t = useT();
  /** The currency is the book's: the heads name it where it is not CHF. */
  const inCurrency = (word: string) => (currency === null || currency === 'CHF' ? word : `${word} ${currency}`);
  if (drill === null || drill.loading) return <Skeleton rows={3} height={24} />;
  if (drill.failed) return <p className="vr-drill-error">{t('vat.return.drillFailed')}</p>;

  if (actions === undefined) {
    return (
      <>
        <ul className="vr-drill-list">
          {drill.entries.map((entry) => (
            <li key={entry.id}>
              <button type="button" className="vr-drill-entry" onClick={() => onOpenEntry(entry.id)}>
                <span className="vr-drill-date">{formatDate(entry.date)}</span>
                <span className="vr-drill-ref">{entry.ref ?? entry.description ?? entry.id}</span>
              </button>
            </li>
          ))}
        </ul>
        {known > drill.entries.length && (
          <p className="vr-drill-more">{t('vat.return.drillCapped', { count: known, shown: drill.entries.length })}</p>
        )}
      </>
    );
  }

  // A Ziffer with no Steuer box (200 to 299): no Steuer column, no Steuer in the sum line.
  const noTax = drill.sum?.taxMinor === null;
  return (
    <>
      <div className={noTax ? 'vr-drill-grid vr-drill-grid--notax' : 'vr-drill-grid'} role="table" aria-label={t('vat.return.drillTable')}>
        <div className="vr-drill-head" role="row">
          <span role="columnheader" data-col="date">{t('vat.return.drillCol.date')}</span>
          <span role="columnheader" data-col="ref">{t('vat.return.drillCol.ref')}</span>
          <span role="columnheader" data-col="text">{t('vat.return.drillCol.text')}</span>
          <span role="columnheader" data-col="party">{t('vat.return.drillCol.party')}</span>
          <span role="columnheader" className="vr-num" data-col="amount">{inCurrency(t('vat.return.drillCol.amount'))}</span>
          {!noTax && (
            <span role="columnheader" className="vr-num" data-col="tax">
              {inCurrency(t('vat.return.drillCol.tax'))}
            </span>
          )}
          <span role="columnheader" className="visually-hidden">{t('vat.return.drillCol.receipt')}</span>
          <span role="columnheader" className="visually-hidden">{t('vat.return.openEntry')}</span>
        </div>
        {drill.entries.length === 0 && <p className="vr-drill-none">{t('vat.return.drillNone')}</p>}
        {drill.entries.map((entry) => {
          const receipts = entry.receiptCount ?? 0;
          const missing = entry.needsReceipt ?? receipts === 0;
          const state = receiptStateOf({ attached: receipts, coming: 0, candidates: 0, missing });
          const selected = actions.selectedId === entry.id;
          // The text column says the booking's text; a booking without one leaves it empty rather than repeating
          // the Beleg-Nr. of the column beside it (it read BEL-1 twice on one row).
          const text = entry.description ?? '';
          const party = entry.counterparty ?? '';
          return (
            <Fragment key={entry.id}>
            <div
              role="row"
              tabIndex={0}
              aria-selected={selected}
              className={selected ? 'vr-drill-item vr-drill-entry vr-drill-item--selected' : 'vr-drill-item vr-drill-entry'}
              data-entry={entry.id}
              onClick={(e) => {
                // The receipt mark and the open icon are their own targets.
                if ((e.target as HTMLElement).closest('button') !== null) return;
                actions.onSelect(entry.id);
              }}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  actions.onSelect(entry.id);
                }
              }}
            >
              <span role="cell" className="vr-drill-date" data-col="date">{formatDate(entry.date)}</span>
              <span role="cell" className="vr-drill-ref" data-col="ref" title={entry.ref ?? undefined}>
                {entry.ref ?? ''}
              </span>
              <span role="cell" className="vr-drill-text" data-col="text" title={text}>
                {text}
              </span>
              <span role="cell" className="vr-drill-party" data-col="party" title={party}>
                {party}
              </span>
              <span role="cell" className="vr-num t-money" data-col="amount">{entry.baseMinor == null ? DASH : figure(entry.baseMinor)}</span>
              {!noTax && (
                <span role="cell" className="vr-num t-money" data-col="tax">
                  {entry.taxMinor == null ? DASH : figure(entry.taxMinor)}
                </span>
              )}
              <span role="cell" className="vr-drill-receipt" data-col="receipt">
                <ReceiptMark state={state} onAttach={() => actions.onSelect(entry.id)} />
              </span>
              <span role="cell" className="vr-drill-open" data-col="open">
                <IconButton
                  icon="open"
                  small
                  name={t('vat.return.openEntry')}
                  context={entry.ref ?? formatDate(entry.date)}
                  onClick={() => onOpenEntry(entry.id)}
                />
              </span>
            </div>
            {selected && actions.detail != null && <div className="vr-drill-detail">{actions.detail}</div>}
            </Fragment>
          );
        })}
      </div>
      {drill.sum !== undefined && (
        <p className="vr-drill-sum t-money">
          {drill.onlyMissing === true
            ? t('vat.return.drillSumMissing', { count: drill.total, total: known })
            : drill.sum.taxMinor === null
              ? t('vat.return.drillSumBase', { count: drill.total, amount: figure(drill.sum.baseMinor) })
              : t('vat.return.drillSum', { count: drill.total, amount: figure(drill.sum.baseMinor), tax: figure(drill.sum.taxMinor) })}
        </p>
      )}
      {drill.total > drill.entries.length && (
        <button type="button" className="btn btn--ghost btn--sm vr-drill-next" disabled={drill.loadingMore === true} onClick={actions.onMore}>
          {t('vat.return.drillMore', { count: drill.total - drill.entries.length })}
        </button>
      )}
    </>
  );
}

/** The Satz as the form prints it: 8,1 %. */
function rateWords(bp: number | null | undefined): string {
  if (bp === null || bp === undefined) return '';
  return `${(bp / 100).toFixed(1).replace('.', ',')} %`;
}

/**
 * THE FORM, ONE RENDERER IN TWO LOOKS (`vat.return_form_look`, frame §9.1 and §9.2; the page approved on 12.12.2026).
 * `estv` is laid out like the official quarterly form: the parts (I., II., III.) and their quiet sub-heads, every Ziffer in
 * a small box, the printed rate, and boxed fields in the columns Umsatz CHF and Steuer CHF; an empty field is an empty box.
 * `list` is the same rows without the boxes and the rate, a dash where the Ziffer has no figure. `vat.return_form_rows`
 * and `vat.return_form_labels` apply to both, a row with only a Steuer box lets its label take the empty Satz and Umsatz
 * cells, and the whole row opens its bookings. TILL tokens and typeface only: no crest, no logo.
 */
function Form({
  sections,
  currency,
  expanded,
  drill,
  onToggle,
  onOpenEntry,
  actions,
  rates,
  saldo,
  formRows,
  boxed,
  labels,
  missing,
  only,
  head,
}: {
  sections: RenderedSection[];
  currency: Unit;
  expanded: string | null;
  drill: DrillState | null;
  onToggle: (code: string) => void;
  onOpenEntry: (entryId: string) => void;
  actions?: DrillActions;
  rates?: ReadonlyMap<string, number | null>;
  saldo: boolean;
  formRows: 'with_value' | 'all';
  /** The ESTV's own look: Ziffer and amounts in boxes, the Satz beside the label. */
  boxed: boolean;
  labels: 'short' | 'official';
  missing?: ReadonlySet<string>;
  only?: { missing?: ReadonlySet<string> };
  head?: FormHead;
}) {
  const t = useT();
  // The phone has room for one amount per Ziffer: the Steuer where the Ziffer has one, else the Umsatz.
  const phone = useMedia(PHONE);
  const columns = phone ? 5 : 7;
  const field = (on: boolean, value: number | null) => {
    if (!boxed) return <span className="vr-form-figure t-money">{on ? (value === null ? DASH : figure(value)) : ''}</span>;
    return on ? <span className="vr-estv-field t-money">{value === null ? '' : figure(value)}</span> : <span className="vr-estv-field vr-estv-field--none" />;
  };
  // The ESTV's form of a period knows no line of an older rate; the list shows it.
  const visible = (rows: FormRow[]) => shown(boxed ? rows.filter((r) => !r.legacy) : rows, formRows, only);
  const rowsOf = (rows: FormRow[]) =>
    visible(rows).map((row) => {
        const drillable = row.entryIds.length > 0;
        const open = expanded === row.code;
        const base = row.column === 'turnover' || row.column === 'both';
        const tax = row.column === 'tax' || row.column === 'both';
        const rate = boxed && base ? rateWords(rates?.get(row.code)) : '';
        // Only a Steuer box (399 to 510): no rate is printed, as on the form, and the label spans the empty Satz and Umsatz cells.
        const wide = !base;
        // No printed rate but an Umsatz box (200, 289, 299): the label spans the empty Satz track.
        const span = phone ? undefined : wide ? 3 : rate === '' ? 2 : undefined;
        return (
          <Fragment key={row.legacy === true ? `${row.code}-legacy` : row.code}>
            <tr
              className={`${row.declared === true ? 'vr-estv-row vr-estv-row--total' : 'vr-estv-row'}${drillable ? ' vr-estv-row--click' : ''}${open ? ' vr-estv-row--open' : ''}`}
              onClick={rowClick(drillable, () => onToggle(row.code))}
            >
              <th scope="row">
                <span className="vr-estv-code">{row.code}</span>
              </th>
              <td className="vr-estv-label" colSpan={span} title={row.label}>
                <span className="vr-estv-label-text">{rowLabel(t, row, labels)}</span>
                {/* The phone: the Satz sits with the label (its own track is emptied there, never removed). */}
                {rate !== '' && (
                  <span className="vr-estv-label-rate" aria-hidden="true">
                    {rate}
                  </span>
                )}
              </td>
              {!phone && span === undefined && (
                <td className="vr-num vr-estv-rate">
                  <span className="vr-estv-rate-text">{rate}</span>
                </td>
              )}
              {phone ? (
                <td className="vr-num">{field(true, tax ? row.taxMinor : row.baseMinor)}</td>
              ) : (
                <>
                  {!wide && <td className="vr-num">{field(base, row.baseMinor)}</td>}
                  <td className="vr-num">{field(tax, row.taxMinor)}</td>
                </>
              )}
              <td className="vr-estv-mark">
                {/* A total repeats bookings its own lines already carry, so the mark stands on those. */}
                <MissingMark count={row.declared === true || row.code === '200' ? 0 : missingIn(row, missing)} />
              </td>
              <td className="vr-estv-x">
                {drillable && (
                  <button type="button" className="vr-drill" aria-expanded={open} onClick={() => onToggle(row.code)}>
                    <span className="visually-hidden">{t('vat.return.drill', { ziffer: row.code })}</span>
                    <ChevronGlyph className={open ? 'vr-chevron vr-chevron--open' : 'vr-chevron'} />
                  </button>
                )}
              </td>
            </tr>
            <EnteredRows entered={row.entered} phone={phone} tax={!base} whole={base ? row.baseMinor : row.taxMinor} onRemove={actions?.onRemoveEntered} />
            {open && (
              <tr className="vr-drill-row">
                <td colSpan={columns}>
                  {/* The box takes the row's width and never widens the form (inline-size containment); its
                      container query drops columns when it is narrow, beside the docked panel or on a phone. */}
                  <div className="vr-drill-box">
                    <DrillPanel drill={drill} known={row.entryIds.length} onOpenEntry={onOpenEntry} actions={actions} currency={currency} />
                  </div>
                </td>
              </tr>
            )}
          </Fragment>
        );
      });
  return (
    <section className={boxed ? 'vr-form vr-estv' : 'vr-form vr-estv vr-estv--list'}>
      <h2 className="vr-form-title">{t(boxed ? 'vat.return.form.estv' : 'vat.return.form.list')}</h2>
      {boxed && head !== undefined && (
        <p className="vr-form-head">
          <strong>{t(`vat.return.form.method.${head.method}`)}</strong>
          <span>{`${formatDate(head.from)} ${t('vat.return.rangeTo')} ${formatDate(head.to)}`}</span>
          {head.vatNumber !== null && <span>{head.vatNumber}</span>}
        </p>
      )}
      <table className="vr-estv-table">
        <caption className="visually-hidden">{t('vat.return.estv.caption')}</caption>
        <thead>
          <tr>
            <th scope="col">{t('vat.return.col.ziffer')}</th>
            <th scope="col" className="vr-estv-label-head">
              <span className="visually-hidden">{t('vat.return.col.label')}</span>
            </th>
            {phone ? (
              <th scope="col" className="vr-num">
                {currency ?? <span className="visually-hidden">{t('vat.return.drillCol.amount')}</span>}
              </th>
            ) : (
              <>
                <th scope="col" className="vr-num vr-estv-rate">
                  <span className={boxed ? 'vr-estv-rate-text' : 'visually-hidden'}>{t('vat.return.estv.rate')}</span>
                </th>
                <th scope="col" className="vr-num">
                  {t('vat.return.estv.turnover', { currency: currency ?? '' }).trim()}
                </th>
                <th scope="col" className="vr-num">
                  {t('vat.return.estv.tax', { currency: currency ?? '' }).trim()}
                </th>
              </>
            )}
            <th scope="col">
              <span className="visually-hidden">{t('vat.return.drillCol.receipt')}</span>
            </th>
            <th scope="col">
              <span className="visually-hidden">{t('vat.return.col.bookings')}</span>
            </th>
          </tr>
        </thead>
        {sections.map((section, at) => {
          if (visible(section.rows).length + visible(section.subRows).length === 0) return null;
          const title = t(section.titleKey);
          const part = /^[IV]+\./.test(title);
          // With only the Ziffern that miss a receipt shown, a part whose own rows are all gone still names what follows.
          const names = (s: RenderedSection) => /^[IV]+\./.test(t(s.titleKey));
          const above = part ? undefined : sections.slice(0, at).findLast(names);
          const orphan = above !== undefined && sections.slice(sections.indexOf(above), at).every((s) => visible(s.rows).length + visible(s.subRows).length === 0);
          return (
            <tbody key={section.titleKey}>
              {orphan && <SectionRow title={t(above.titleKey)} part columns={columns} />}
              <SectionRow title={title} part={part} columns={columns} />
              {rowsOf(section.rows)}
              {section.subheadKey !== undefined && visible(section.subRows).length > 0 && (
                <SectionRow title={t(section.subheadKey)} part={false} columns={columns} />
              )}
              {rowsOf(section.subRows)}
              {saldo && section.titleKey === 'vat.return.section.taxCredit' && <NoteRow note={t('vat.return.taxCreditNote')} columns={columns} />}
              {saldo && section.titleKey === 'vat.return.section.settlement' && <NoteRow note={t('vat.return.saldoPayableNote')} columns={columns} />}
            </tbody>
          );
        })}
      </table>
    </section>
  );
}

/** A part of the form (I., II., III.) at the left edge, or a quiet sub-head that starts where the labels do. */
function SectionRow({ title, part, columns }: { title: string; part: boolean; columns: number }) {
  return (
    <tr className={part ? 'vr-estv-part' : 'vr-estv-sub'}>
      {!part && <td />}
      <th scope="colgroup" colSpan={part ? columns : columns - 1}>
        {title}
      </th>
    </tr>
  );
}

/** What a Saldo filer has to know beside the figure of a part. */
function NoteRow({ note, columns }: { note: string; columns: number }) {
  return (
    <tr className="vr-estv-note">
      <td />
      <td colSpan={columns - 1}>{note}</td>
    </tr>
  );
}
