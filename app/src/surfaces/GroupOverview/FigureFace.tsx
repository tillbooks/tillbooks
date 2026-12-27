/**
 * D211 point 3: what a large tile shows of its page's key figure. The value as a large tabular number,
 * and under it ONE short line: an icon from the existing set plus a number where the engine gives one
 * (the words on hover and in the accessible name, never colour alone), or one or two words where no
 * number does. `tone: 'warn'` is the warn ink; the accent stays the posting click's (D137).
 *
 * Nothing here computes a figure: the value and the line are `area_figures`'s, formatted with the
 * Studio's own formatters. A sub code the Studio does not know shows no line (never an engine code).
 */
import type { ReactElement } from 'react';

import { formatMoney, formatPrefsNow, useT } from '../../i18n';
import { CalendarGlyph, StatusNeutralGlyph, StatusPendingGlyph, StatusSuccessGlyph, StatusWarnGlyph, VOCABULARY, type GlyphProps } from '../../components/icons';
import { LockGlyph } from '../../components/states/glyphs';
import { Tooltip } from '../../components/Tooltip';
import { useBankLead, useBankNeedsYou } from '../../app/chrome';
import { periodTitle } from '../../lib/vatPeriodLabel';
import { bpNumber } from '../Uebersicht/Kpi';
import type { AreaFigure, AreaFigureSub, AreaFigureValue } from './areaFigures';

type Glyph = (props: GlyphProps) => ReactElement;

/** The icon of each sub code the Studio words. A code missing here shows no line. */
const SUB_GLYPH: Readonly<Record<string, Glyph>> = {
  proposals: VOCABULARY.approve.glyph,
  this_month: CalendarGlyph,
  unmatched: VOCABULARY.link.glyph,
  gap: StatusWarnGlyph,
  open: StatusNeutralGlyph,
  to_deliver: StatusPendingGlyph,
  drafts: StatusNeutralGlyph,
  overdue: StatusWarnGlyph,
  ready: StatusPendingGlyph,
  awaiting_approval: StatusPendingGlyph,
  exceptions: StatusWarnGlyph,
  to_review: StatusPendingGlyph,
  payable: StatusPendingGlyph,
  flagged: VOCABULARY.flag.glyph,
  filed: StatusSuccessGlyph,
  unfiled: StatusWarnGlyph,
  locked_through: LockGlyph,
  due: StatusPendingGlyph,
  since_jan: CalendarGlyph,
  reconciled: StatusSuccessGlyph,
  drift: StatusWarnGlyph,
  never_posted: StatusNeutralGlyph,
  critical: StatusWarnGlyph,
  difference: StatusWarnGlyph,
  billable: CalendarGlyph,
};

/** Codes whose zero says nothing worth a line (no overdue money, no proposal, nothing critical). */
const QUIET_AT_ZERO: ReadonlySet<string> = new Set(['overdue', 'proposals', 'critical', 'gap', 'flagged']);

/** A count with the house thousands mark (`1'234`). */
export function formatCount(n: number): string {
  return String(Math.trunc(n)).replace(/\B(?=(\d{3})+(?!\d))/g, "'");
}

/** A `YYYY-MM` period in the person's date format: `10.2026`, `2026-10` or `10/2026`. */
export function formatPeriod(period: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(period);
  // A MWST period by its label: 2026-Q3 reads «Q3/2026», 2026-M07 «07/2026», 2026-Y «2026».
  if (m === null) return periodTitle(period);
  const [, year, month] = m as unknown as [string, string, string];
  const format = formatPrefsNow().dateFormat;
  if (format === 'iso') return `${year}-${month}`;
  if (format === 'us') return `${month}/${year}`;
  return `${month}.${year}`;
}

/** The value as text, the currency apart so it can sit smaller beside the amount. */
function valueText(value: AreaFigureValue): { currency: string | null; text: string } {
  switch (value.kind) {
    case 'money': {
      const full = formatMoney(value.minor, value.currency);
      const prefix = `${value.currency} `;
      return full.startsWith(prefix) ? { currency: value.currency, text: full.slice(prefix.length) } : { currency: null, text: full };
    }
    case 'count':
      return { currency: null, text: formatCount(value.n) };
    case 'percent':
      return { currency: null, text: `${bpNumber(value.bp)} %` };
    case 'period':
      return { currency: null, text: formatPeriod(value.period) };
  }
}

/** The figure itself, or the words that stand in for one ("Nichts gesperrt"), never a fake zero. */
export function FigureValue({ figure }: { figure: AreaFigure }) {
  const t = useT();
  const code = figure.sub?.code;
  if (code === 'none_locked' || code === 'nothing_logged') {
    return <span className="area-tile-figure area-tile-figure--words">{t(code === 'none_locked' ? 'groupOverview.nothingLocked' : 'groupOverview.nothingLogged')}</span>;
  }
  const { currency, text } = valueText(figure.value);
  return (
    <span className={figure.value.kind === 'money' ? 'area-tile-figure t-money' : 'area-tile-figure t-num'}>
      {currency !== null ? <span className="area-tile-currency">{currency} </span> : null}
      {text}
    </span>
  );
}

/** The number a sub line shows, or null for a line of words. */
function subValue(sub: AreaFigureSub): string | null {
  if (sub.minor !== undefined) return formatMoney(sub.minor, sub.currency ?? 'CHF');
  if (sub.n !== undefined) return formatCount(sub.n);
  if (sub.period !== undefined) return formatPeriod(sub.period);
  return null;
}

/** D276 fix: the sub codes whose word is a noun that follows its count («1 Lücke», «2 Lücken»), `subCount.<code>`. */
const COUNT_WORDS: ReadonlySet<string> = new Set(['drafts', 'exceptions', 'proposals', 'gap', 'drift', 'difference']);

/** The short word beside a sub line's number: its count's form when it counts a noun, else the code's one word. */
function subWord(t: ReturnType<typeof useT>, sub: AreaFigureSub): string {
  if (sub.n !== undefined && sub.minor === undefined && COUNT_WORDS.has(sub.code)) return t(`groupOverview.subCount.${sub.code}.${sub.n === 1 ? 'one' : 'other'}`);
  return t(`groupOverview.sub.${sub.code}`);
}

/** The one line under the figure, or nothing (an unknown code, or a zero that says nothing). */
export function SubLine({ sub }: { sub: AreaFigureSub | undefined }) {
  const t = useT();
  if (sub === undefined) return null;
  const Glyph = SUB_GLYPH[sub.code];
  if (Glyph === undefined) return null;
  const zero = (sub.minor ?? sub.n) === 0;
  if (zero && QUIET_AT_ZERO.has(sub.code)) return null;
  const value = subValue(sub);
  const className = sub.tone === 'warn' ? 'area-tile-sub is-warn' : 'area-tile-sub';
  if (value === null) {
    // No number: the icon and one or two words, which are the line's own name.
    return (
      <span className={className}>
        <Glyph size={16} />
        <span>{t(`groupOverview.sub.${sub.code}`)}</span>
      </span>
    );
  }
  // A number: the icon, the number and its one short word ("überfällig"), so the line reads on its own;
  // the full sentence on hover and in the tile's accessible name (D211 browser pass, 18.11.2026: a bare
  // amount in warn ink did not say what it was).
  const words = t(`groupOverview.subValue.${sub.code}`, { value });
  return (
    <span className={className}>
      <Tooltip content={words}>
        <span className="area-tile-sub__face" aria-hidden="true">
          <Glyph size={16} />
          <span className={sub.minor !== undefined ? 't-money' : 't-num'}>{value}</span>
          <span>{subWord(t, sub)}</span>
        </span>
      </Tooltip>
      <span className="visually-hidden">{words}</span>
    </span>
  );
}

/**
 * D276 (pick A «Gleiche Zahl, gleiche Worte»): the Bankzeilen tile leads with the menu's figure and its words
 * (`nav.bank_count`): «4 brauchen dich», with «17 offen · 13 mit Vorschlag» small under it. Until the menu's figure is
 * known it shows the engine's figure and line as before, so nothing is blank.
 */
export function BankInboxFigure({ figure }: { figure: AreaFigure }) {
  const open = figure.value.kind === 'count' ? figure.value.n : 0;
  const proposals = figure.sub?.code === 'proposals' ? (figure.sub.n ?? 0) : 0;
  const lead = useBankLead(open, proposals, useBankNeedsYou());
  if (figure.value.kind !== 'count' || lead === null) {
    return (
      <>
        <FigureValue figure={figure} />
        <SubLine sub={figure.sub} />
      </>
    );
  }
  return (
    <>
      <span className="area-tile-lead">
        <Tooltip content={lead.words} placement="bottom" align="start" anchor=".group-tile">
          <span className="area-tile-figure t-num" tabIndex={-1} aria-hidden="true">
            {formatCount(lead.count)}
          </span>
        </Tooltip>
        <span className="area-tile-lead__word" aria-hidden="true">
          {lead.word}
        </span>
        <span className="visually-hidden">{lead.words}</span>
      </span>
      <span className="area-tile-sub t-num">{lead.sub}</span>
    </>
  );
}
