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
 * This file only LAYS OUT. What a part books and which fields it has are the host's (`FullLine`): the steps come from
 * `steps.ts`, every field is a node the host draws for a part (`fieldFor`, `vatFieldFor`, `amountFor`, `removeFor`).
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { useT } from '../../i18n';
import { ArrowAnGlyph, PercentGlyph, StatusSuccessGlyph, StatusWarnGlyph, TextLinesGlyph } from '../icons';
import { Tooltip } from '../Tooltip';
import { bzFigure, bzListDate } from './Buchungszeile';
import { NamesOnce, legCount, startStep, stepEditSide, stepGross, stepSide, stepTaxCode, stepVat, stepVatAccount, type BookingPart, type BookingStep, type StepKind } from './steps';
import './BzBooking.css';

export interface BzBookingView {
  multi: 'steps' | 'list' | 'statement';
  start: 'first_with_fields' | 'all';
  partFields: 'fields' | 'read';
  vatMark: 'pct' | 'chip' | 'hover';
  names: 'once' | 'always';
}

export const BZ_BOOKING_VIEW_DEFAULT: BzBookingView = { multi: 'steps', start: 'first_with_fields', partFields: 'fields', vatMark: 'pct', names: 'once' };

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

/** The step's name in the reader's words. */
function useStepName(): (kind: StepKind) => string {
  const t = useT();
  return (kind) => t(`lines.steps.kind.${kind}`);
}

export function BzBooking({ steps, currency, lineMinor, bankId, viaId = null, view, accountOf, taxWords, fieldFor, vatFieldFor, stepFieldFor, stepVatFieldFor, amountFor, removeFor, tools, note, singleLabel = null }: BzBookingProps) {
  const t = useT();
  const stepName = useStepName();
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

  const names = new NamesOnce(view.names === 'always');
  const figure = (minor: number) => bzFigure(minor, currency);

  // --- cells -------------------------------------------------------------------------------------------------
  /** The Soll or Haben track of a cell (a phone stacks them: Soll on its own line, then an Haben). */
  const track = (key: string) => (key === 'd' ? ' bzb-soll' : key === 'c' ? ' bzb-haben' : '');
  const plainAcc = (id: string | null, key: string) => {
    if (id === null) return <span key={key} className={`bzb-c bzb-acc bzb-acc--none${track(key)}`} />;
    const a = accountOf(id);
    const full = names.full(id);
    const words = a === undefined ? id : `${a.number} ${a.name}`.trim();
    return (
      <span key={key} className={`bzb-c bzb-acc${track(key)}`} title={words}>
        {a === undefined ? id : <><span className="bz-no t-num">{a.number}</span>{full ? a.name : null}</>}
      </span>
    );
  };
  const side = (part: BookingPart, which: 'debit' | 'credit', key: string, readOnly: boolean) => {
    const id = which === 'debit' ? part.debitId : part.creditId;
    if (!readOnly && part.edit === which && fieldFor !== undefined) {
      const node = fieldFor(part, names.full(id));
      if (node !== null && node !== undefined) return <span key={key} className={`bzb-c bzb-field${track(key)}`}>{node}</span>;
    }
    return plainAcc(id, key);
  };
  const arrow = (key: string) => (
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
    if (field !== undefined && field !== null) return <span key={key} className="bzb-c bzb-num bzb-num--field">{field}</span>;
    const fig = <span className="t-num">{figure(gross)}</span>;
    if (vat === null || vat === 0) return <span key={key} className="bzb-c bzb-num">{fig}</span>;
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
    if (field !== null && field !== undefined) return <span key={key} className="bzb-c bzb-field bzb-field--vat">{field}</span>;
    return (
      <span key={key} className="bzb-c bzb-vatcode">
        {taxWords(part.taxCode)}
      </span>
    );
  };

  /** One part: its label, Soll, an, Haben, the spare, MWST, Betrag, the slot. */
  const partRow = (part: BookingPart, label: ReactNode, readOnly: boolean, cls = '') => (
    <div key={part.key} className={['bzb-row', cls].filter(Boolean).join(' ')} role="row" data-part={part.key}>
      <span className="bzb-c bzb-lab" role="cell">
        {typeof part.warn === 'string' && part.warn !== '' && (
          <Tooltip content={part.warn}>
            <span className="bzb-warn" role="img" aria-label={part.warn} tabIndex={0} data-part-warn={part.key}>
              <StatusWarnGlyph size={16} />
            </span>
          </Tooltip>
        )}
        {label}
      </span>
      {side(part, 'debit', 'd', readOnly)}
      {arrow('an')}
      {side(part, 'credit', 'c', readOnly)}
      <span className="bzb-c bzb-gap" />
      {vatCell(part, 'v', readOnly)}
      {amount(part.grossMinor, part.vatMinor, part.vatAccountId, 'n', readOnly ? undefined : amountFor?.(part))}
      <span className="bzb-c bzb-slot">{readOnly ? null : removeFor?.(part)}</span>
    </div>
  );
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
        if (node !== null && node !== undefined) return <span key={key} className={`bzb-c bzb-field${track(key)}`}>{node}</span>;
      }
      return plainAcc(stepSide(step, which), key);
    };
    const stepVatField = editSide !== null && stepVatFieldFor !== undefined ? stepVatFieldFor(step) : null;
    return (
      <div key={`${step.key}-row`} className="bzb-row bzb-row--step" role="row" data-step-row={step.key}>
        <span className="bzb-c bzb-lab" role="cell">
          {label}
        </span>
        {stepSideCell('debit', 'd')}
        {arrow('an')}
        {stepSideCell('credit', 'c')}
        <span className="bzb-c bzb-gap" />
        {stepVatField !== null && stepVatField !== undefined ? (
          <span className="bzb-c bzb-field bzb-field--vat">{stepVatField}</span>
        ) : (
          <span className="bzb-c bzb-vatcode">{code === undefined ? t('lines.steps.mixedVat') : taxWords(code)}</span>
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
      <span className="bzb-c bzb-lh bzb-lab" role="columnheader">
        {first}
      </span>
      <span className="bzb-c bzb-lh" role="columnheader">
        {t('lines.legs.debit')}
      </span>
      <span className="bzb-c bzb-lh" aria-hidden="true" />
      <span className="bzb-c bzb-lh" role="columnheader">
        {t('lines.legs.credit')}
      </span>
      <span className="bzb-c bzb-gap" aria-hidden="true" />
      <span className="bzb-c bzb-lh" role="columnheader">
        {t('lines.legs.vat')}
      </span>
      <span className="bzb-c bzb-lh bzb-num" role="columnheader">
        {t('lines.legs.amount')}
      </span>
      <span className="bzb-c bzb-slot" aria-hidden="true" />
    </div>
  );
  const headFirst = (words: string) => (
    <span className="bzb-headfirst">
      <span>{words}</span>
      {tools}
    </span>
  );
  const stepBadge = (i: number) => <span className="bzb-k t-num">{i + 1}</span>;

  // --- the views -----------------------------------------------------------------------------------------------
  let body: ReactNode;
  if (note !== undefined && note !== null && steps.length === 0) {
    body = (
      <div className="bzb" role="table" aria-label={t('lines.legs.label')}>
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
    body = (
      <div className="bzb" role="table" aria-label={t('lines.legs.label')}>
        {head(headFirst(t('lines.legs.head')))}
        {step?.parts.map((p, i) =>
          partRow(
            p,
            partName(p) ??
              (i === 0 && singleLabel !== null ? (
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
    body = (
      <div className="bzb" role="table" aria-label={t('lines.legs.label')}>
        {head(headFirst(t('lines.legs.head')))}
        {steps.map((s, i) => (
          <StepBlock key={s.key}>
            {stepRow(
              s,
              <span className="bzb-step">
                {stepBadge(i)}
                <span className="bzb-step__name">{stepName(s.kind)}</span>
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
    body = (
      <>
        <StepTabs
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
        <div className="bzb" role="table" aria-label={all ? t('lines.steps.allHead') : t('lines.steps.step', { n: at + 1 })} data-step={all ? 'all' : at}>
          {head(headFirst(all ? t('lines.steps.allHead') : t('lines.steps.step', { n: at + 1 })))}
          {all
            ? steps.map((s, i) => (
                <StepBlock key={s.key}>
                  <div className="bzb-row bzb-row--group" role="row" data-group={s.key}>
                    <span className="bzb-c bzb-group" role="cell">
                      {stepBadge(i)}
                      <span>{stepName(s.kind)}</span>
                      {s.parts.length > 1 && <span className="bzb-group__sum t-num">{figure(stepGross(s))}</span>}
                    </span>
                  </div>
                  {s.parts.length > 1 ? partsOf(s) : s.parts.map((p) => partRow(p, <span className="bzb-note">{partWords(p) ?? (s.kind === 'payout' ? t(lineMinor > 0 ? 'lines.steps.bankIn' : 'lines.steps.bankOut') : stepName(s.kind))}</span>, view.partFields === 'read'))}
                </StepBlock>
              ))
            : (
                <>
                  {stepRow(
                    step,
                    <span className="bzb-step">
                      <span className="bzb-step__name">{stepName(step.kind)}</span>
                      {step.parts.length > 1 && <span className="bzb-dim">{t('lines.steps.parts', { count: step.parts.length })}</span>}
                    </span>,
                  )}
                  {step.parts.length > 1 && partsOf(step)}
                </>
              )}
        </div>
      </>
    );
  }
  return (
    <div className="bzb-wrap" data-bz-booking={view.multi} data-vat-mark={view.vatMark}>
      {body}
    </div>
  );
}

function StepBlock({ children }: { children: ReactNode }) {
  return <div className="bzb-block" role="rowgroup">{children}</div>;
}

/** The tab row: each step with its number (a check once seen), its name and its sum; the last tab "Alle". */
function StepTabs({ steps, current, seen, figure, stepName, onPick }: { steps: readonly BookingStep[]; current: number | 'all'; seen: ReadonlySet<number>; figure: (minor: number) => string; stepName: (kind: StepKind) => string; onPick: (v: number | 'all') => void }) {
  const t = useT();
  const order: (number | 'all')[] = [...steps.map((_, i) => i), 'all'];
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
  return (
    <div className="bzb-tabs" role="tablist" aria-label={t('lines.steps.label')} ref={listRef}>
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
            aria-label={`${t('lines.steps.step', { n: i + 1 })} ${stepName(s.kind)}${wasSeen ? `, ${t('lines.steps.seen')}` : ''}`}
            title={`${stepName(s.kind)} ${figure(stepGross(s))}`}
            onClick={() => onPick(i)}
            onKeyDown={(e) => onKey(e, i)}
          >
            <span className="bzb-tab__k t-num">{wasSeen ? <StatusSuccessGlyph size={16} /> : i + 1}</span>
            <span className="bzb-tab__name">{stepName(s.kind)}</span>
            <span className="bzb-tab__n t-num">{figure(stepGross(s))}</span>
          </button>
        );
      })}
      <button
        type="button"
        role="tab"
        className="bzb-tab bzb-tab--all"
        aria-selected={current === 'all'}
        tabIndex={current === 'all' ? 0 : -1}
        aria-label={t('lines.steps.allHead')}
        onClick={() => onPick('all')}
        onKeyDown={(e) => onKey(e, 'all')}
      >
        <span className="bzb-tab__k">
          <TextLinesGlyph size={16} />
        </span>
        {t('lines.steps.all')}
        <span className="bzb-tab__n t-num">{t('lines.steps.allLegs', { count: legCount(steps) })}</span>
      </button>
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
  stepName: (kind: StepKind) => string;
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
                      <span className="bzb-step__name">{stepName(s.kind)}</span>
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
export function bookingViewOf(v: { multi: unknown; start: unknown; partFields: unknown; vatMark: unknown; names: unknown }): BzBookingView {
  const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(value as T) ? (value as T) : fallback);
  return {
    multi: pick(v.multi, ['steps', 'list', 'statement'], 'steps'),
    start: pick(v.start, ['first_with_fields', 'all'], 'first_with_fields'),
    partFields: pick(v.partFields, ['fields', 'read'], 'fields'),
    vatMark: pick(v.vatMark, ['pct', 'chip', 'hover'], 'pct'),
    names: pick(v.names, ['once', 'always'], 'once'),
  };
}

/** A memo of the view for a host that reads the preferences itself. */
export function useBookingView(multi: unknown, start: unknown, partFields: unknown, vatMark: unknown, names: unknown): BzBookingView {
  return useMemo(() => bookingViewOf({ multi, start, partFields, vatMark, names }), [multi, start, partFields, vatMark, names]);
}
