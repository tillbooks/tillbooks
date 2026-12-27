/**
 * UI pilot (owner, 21.11.2026, round 3): THE OPEN BOOKING OF A PENDENZEN LINE, read as steps
 * (`docs/planning/ui-pilot-build-brief.md`, the mockup `docs/planning/artifacts/ui-pilot-vorschlaege-round3.html`).
 *
 *  - SOLL AN HABEN ON FIXED TRACKS: Soll under its head, an arrow for "an" (its word on hover), Haben under its head.
 *    The columns are as wide as their content; the spare space sits between Haben and MWST, so MWST and Betrag keep
 *    the right edge, aligned with the row's amount. A full row lets the account's name yield (its words on hover).
 *  - AN ACCOUNT'S NAME ONCE (`lines.account_names`), its number after that.
 *  - THE VAT SHARE as a % mark with its figure under the amount (`lines.vat_mark`: or a badge, or on hover only).
 *  - SEVERAL STEPS (`lines.multi_view`): `steps` shows one step at a time under a tab row (each step with its sum, a
 *    check once seen) and a last tab "Alle" with every line, lightly grouped; `list` every step under the other;
 *    `statement` the processor's statement (each step plus or minus, equal the bank). `lines.multi_start` picks the
 *    tab an opened booking starts on; `lines.part_fields` gives a step's parts their own fields or none.
 *
 * D261 (`lines.open_layout = two_rows`, the owner's pick A "Zwei Zeilen" of 04.12.2026, the default): Soll, an, Haben,
 * MWST, Betrag under their heads, with no label column unless the rows shown have several parts ("Teil", the parts'
 * names). Soll and Haben share the width by their content and wrap rather than cut, so the longer account is never cut
 * while the shorter one has room left; the editable side's field shows its number and name in full. The steps read
 * "Buchung 1 Verkäufe" (their sums on hover); "Alle" groups each step under "Buchung n name" with its sum. Aufteilen
 * sits at the head's end, where a part's remove sits. A phone stacks the fields under their own heads and reads a
 * part in two lines. `one_row` keeps the layout before (the step's name in the first column, fixed tracks).
 *
 * This file only LAYS OUT. What a part books and which fields it has are the host's (`FullLine`): the steps come from
 * `steps.ts`, every field is a node the host draws for a part (`fieldFor`, `vatFieldFor`, `amountFor`, `removeFor`).
 */
import { isValidElement, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { useT } from '../../i18n';
import { ArrowAnGlyph, PercentGlyph, StatusSuccessGlyph, StatusWarnGlyph, TextLinesGlyph } from '../icons';
import { Tooltip } from '../Tooltip';
import { bzFigure, bzListDate, useBzOpenLayout } from './Buchungszeile';
import { NamesOnce, legCount, partCount, startStep, stepEditSide, stepGross, stepSide, stepTaxCode, stepVat, stepVatAccount, type BookingPart, type BookingStep } from './steps';
import './BzBooking.css';

export interface BzBookingView {
  multi: 'steps' | 'list' | 'statement';
  start: 'first_with_fields' | 'all';
  /** `lines.multi_all_place`: the tab "Alle" before the step tabs or after them. */
  allPlace: 'first' | 'last';
  partFields: 'fields' | 'read';
  vatMark: 'pct' | 'chip' | 'hover';
  names: 'once' | 'always';
}

export const BZ_BOOKING_VIEW_DEFAULT: BzBookingView = { multi: 'steps', start: 'all', allPlace: 'first', partFields: 'fields', vatMark: 'pct', names: 'once' };

export interface BzBookingProps {
  steps: readonly BookingStep[];
  currency: string;
  /** The line, signed (money in positive): the statement's total. */
  lineMinor: number;
  /** The bank's ledger account and the clearing account: the statement reads the other side of each part. */
  bankId: string | null;
  viaId?: string | null;
  view: BzBookingView;
  /** An account's number and name, from the chart (undefined: the id is shown). */
  accountOf: (id: string) => { number: string; name: string } | undefined;
  /** A MWST code in words ("USt 8.1 %"). */
  taxWords: (code: string | null) => string;
  /** The field of a part's editable side; `full` says whether it shows the account's name (names once). */
  fieldFor?: (part: BookingPart, full: boolean) => ReactNode;
  /** The MWST field of an editable part, or null (then the code is read). */
  vatFieldFor?: (part: BookingPart) => ReactNode;
  /**
   * UI pilot unit 2: the account field of a step's row that sets every part of the step (a payout's sales, its fees),
   * on the side the parts share; `full` as for `fieldFor`. Null, or parts that edit different sides: the row is read.
   */
  stepFieldFor?: (step: BookingStep, full: boolean) => ReactNode;
  /** UI pilot unit 2: the MWST field of a step's row that sets every part of the step, or null (then read). */
  stepVatFieldFor?: (step: BookingStep) => ReactNode;
  /** The amount field of a split's further part, or null (then the figure is read). */
  amountFor?: (part: BookingPart) => ReactNode;
  /** "Position entfernen" of a split's further part. */
  removeFor?: (part: BookingPart) => ReactNode;
  /** Tools in the head's first cell (Aufteilen). */
  tools?: ReactNode;
  /** One line instead of the parts (Abgeglichen mit ..., Wird nicht gebucht), or the loading words. */
  note?: ReactNode;
  /**
   * Side-by-side round 1 (item 9): the one step's name of a single booking ("Kartenzahlung", the bank's own word for the
   * transaction), shown as step 1 before its first part.
   */
  singleLabel?: string | null;
}

/** The step's name in the reader's words: its own (a creditor payment's), else its kind's. */
function useStepName(): (step: Pick<BookingStep, 'kind' | 'name'>) => string {
  const t = useT();
  return (step) => (typeof step.name === 'string' && step.name !== '' ? step.name : t(`lines.steps.kind.${step.kind}`));
}

export function BzBooking({ steps, currency, lineMinor, bankId, viaId = null, view, accountOf, taxWords, fieldFor, vatFieldFor, stepFieldFor, stepVatFieldFor, amountFor, removeFor, tools, note, singleLabel = null }: BzBookingProps) {
  const t = useT();
  const stepName = useStepName();
  const two = useBzOpenLayout() === 'two_rows';
  const multi = steps.length > 1;
  const [current, setCurrent] = useState<number | 'all'>(() => startStep(steps, view.start));
  const [seen, setSeen] = useState<ReadonlySet<number>>(() => new Set(typeof current === 'number' ? [current] : []));
  // The steps can arrive after the booking opened (a payout's composition is read on open): start again then.
  const shape = steps.map((s) => `${s.key}:${s.parts.length}`).join('|');
  useEffect(() => {
    const at = startStep(steps, view.start);
    setCurrent(at);
    setSeen(new Set(typeof at === 'number' ? [at] : []));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape, view.start]);

  const wrapRef = useRef<HTMLDivElement | null>(null);
  useShareByContent(wrapRef);
  const names = new NamesOnce(view.names === 'always');
  /**
   * D261 (`two_rows`): whether the rows shown have the label column ("Teil"). Set per view below, before its rows are
   * drawn; `one_row` always has it.
   */
  let lab = true;
  const warned = (p: BookingPart) => typeof p.warn === 'string' && p.warn !== '';
  /** The grid's own marks: the layout and whether it has the label column. */
  const gridMarks = () => (two ? { 'data-open-layout': 'two_rows', 'data-lab': lab ? 'on' : 'off' } : {});
  const figure = (minor: number) => bzFigure(minor, currency);

  // --- cells -------------------------------------------------------------------------------------------------
  /** The Soll or Haben track of a cell (a phone stacks them: Soll on its own line, then an Haben). */
  const track = (key: string) => (key === 'd' ? ' bzb-soll' : key === 'c' ? ' bzb-haben' : '');
  /** D261 (`two_rows`): a field's own head on a phone, where the head row is gone (hidden on a desktop). */
  const phoneHead = (words: string) => (two ? <span className="bzb-ph" aria-hidden="true">{words}</span> : null);
  const sideHead = (key: string) => phoneHead(key === 'd' ? t('lines.legs.debit') : t('lines.legs.credit'));
  const plainAcc = (id: string | null, key: string) => {
    if (id === null) return <span key={key} className={`bzb-c bzb-acc bzb-acc--none${track(key)}`} />;
    const a = accountOf(id);
    const full = names.full(id);
    const words = a === undefined ? id : `${a.number} ${a.name}`.trim();
    return (
      <span key={key} className={`bzb-c bzb-acc${track(key)}`} title={words}>
        {sideHead(key)}
        {a === undefined ? id : <><span className="bz-no t-num">{a.number}</span>{full ? a.name : null}</>}
      </span>
    );
  };
  const side = (part: BookingPart, which: 'debit' | 'credit', key: string, readOnly: boolean) => {
    const id = which === 'debit' ? part.debitId : part.creditId;
    if (!readOnly && part.edit === which && fieldFor !== undefined) {
      const node = fieldFor(part, names.full(id));
      if (node !== null && node !== undefined)
        return (
          <span key={key} className={`bzb-c bzb-field${track(key)}`}>
            {sideHead(key)}
            {node}
          </span>
        );
    }
    return plainAcc(id, key);
  };
  const arrowGlyph = (
    <Tooltip content={t('lines.steps.an')}>
      <span className="bzb-c bzb-an" role="img" aria-label={t('lines.steps.an')} tabIndex={-1}>
        <ArrowAnGlyph size={16} />
      </span>
    </Tooltip>
  );
  // D261: in two rows the arrow has its own cell (a phone places the cell, never the tooltip's wrapper).
  const arrow = (key: string) =>
    two ? (
      <span key={key} className="bzb-c bzb-ancell">
        {arrowGlyph}
      </span>
    ) : (
      <Tooltip key={key} content={t('lines.steps.an')}>
        <span className="bzb-c bzb-an" role="img" aria-label={t('lines.steps.an')} tabIndex={-1}>
          <ArrowAnGlyph size={16} />
        </span>
      </Tooltip>
    );
  const vatTip = (vat: number, account: string | null) => {
    const a = account === null ? undefined : accountOf(account);
    return a === undefined ? t('lines.steps.vatPlain', { amount: figure(vat) }) : t('lines.steps.vat', { amount: figure(vat), account: `${a.number} ${a.name}` });
  };
  const amount = (gross: number, vat: number | null, vatAccount: string | null, key: string, field?: ReactNode) => {
    const amountHead = phoneHead(t('lines.legs.amount'));
    if (field !== undefined && field !== null)
      return (
        <span key={key} className="bzb-c bzb-num bzb-num--field">
          {amountHead}
          {field}
        </span>
      );
    const fig = <span className="t-num">{figure(gross)}</span>;
    if (vat === null || vat === 0)
      return (
        <span key={key} className="bzb-c bzb-num">
          {amountHead}
          {fig}
        </span>
      );
    const tip = vatTip(vat, vatAccount);
    if (view.vatMark === 'hover') {
      return (
        <Tooltip key={key} content={tip}>
          <span className="bzb-c bzb-num" tabIndex={-1} data-vat-mark="hover">
            {fig}
          </span>
        </Tooltip>
      );
    }
    const mark = (
      <Tooltip content={tip}>
        <span className={view.vatMark === 'chip' ? 'bzb-vat bzb-vat--chip t-num' : 'bzb-vat t-num'} tabIndex={-1} data-vat-mark={view.vatMark} aria-label={tip}>
          <span className="bzb-vat__pct" aria-hidden="true">
            <PercentGlyph size={16} />
          </span>
          {figure(vat)}
        </span>
      </Tooltip>
    );
    return (
      <span key={key} className={view.vatMark === 'chip' ? 'bzb-c bzb-num bzb-num--chip' : 'bzb-c bzb-num'}>
        {amountHead}
        {view.vatMark === 'chip' ? (
          <>
            {mark}
            {fig}
          </>
        ) : (
          <>
            {fig}
            {mark}
          </>
        )}
      </span>
    );
  };
  const vatCell = (part: BookingPart, key: string, readOnly: boolean) => {
    const field = !readOnly && part.edit !== null && vatFieldFor !== undefined ? vatFieldFor(part) : null;
    if (field !== null && field !== undefined)
      return (
        <span key={key} className="bzb-c bzb-field bzb-field--vat">
          {phoneHead(t('lines.legs.vat'))}
          {field}
        </span>
      );
    return (
      <span key={key} className="bzb-c bzb-vatcode">
        {phoneHead(t('lines.legs.vat'))}
        {taxWords(part.taxCode)}
      </span>
    );
  };

  /** One part: its label, Soll, an, Haben, the spare, MWST, Betrag, the slot. */
  const partRow = (part: BookingPart, label: ReactNode, readOnly: boolean, cls = '') => {
    const cells = [side(part, 'debit', 'd', readOnly), arrow('an'), side(part, 'credit', 'c', readOnly), vatCell(part, 'v', readOnly), amount(part.grossMinor, part.vatMinor, part.vatAccountId, 'n', readOnly ? undefined : amountFor?.(part))];
    const warned = typeof part.warn === 'string' && part.warn !== '';
    return (
      <div key={part.key} className={['bzb-row', cls, two ? (cells.some(isFieldCell) ? 'bzb-row--fields' : 'bzb-row--read') : ''].filter(Boolean).join(' ')} role="row" data-part={part.key}>
        {(!two || lab) && (
          <span className="bzb-c bzb-lab" role="cell">
            {warned && (
              <Tooltip content={part.warn as string}>
                <span className="bzb-warn" role="img" aria-label={part.warn as string} tabIndex={0} data-part-warn={part.key}>
                  <StatusWarnGlyph size={16} />
                </span>
              </Tooltip>
            )}
            {label}
          </span>
        )}
        {cells.slice(0, 3)}
        {!two && <span className="bzb-c bzb-gap" />}
        {cells.slice(3)}
        <span className="bzb-c bzb-slot">{readOnly ? null : removeFor?.(part)}</span>
      </div>
    );
  };
  /** A step as one row: its accounts where every part shares them, its code, its sum with its VAT. */
  const stepRow = (step: BookingStep, label: ReactNode) => {
    const only = step.parts.length === 1 ? step.parts[0] : undefined;
    if (only !== undefined) return partRow(only, label, false, 'bzb-row--step');
    const code = stepTaxCode(step);
    // UI pilot unit 2: the step row's fields set every part, on the one side all its parts edit.
    const editSide = stepEditSide(step);
    const stepSideCell = (which: 'debit' | 'credit', key: string) => {
      if (editSide === which && stepFieldFor !== undefined) {
        const node = stepFieldFor(step, names.full(stepSide(step, which)));
        if (node !== null && node !== undefined)
          return (
            <span key={key} className={`bzb-c bzb-field${track(key)}`}>
              {sideHead(key)}
              {node}
            </span>
          );
      }
      return plainAcc(stepSide(step, which), key);
    };
    const stepVatField = editSide !== null && stepVatFieldFor !== undefined ? stepVatFieldFor(step) : null;
    const cells = [stepSideCell('debit', 'd'), arrow('an'), stepSideCell('credit', 'c')];
    return (
      <div key={`${step.key}-row`} className={['bzb-row bzb-row--step', two ? (cells.some(isFieldCell) || (stepVatField !== null && stepVatField !== undefined) ? 'bzb-row--fields' : 'bzb-row--read') : ''].filter(Boolean).join(' ')} role="row" data-step-row={step.key}>
        {(!two || lab) && (
          <span className="bzb-c bzb-lab" role="cell">
            {label}
          </span>
        )}
        {cells}
        {!two && <span className="bzb-c bzb-gap" />}
        {stepVatField !== null && stepVatField !== undefined ? (
          <span className="bzb-c bzb-field bzb-field--vat">
            {phoneHead(t('lines.legs.vat'))}
            {stepVatField}
          </span>
        ) : (
          <span className="bzb-c bzb-vatcode">
            {phoneHead(t('lines.legs.vat'))}
            {code === undefined ? t('lines.steps.mixedVat') : taxWords(code)}
          </span>
        )}
        {amount(stepGross(step), stepVat(step), stepVatAccount(step), 'n')}
        <span className="bzb-c bzb-slot" />
      </div>
    );
  };
  /** A part's name: its note (an invoice), else the payout member it books ("Verkauf 13.11."), else none. */
  const partWords = (p: BookingPart): string | null => p.note ?? (p.member !== undefined ? `${t(`lines.steps.member.${p.member.kind}`)}${p.member.day !== null ? ` ${bzListDate(p.member.day)}` : ''}` : null);
  const partName = (p: BookingPart): ReactNode => {
    const words = partWords(p);
    return words === null ? null : (
      <span className="bzb-note" title={words}>
        {words}
      </span>
    );
  };
  const partsOf = (step: BookingStep) => step.parts.map((p) => partRow(p, partName(p), view.partFields === 'read'));
  const head = (first: ReactNode) => (
    <div className="bzb-row bzb-row--head" role="row">
      {(!two || lab) && (
        <span className="bzb-c bzb-lh bzb-lab" role="columnheader">
          {two ? t('lines.legs.part') : first}
        </span>
      )}
      <span className="bzb-c bzb-lh" role="columnheader">
        {t('lines.legs.debit')}
      </span>
      <span className="bzb-c bzb-lh" aria-hidden="true" />
      <span className="bzb-c bzb-lh" role="columnheader">
        {t('lines.legs.credit')}
      </span>
      {!two && <span className="bzb-c bzb-gap" aria-hidden="true" />}
      <span className="bzb-c bzb-lh" role="columnheader">
        {t('lines.legs.vat')}
      </span>
      <span className="bzb-c bzb-lh bzb-num" role="columnheader">
        {t('lines.legs.amount')}
      </span>
      {/* D261: in two rows Aufteilen sits at the head's end, above the parts' remove. */}
      {two && tools !== undefined && tools !== null ? <span className="bzb-c bzb-slot bzb-slot--tools">{tools}</span> : <span className="bzb-c bzb-slot" aria-hidden="true" />}
    </div>
  );
  const headFirst = (words: string) => (
    <span className="bzb-headfirst">
      <span>{words}</span>
      {!two && tools}
    </span>
  );
  const stepBadge = (i: number) => <span className="bzb-k t-num">{i + 1}</span>;

  // --- the views -----------------------------------------------------------------------------------------------
  let body: ReactNode;
  if (note !== undefined && note !== null && steps.length === 0) {
    lab = !two;
    body = (
      <div className="bzb" role="table" aria-label={t('lines.legs.label')} {...gridMarks()}>
        {head(headFirst(t('lines.legs.head')))}
        <div className="bzb-row bzb-row--note" role="row">
          <span className="bzb-c bzb-note-line" role="cell">
            {note}
          </span>
        </div>
      </div>
    );
  } else if (!multi) {
    const step = steps[0];
    // D261: a single booking has no label column unless a part has a name or a warning (the step is the line itself).
    lab = !two || (step?.parts ?? []).some((p) => partWords(p) !== null || warned(p));
    body = (
      <div className="bzb" role="table" aria-label={t('lines.legs.label')} {...gridMarks()}>
        {head(headFirst(t('lines.legs.head')))}
        {step?.parts.map((p, i) =>
          partRow(
            p,
            partName(p) ??
              (!two && i === 0 && singleLabel !== null ? (
                <span className="bzb-step" data-single-step="">
                  <span className="bzb-k t-num">1</span>
                  <span className="bzb-step__name">{singleLabel}</span>
                </span>
              ) : null),
            false,
          ),
        )}
        {note !== undefined && note !== null && (
          <div className="bzb-row bzb-row--note" role="row">
            <span className="bzb-c bzb-note-line" role="cell">
              {note}
            </span>
          </div>
        )}
      </div>
    );
  } else if (view.multi === 'statement') {
    body = <Statement steps={steps} lineMinor={lineMinor} bankId={bankId} viaId={viaId} names={names} figure={figure} accountOf={accountOf} taxWords={taxWords} fieldFor={fieldFor} amount={amount} stepName={stepName} tools={tools} />;
  } else if (view.multi === 'list') {
    lab = true;
    body = (
      <div className="bzb" role="table" aria-label={t('lines.legs.label')} {...gridMarks()}>
        {head(headFirst(t('lines.legs.head')))}
        {steps.map((s, i) => (
          <StepBlock key={s.key}>
            {stepRow(
              s,
              <span className="bzb-step">
                {stepBadge(i)}
                <span className="bzb-step__name">{stepName(s)}</span>
              </span>,
            )}
            {s.parts.length > 1 && partsOf(s)}
          </StepBlock>
        ))}
      </div>
    );
  } else {
    const all = current === 'all';
    const at = typeof current === 'number' ? Math.min(current, steps.length - 1) : 0;
    const step = steps[at] as BookingStep;
    // D261: "Alle" and a step of several parts have the label column ("Teil"); a step of one part has none.
    lab = !two || all || step.parts.length > 1 || step.parts.some(warned);
    body = (
      <>
        <StepTabs
          two={two}
          allPlace={view.allPlace}
          steps={steps}
          current={current}
          seen={seen}
          figure={figure}
          stepName={stepName}
          onPick={(v) => {
            setCurrent(v);
            if (typeof v === 'number') setSeen((s) => new Set([...s, v]));
          }}
        />
        <div className="bzb" role="table" aria-label={all ? t('lines.steps.allHead') : t('lines.steps.step', { n: at + 1 })} data-step={all ? 'all' : at} {...gridMarks()}>
          {head(headFirst(all ? t('lines.steps.allHead') : t('lines.steps.step', { n: at + 1 })))}
          {all
            ? steps.map((s, i) => {
                // D261 fix 2: a step that IS its one part (a creditor payment named by its words) reads as that part's
                // row under "Alle", named by them; no heading repeats them.
                const only = s.parts.length === 1 ? s.parts[0] : undefined;
                if (only !== undefined && typeof s.name === 'string' && s.name !== '' && s.name === only.note)
                  return (
                    <StepBlock key={s.key}>
                      {partRow(only, partName(only), view.partFields === 'read')}
                    </StepBlock>
                  );
                return (
                <StepBlock key={s.key}>
                  <div className="bzb-row bzb-row--group" role="row" data-group={s.key}>
                    {two ? (
                      // D261: "Buchung 2 Verkäufe" and the step's sum, a hairline above it.
                      <span className="bzb-c bzb-group" role="cell">
                        <span className="bzb-group__name">
                          {t('lines.steps.step', { n: i + 1 })} {stepName(s)}
                        </span>
                        <span className="bzb-group__sum t-num">{figure(stepGross(s))}</span>
                      </span>
                    ) : (
                      <span className="bzb-c bzb-group" role="cell">
                        {stepBadge(i)}
                        <span>{stepName(s)}</span>
                        {s.parts.length > 1 && <span className="bzb-group__sum t-num">{figure(stepGross(s))}</span>}
                      </span>
                    )}
                  </div>
                  {s.parts.length > 1 ? partsOf(s) : s.parts.map((p) => partRow(p, <span className="bzb-note">{partWords(p) ?? (s.kind === 'payout' ? t(lineMinor > 0 ? 'lines.steps.bankIn' : 'lines.steps.bankOut') : stepName(s))}</span>, view.partFields === 'read'))}
                </StepBlock>
                );
              })
            : (
                <>
                  {stepRow(
                    step,
                    two ? (
                      // D261: the step's name is its tab; its row says how many parts it sets.
                      step.parts.length > 1 ? <span className="bzb-dim">{t('lines.steps.parts', { count: step.parts.length })}</span> : null
                    ) : (
                      <span className="bzb-step">
                        <span className="bzb-step__name">{stepName(step)}</span>
                        {step.parts.length > 1 && <span className="bzb-dim">{t('lines.steps.parts', { count: step.parts.length })}</span>}
                      </span>
                    ),
                  )}
                  {step.parts.length > 1 && partsOf(step)}
                </>
              )}
        </div>
      </>
    );
  }
  return (
    <div className="bzb-wrap" data-bz-booking={view.multi} data-vat-mark={view.vatMark} ref={wrapRef}>
      {body}
    </div>
  );
}

/** The width a cell needs to show its value on one line: measured with every line break off, then restored. */
function oneLineWidth(cell: HTMLElement): number {
  const touched = [cell, ...Array.from(cell.querySelectorAll<HTMLElement>('*'))];
  const saved = touched.map((el) => el.style.whiteSpace);
  for (const el of touched) el.style.whiteSpace = 'nowrap';
  let need = Math.max(cell.scrollWidth, cell.clientWidth);
  for (const el of touched) if (el !== cell && el.clientWidth > 0) need = Math.max(need, cell.clientWidth + el.scrollWidth - el.clientWidth);
  touched.forEach((el, i) => { el.style.whiteSpace = saved[i] ?? ''; });
  return Math.ceil(need) + 2; // scrollWidth rounds a text's fraction of a pixel down: without the margin it wraps
}

/**
 * D261 (`two_rows`, pick A: "Soll und Haben teilen sich die Breite nach ihrem Inhalt, damit der längere Name nicht
 * gekürzt wird, solange der kürzere Platz übrig hat"). The grid stretches Soll and Haben evenly, so with a long name in
 * each (the Alle view of a payout) both could wrap although the shorter fits whole. Where that happens the shorter
 * column gets its whole width and the longer one the rest (`--bzb-soll-w`, `--bzb-haben-w`, BzBooking.css); where
 * neither fits even half, they share by their needs, so both wrap alike instead of one taking three lines; where both
 * fit, the grid stays as the CSS draws it. Measured again on every render and on
 * every width change. A phone stacks Soll above Haben: nothing to share there.
 */
function useShareByContent(wrapRef: { current: HTMLDivElement | null }): void {
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    if (wrap === null) return undefined;
    const fit = () => {
      for (const grid of Array.from(wrap.querySelectorAll<HTMLElement>(".bzb[data-open-layout='two_rows']"))) {
        grid.style.removeProperty('--bzb-soll-w');
        grid.style.removeProperty('--bzb-haben-w');
        const soll = Array.from(grid.querySelectorAll<HTMLElement>('.bzb-soll'));
        const haben = Array.from(grid.querySelectorAll<HTMLElement>('.bzb-haben'));
        if (soll.length === 0 || haben.length === 0) continue;
        const s0 = soll[0]!.getBoundingClientRect();
        const h0 = haben[0]!.getBoundingClientRect();
        if (s0.width === 0 || h0.width === 0 || Math.abs(s0.top - h0.top) > 4) continue; // stacked or not drawn
        const sNeed = Math.max(...soll.map(oneLineWidth));
        const hNeed = Math.max(...haben.map(oneLineWidth));
        if (sNeed <= s0.width + 1 && hNeed <= h0.width + 1) continue; // both whole already
        const total = s0.width + h0.width;
        let s: number;
        if (sNeed + hNeed <= total) s = sNeed + (total - sNeed - hNeed) / 2; // both fit: share the spare evenly
        else if (Math.min(sNeed, hNeed) <= total / 2) s = hNeed <= sNeed ? total - hNeed : sNeed; // the shorter fits in its half: whole, the other the rest
        else s = (total * sNeed) / (sNeed + hNeed); // neither fits its half: by their needs, so both wrap alike (judge r3: 3 lines beside 1)
        if (Math.abs(s - s0.width) < 1) continue;
        grid.style.setProperty('--bzb-soll-w', `${Math.floor(s)}px`);
        grid.style.setProperty('--bzb-haben-w', `${Math.floor(total - s)}px`);
        // A column narrower than its longest word would spill: then the even split stays.
        if (grid.scrollWidth > grid.clientWidth + 1 || soll.some((c) => c.scrollWidth > c.clientWidth + 1) || haben.some((c) => c.scrollWidth > c.clientWidth + 1)) {
          grid.style.removeProperty('--bzb-soll-w');
          grid.style.removeProperty('--bzb-haben-w');
        }
      }
    };
    fit();
    // Again when the width changes, and when a value's words arrive (a select names its account after it loads, inside
    // the select, without drawing the booking again); one fit per frame.
    let frame = 0;
    const later = () => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => { frame = 0; fit(); });
    };
    const words = typeof MutationObserver === 'undefined' ? null : new MutationObserver(later);
    words?.observe(wrap, { childList: true, characterData: true, subtree: true });
    if (typeof ResizeObserver === 'undefined') return () => { words?.disconnect(); if (frame !== 0) cancelAnimationFrame(frame); };
    let width = wrap.getBoundingClientRect().width;
    const observer = new ResizeObserver(() => {
      const next = wrap.getBoundingClientRect().width;
      if (Math.abs(next - width) < 1) return;
      width = next;
      later();
    });
    observer.observe(wrap);
    return () => {
      observer.disconnect();
      words?.disconnect();
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  });
}

/** D261: a cell that holds a field (a phone reads a row of fields stacked, a row of reads in two lines). */
function isFieldCell(node: ReactNode): boolean {
  if (!isValidElement(node)) return false;
  const cls = (node.props as { className?: unknown }).className;
  return typeof cls === 'string' && /(^| )bzb-(field|num--field)( |$)/.test(cls);
}

function StepBlock({ children }: { children: ReactNode }) {
  return <div className="bzb-block" role="rowgroup">{children}</div>;
}

/** The tab row: each step with its number (a check once seen), its name and its sum; the last tab "Alle". */
/** D261: up to this many steps every step tab keeps its name (two rows); past it only the shown one does. */
const MANY_STEPS = 6;

function StepTabs({ two = false, allPlace = 'first', steps, current, seen, figure, stepName, onPick }: { two?: boolean; allPlace?: 'first' | 'last'; steps: readonly BookingStep[]; current: number | 'all'; seen: ReadonlySet<number>; figure: (minor: number) => string; stepName: (step: Pick<BookingStep, 'kind' | 'name'>) => string; onPick: (v: number | 'all') => void }) {
  const t = useT();
  const stepOrder = steps.map((_, i) => i);
  // 20.12.2026 (`lines.multi_all_place`): "Alle" comes first by default, the person may keep it last.
  const order: (number | 'all')[] = allPlace === 'last' ? [...stepOrder, 'all'] : ['all', ...stepOrder];
  // Side-by-side round 1, item 3: one line always; the least words that fit (BzBooking.css `data-fit`).
  const listRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el === null) return undefined;
    const fit = () => {
      for (const level of ['0', '1', '2']) {
        el.dataset.fit = level;
        if (el.scrollWidth <= el.clientWidth + 1) break;
      }
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, [current, steps.length]);
  const onKey = (e: KeyboardEvent<HTMLButtonElement>, v: number | 'all') => {
    const i = order.indexOf(v);
    const next = e.key === 'ArrowRight' ? order[(i + 1) % order.length] : e.key === 'ArrowLeft' ? order[(i - 1 + order.length) % order.length] : undefined;
    if (next === undefined) return;
    e.preventDefault();
    onPick(next);
    const el = (e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])[order.indexOf(next)];
    el?.focus();
  };
  const allTab = (
    <button
      type="button"
      role="tab"
      className="bzb-tab bzb-tab--all"
      aria-selected={current === 'all'}
      tabIndex={current === 'all' ? 0 : -1}
      aria-label={t('lines.steps.allHead')}
      onClick={() => onPick('all')}
      onKeyDown={(e) => onKey(e, 'all')}
      {...(two ? { title: `${t('lines.steps.all')} ${t('lines.steps.parts', { count: partCount(steps) })}` } : {})}
    >
      {two ? (
        // D261 (pick A): "Alle 12", the count of its parts (a VAT share is its part's code, not a part); "Alle 12
        // Teile" on hover. The one-row layout keeps its "n Zeilen".
        <>
          <span className="bzb-tab__b">{t('lines.steps.all')}</span>
          <span className="bzb-tab__n t-num">{partCount(steps)}</span>
        </>
      ) : (
        <>
          <span className="bzb-tab__k">
            <TextLinesGlyph size={16} />
          </span>
          {t('lines.steps.all')}
          <span className="bzb-tab__n t-num">{t('lines.steps.allLegs', { count: legCount(steps) })}</span>
        </>
      )}
    </button>
  );
  return (
    <div
      className="bzb-tabs"
      role="tablist"
      aria-label={t('lines.steps.label')}
      ref={listRef}
      data-open-layout={two ? 'two_rows' : undefined}
      // D261 (pick A, the mockup's phone rule `!ph || on`): past 6 steps only the shown step names itself, every other
      // one its name and sum on hover (and in its accessible name), so 12 steps fit on a line or two.
      data-many={two && steps.length > MANY_STEPS ? '' : undefined}
    >
      {allPlace !== 'last' && allTab}
      {steps.map((s, i) => {
        const on = current === i;
        const wasSeen = seen.has(i) && !on;
        return (
          <button
            key={s.key}
            type="button"
            role="tab"
            className={['bzb-tab', wasSeen ? 'bzb-tab--seen' : ''].filter(Boolean).join(' ')}
            aria-selected={on}
            tabIndex={on ? 0 : -1}
            aria-label={`${t('lines.steps.step', { n: i + 1 })} ${stepName(s)}${wasSeen ? `, ${t('lines.steps.seen')}` : ''}`}
            title={`${stepName(s)} ${figure(stepGross(s))}`}
            onClick={() => onPick(i)}
            onKeyDown={(e) => onKey(e, i)}
          >
            {two ? (
              // D261: "Buchung 1 Auszahlung", its sum on hover; a check once seen.
              <>
                {wasSeen && (
                  <span className="bzb-tab__seen" aria-hidden="true">
                    <StatusSuccessGlyph size={16} />
                  </span>
                )}
                <span className="bzb-tab__b t-num">{t('lines.steps.step', { n: i + 1 })}</span>
                <span className="bzb-tab__name">{stepName(s)}</span>
              </>
            ) : (
              <>
                <span className="bzb-tab__k t-num">{wasSeen ? <StatusSuccessGlyph size={16} /> : i + 1}</span>
                <span className="bzb-tab__name">{stepName(s)}</span>
                <span className="bzb-tab__n t-num">{figure(stepGross(s))}</span>
              </>
            )}
          </button>
        );
      })}
      {allPlace === 'last' && allTab}
    </div>
  );
}

/**
 * `lines.multi_view = statement`: the booking read like the processor's statement. Each step plus or minus on the
 * account its money goes to, then the total the bank shows (the payout step itself is that total).
 */
function Statement({
  steps,
  lineMinor,
  bankId,
  viaId,
  names,
  figure,
  accountOf,
  taxWords,
  fieldFor,
  amount,
  stepName,
  tools,
}: {
  steps: readonly BookingStep[];
  lineMinor: number;
  bankId: string | null;
  viaId: string | null;
  names: NamesOnce;
  figure: (minor: number) => string;
  accountOf: (id: string) => { number: string; name: string } | undefined;
  taxWords: (code: string | null) => string;
  fieldFor?: ((part: BookingPart, full: boolean) => ReactNode) | undefined;
  amount: (gross: number, vat: number | null, vatAccount: string | null, key: string) => ReactNode;
  stepName: (step: Pick<BookingStep, 'kind' | 'name'>) => string;
  tools?: ReactNode;
}) {
  const t = useT();
  const own = (id: string | null) => id !== null && (id === bankId || id === viaId);
  /** The account a part's money goes to, and whether it adds to the bank (+) or takes from it (−). */
  const counter = (p: BookingPart): { id: string | null; plus: boolean; side: 'debit' | 'credit' } => (own(p.debitId) ? { id: p.creditId, plus: true, side: 'credit' } : { id: p.debitId, plus: false, side: 'debit' });
  const acc = (p: BookingPart) => {
    const c = counter(p);
    if (p.edit === c.side && fieldFor !== undefined) {
      const node = fieldFor(p, names.full(c.id));
      if (node !== null && node !== undefined) return <span className="bzb-c bzb-field">{node}</span>;
    }
    const a = c.id === null ? undefined : accountOf(c.id);
    return (
      <span className="bzb-c bzb-acc" title={a === undefined ? (c.id ?? '') : `${a.number} ${a.name}`}>
        {a === undefined ? c.id : <><span className="bz-no t-num">{a.number}</span>{names.full(c.id) ? a.name : null}</>}
      </span>
    );
  };
  const signed = (plus: boolean) => <span className={plus ? 'bzb-sign bzb-sign--plus' : 'bzb-sign bzb-sign--minus'}>{plus ? '+' : '−'}</span>;
  const members = steps.filter((s) => s.kind !== 'payout');
  const bank = bankId === null ? undefined : accountOf(bankId);
  const via = viaId === null ? undefined : accountOf(viaId);
  return (
    <div className="bzb bzb--stm" role="table" aria-label={t('lines.legs.label')}>
      <div className="bzb-row bzb-row--head" role="row">
        <span className="bzb-c bzb-lh bzb-lab" role="columnheader">
          <span className="bzb-headfirst">{tools}</span>
        </span>
        <span className="bzb-c bzb-lh bzb-num" role="columnheader">
          {t('lines.legs.amount')}
        </span>
        <span className="bzb-c bzb-lh" role="columnheader">
          {t('lines.statement.account')}
        </span>
        <span className="bzb-c bzb-lh" role="columnheader">
          {t('lines.legs.vat')}
        </span>
      </div>
      {members.map((s, i) => (
        <div key={s.key} className="bzb-block" role="rowgroup">
          {s.parts.map((p, j) => {
            const c = counter(p);
            return (
              <div key={p.key} className="bzb-row" role="row" data-part={p.key}>
                <span className="bzb-c bzb-lab" role="cell">
                  {j === 0 ? (
                    <span className="bzb-step">
                      <span className="bzb-k t-num">{i + 1}</span>
                      <span className="bzb-step__name">{stepName(s)}</span>
                    </span>
                  ) : (
                    <span className="bzb-note">{p.note ?? (p.member !== undefined ? `${t(`lines.steps.member.${p.member.kind}`)}${p.member.day !== null ? ` ${bzListDate(p.member.day)}` : ''}` : null)}</span>
                  )}
                </span>
                <span className="bzb-c bzb-num bzb-num--signed">
                  {signed(c.plus)}
                  {amount(p.grossMinor, p.vatMinor, p.vatAccountId, 'n')}
                </span>
                {acc(p)}
                <span className="bzb-c bzb-vatcode">{taxWords(p.taxCode)}</span>
              </div>
            );
          })}
        </div>
      ))}
      <div className="bzb-row bzb-row--total" role="row">
        <span className="bzb-c bzb-lab bzb-total" role="cell">
          {t(lineMinor > 0 ? 'lines.statement.totalIn' : 'lines.statement.totalOut')}
        </span>
        <span className="bzb-c bzb-num bzb-num--signed bzb-total">
          {signed(lineMinor > 0)}
          <span className="t-num">{figure(Math.abs(lineMinor))}</span>
        </span>
        <span className="bzb-c bzb-acc">
          {bank !== undefined && (
            <>
              <span className="bz-no t-num">{bank.number}</span>
              {bank.name}
            </>
          )}
          {via !== undefined && <span className="bzb-dim"> {t('lines.statement.via', { account: via.number })}</span>}
        </span>
        <span className="bzb-c" />
      </div>
    </div>
  );
}

/** The person's view of an open booking, from the preferences (each a setting with the owner's pick as default). */
export function bookingViewOf(v: { multi: unknown; start: unknown; allPlace?: unknown; partFields: unknown; vatMark: unknown; names: unknown }): BzBookingView {
  const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(value as T) ? (value as T) : fallback);
  return {
    multi: pick(v.multi, ['steps', 'list', 'statement'], 'steps'),
    start: pick(v.start, ['first_with_fields', 'all'], 'all'),
    allPlace: pick(v.allPlace, ['first', 'last'], 'first'),
    partFields: pick(v.partFields, ['fields', 'read'], 'fields'),
    vatMark: pick(v.vatMark, ['pct', 'chip', 'hover'], 'pct'),
    names: pick(v.names, ['once', 'always'], 'once'),
  };
}

/** A memo of the view for a host that reads the preferences itself. */
export function useBookingView(multi: unknown, start: unknown, partFields: unknown, vatMark: unknown, names: unknown, allPlace?: unknown): BzBookingView {
  return useMemo(() => bookingViewOf({ multi, start, allPlace, partFields, vatMark, names }), [multi, start, allPlace, partFields, vatMark, names]);
}
