/**
 * turnover-2, ONE CARD OF THE UMSATZ BOARD, by the owner's clickable page of 22.12.2026
 * (`docs/planning/artifacts/umsatz-anpassen-2212.html`), beside the Insights card it shares its record, its drawing and
 * its gestures with.
 *
 *  - The title opens every booking of the card, a value opens its own, below itself.
 *  - The sliders open the editor, the agent button takes a sentence about this card. The grip moves it, X takes it off,
 *    the corner sizes it: these three come when the card is pointed at or focused. Arrow keys do on the grip and the
 *    corner what dragging does.
 *  - A card with its total large puts the figure beside its months where there is room.
 *  - Small figures that stand next to each other are one line (`FigureStrip`).
 *
 * Whatever is drawn is what `turnover_chart_data` answered; the card computes no figure.
 */
import { useId, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';

import { formatMoney, useI18n } from '../../i18n';
import { FloatingCard } from '../../components/FloatingCard';
import { IconButton } from '../../components/IconButton';
import { Tooltip } from '../../components/Tooltip';
import { ErrorBanner } from '../../components/states/ErrorBanner';
import { Skeleton } from '../../components/states/Skeleton';
import { InsightChart, TREND_SERIES, type InsightCategory } from '../../components/charts/InsightChart';
import { axisLabel } from '../../components/charts/insightScale';
import { PullOutline } from '../../components/workspace/Board';
import { CornerGrip } from '../../components/workspace/CornerGrip';
import { useCornerPull } from '../../components/workspace/useCornerPull';
import { useWidth } from '../../components/workspace/useWidth';
import type { Err } from '../../lib/client';
import { comparesInPercent } from '../../../../src/core/percentChange.js';
import { BarRows, ListTable } from './BoardLists';
import {
  DIMENSIONS,
  hasHeight,
  isEvents,
  isFigure,
  isFixed,
  isLook,
  isTime,
  measureLabel,
  nameOf,
  sameValue,
  valueWords,
  widthName,
  windowWords,
  type BoardChart,
  type ChartData,
  type OpenValue,
} from './boardModel';

/** A chart's figures as the board holds them: the last answer stays while a newer one is read. */
export interface Figures {
  chart: BoardChart;
  data: ChartData | null;
  error: Err | null;
}

/** What the figures leave out, in words; a card that already says it is empty does not say it again. */
function notesIn(t: ReturnType<typeof useI18n>['t'], locale: 'en' | 'de-CH', data: ChartData | null, empty: boolean): string[] {
  return (data?.notes ?? [])
    .filter((n) => !(empty && (n.code === 'nothing_booked' || n.code === 'nothing_together')))
    .map((n) => {
      const others = (n.others ?? []).map((o) => o.label[locale]).join(', ');
      return t(`umsatz.board.note.${n.code}${n.code === 'also_called' && others === '' ? '_hidden' : ''}`, { name: n.label?.[locale] ?? '', others, account: n.account ?? (n.accounts ?? []).map((a) => (a.elsewhere === true ? a.number : `${formatMoney(a.amountMinor, 'CHF')} (${a.number})`)).join(', ') });
    });
}

/** What the acts of a card do; the board writes each at once. */
export interface CardActs {
  onOpen: (value: OpenValue | null) => void;
  onEdit: (chartId: string | null) => void;
  onRemove: (chart: BoardChart) => void;
  onMove: (chartId: string, by: 1 | -1) => void;
  onGrip: (event: ReactPointerEvent<HTMLButtonElement>, chart: BoardChart) => void;
  onSize: (chart: BoardChart, w: number, h: number) => void;
  /** The agent's redraw from one sentence: null when it took, else why not, in words. */
  onAgent: (chart: BoardChart, sentence: string) => Promise<string | null>;
  onKeep: () => void;
  /** The agent's marks are seen. */
  onSeen: () => void;
}

const PLOT = { 1: 132, 2: 204, 3: 300 } as const;
const STEP = 90;

/** «+36 % gegenüber Vorperiode (CHF 109'639.80)»; against nothing only what it was. */
export function deltaWords(t: (key: string, vars?: Record<string, string | number>) => string, data: ChartData): string {
  const before = data.previousTotal;
  if (before === null || before === undefined || data.compare === null || data.compare === undefined) return '';
  const word = t(`umsatz.figures.compareWord.${data.compare.mode}`);
  const value = valueWords(before, data.unit, data.currency).replace(' ', '\u00a0');
  if (data.total === null || !comparesInPercent(data.total, before)) return `${word} ${value}`;
  const pct = Math.round(((data.total - before) * 100) / Math.abs(before));
  return t('umsatz.figures.delta', { sign: pct > 0 ? '+' : '', pct, word, value });
}

/** What the figure is made of, on the hover of its title: the lines of the VAT return, the clearing account. */
export function hintOf(t: (key: string, vars?: Record<string, string | number>) => string, chart: BoardChart, data: ChartData | null): string | null {
  const lines = (l: readonly string[]) => (l.length === 0 ? '–' : l.join(', '));
  switch (chart.measure) {
    case 'turnover':
    case 'sales':
    case 'average':
      return t(`umsatz.figures.hint.${chart.measure}`);
    case 'payouts':
      return t('umsatz.figures.hint.payouts', { clearing: lines(data?.clearing ?? []) });
    case 'to_book':
      return t('umsatz.board.hintToBook');
    case 'output_vat': {
      const vat = data?.vat;
      if (vat === undefined) return null;
      if (vat.input === null) return t('umsatz.figures.hint.vatSaldo', { lines: lines(vat.output.formLines) });
      return t('umsatz.figures.hint.vat', { lines: lines(vat.output.formLines), input: valueWords(vat.input.amountMinor, 'money', data?.currency), inLines: lines(vat.input.formLines), net: valueWords(vat.output.amountMinor - vat.input.amountMinor, 'money', data?.currency) });
    }
    case 'fee_input_vat':
      return data?.vat?.input === null || data?.vat === undefined ? null : t('umsatz.figures.hint.fees', { lines: lines(data.vat.input!.formLines) });
    default:
      return null;
  }
}

const Hint = ({ text, below = false, children }: { text: string | null; below?: boolean; children: ReactNode }) =>
  text === null ? (
    <>{children}</>
  ) : (
    <Tooltip
      placement={below ? 'bottom' : 'top'}
      content={
        <span className="umsatz-lines">
          {text.split('\n').map((l) => (
            <span key={l}>{l}</span>
          ))}
        </span>
      }
    >
      {children as never}
    </Tooltip>
  );

function AgentField({ chart, name, onAgent, onClose }: { chart: BoardChart; name: string; onAgent: CardActs['onAgent']; onClose: () => void }) {
  const { t } = useI18n();
  const id = useId();
  const [sentence, setSentence] = useState('');
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (sentence.trim() === '' || busy) return;
    setBusy(true);
    const why = await onAgent(chart, sentence.trim());
    setBusy(false);
    setRefused(why);
    if (why === null) onClose();
  };
  return (
    <form className="umsatz-agent" onSubmit={(e) => void send(e)}>
      <label className="visually-hidden" htmlFor={id}>
        {t('umsatz.board.agentLabel', { name })}
      </label>
      <input
        id={id}
        className="field"
        value={sentence}
        placeholder={t('umsatz.board.agentPlaceholder')}
        autoComplete="off"
        autoFocus
        onChange={(e) => {
          setSentence(e.target.value);
          setRefused(null);
        }}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return;
          e.stopPropagation();
          onClose();
        }}
      />
      <button type="submit" className="btn btn--secondary btn--sm" disabled={busy || sentence.trim() === ''}>
        {t('umsatz.board.agentSend')}
      </button>
      {refused === null ? null : <p role="alert">{refused}</p>}
    </form>
  );
}

/** The card's acts, in the order of the clickable page: move, agent, adjust, take off. */
export function CardTools({ chart, name, editing, phone, inStrip = false, inlineAgent = false, agentOpen = false, onAgentOpen, acts }: {
  chart: BoardChart;
  name: string;
  editing: boolean;
  phone: boolean;
  inStrip?: boolean;
  /** `insights.agent_edit` is `inline`: the card draws the field itself. */
  inlineAgent?: boolean;
  agentOpen?: boolean;
  onAgentOpen?: (open: boolean) => void;
  acts: CardActs;
}) {
  const { t } = useI18n();
  const agentAnchor = useRef<HTMLSpanElement | null>(null);
  const withAgent = !phone && !inStrip && !isFixed(chart) && onAgentOpen !== undefined;
  const closeAgent = () => {
    onAgentOpen?.(false);
    agentAnchor.current?.querySelector('button')?.focus({ preventScroll: true });
  };
  const onGripKey = (e: KeyboardEvent) => {
    const by = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key] as 1 | -1 | undefined;
    if (by === undefined) return;
    e.preventDefault();
    acts.onMove(chart.id, by);
  };
  return (
    <span className="umsatz-tools">
      {phone ? null : (
        <IconButton icon="move" small className="umsatz-grip" name={t('umsatz.board.move', { name })} context={t('umsatz.board.moveHint')} data-grip={chart.id} onPointerDown={(e) => acts.onGrip(e, chart)} onKeyDown={onGripKey} />
      )}
      {withAgent ? (
        <span ref={agentAnchor}>
          <IconButton icon="agent" small name={t('umsatz.board.agent')} context={name} aria-expanded={agentOpen} onClick={() => onAgentOpen?.(!agentOpen)} />
          <FloatingCard open={agentOpen && !inlineAgent} anchorRef={agentAnchor} align="end" estimate={56} follow dialog aria-label={t('umsatz.board.agentLabel', { name })} className="umsatz-pop umsatz-pop--agent" onDismiss={closeAgent}>
            <AgentField chart={chart} name={name} onAgent={acts.onAgent} onClose={closeAgent} />
          </FloatingCard>
        </span>
      ) : null}
      <IconButton icon="customize" small name={t('umsatz.board.edit')} context={name} data-edit={chart.id} aria-expanded={editing} onClick={() => acts.onEdit(editing ? null : chart.id)} />
      {phone ? null : <IconButton quiet={false} icon="close" small className="umsatz-off" name={t('umsatz.board.remove')} context={name} onClick={() => acts.onRemove(chart)} />}
    </span>
  );
}

/** Small figures side by side: each its words, its value and what it was. */
export function FigureStrip({ charts, figures, toBook, editing, open, phone, acts, style }: {
  charts: readonly BoardChart[];
  figures: ReadonlyMap<string, Figures>;
  /** What Buchen would add; null while it is read or has no source. */
  toBook: number | null;
  editing: string | null;
  open: OpenValue | null;
  phone: boolean;
  acts: CardActs;
  style: CSSProperties;
}) {
  const { t, locale } = useI18n();
  return (
    <section className="umsatz-tile umsatz-strip" aria-label={t('umsatz.figures.kpis')} style={style}>
      {charts.map((c) => {
        const f = figures.get(c.id);
        const data = f?.data ?? null;
        const value = c.measure === 'to_book' ? toBook : (data?.total ?? null);
        const unit = c.measure === 'to_book' ? 'count' : (data?.unit ?? 'money');
        const mine: OpenValue = { chartId: c.id };
        const on = sameValue(open, mine);
        const name = c.title ?? measureLabel(c.measure, locale);
        const nothing = value === null || value === 0;
        const waiting = value === null && f?.error == null && (c.measure !== 'to_book' ? data === null : false);
        const before = data?.previousTotal;
        return (
          <div key={c.id} className={`umsatz-fig${editing === c.id ? ' is-editing' : ''}${on ? ' is-open' : ''}`} data-card={c.id}>
            <Hint text={hintOf(t, c, data)} below>
              <button type="button" className="umsatz-fig__open" aria-disabled={nothing || undefined} aria-expanded={nothing ? undefined : on} onClick={() => (nothing ? undefined : acts.onOpen(on ? null : mine))}>
                <span className="umsatz-dim">{name}</span>
                <span className="num">{waiting ? '\u2007' : valueWords(value, unit, data?.currency)}</span>
                {before !== null && before !== undefined && data?.compare && !phone ? <span className="num umsatz-dim umsatz-small">{`${t(`umsatz.figures.compareWord.${data.compare.mode}`)} ${valueWords(before, unit, data.currency)}`}</span> : null}
                {notesIn(t, locale, data, false).map((words) => (
                  <span key={words} className="umsatz-dim umsatz-small">{words}</span>
                ))}
              </button>
            </Hint>
            <CardTools chart={c} name={name} editing={editing === c.id} phone={phone} inStrip acts={acts} />
          </div>
        );
      })}
    </section>
  );
}

export interface BoardCardProps {
  chart: BoardChart;
  figures: Figures | undefined;
  /** The rows of room the board gives the card. */
  level: number;
  style: CSSProperties;
  editing: boolean;
  /** The editor stands inside this card, over its end. */
  editorInside: boolean;
  open: OpenValue | null;
  full: boolean;
  onFull: () => void;
  phone: boolean;
  resize: boolean;
  inlineAgent: boolean;
  toBook: number | null;
  acts: CardActs;
  detail: (width: number) => ReactNode;
  /** The settlement events, for the card that lists them. */
  events: (width: number, chart: BoardChart) => { head: ReactNode; body: ReactNode };
}

export function BoardCard({ chart, figures, level, style, editing, editorInside, open, full, onFull, phone, resize, inlineAgent, toBook, acts, detail, events }: BoardCardProps) {
  const { t, locale } = useI18n();
  const [bodyRef, width] = useWidth();
  const [agentOpen, setAgentOpen] = useState(false);
  const card = useRef<HTMLElement | null>(null);
  const look = isLook(chart);
  const name = chart.id === 'look-list' ? t('umsatz.board.months') : nameOf(chart, locale);
  const data = figures?.data ?? null;
  const error = figures?.error ?? null;
  // Until the figures of a new shape are here the old shape stands, in the new colours and under the new name.
  const drawn: BoardChart = figures === undefined ? chart : { ...figures.chart, palette: chart.palette, lead: chart.lead, top: chart.top, w: chart.w, h: chart.h };
  const tall = hasHeight(chart);

  // ---- the corner: named widths, and three heights where a height says something
  const { pulled, onPull, onStep } = useCornerPull({
    box: card,
    size: { w: chart.w, h: chart.h },
    row: () => STEP,
    tall,
    words: ({ w, h }) => [t(`umsatz.board.width.${widthName(w)}`), ...(tall ? [t(`umsatz.board.height.${h}`).toLocaleLowerCase('de-CH')] : [])].join(', '),
    onSize: ({ w, h }) => acts.onSize(chart, w ?? chart.w, h),
  });

  // ---- what stands under the title's end
  const only = drawn.only ?? {};
  const filtered = DIMENSIONS.flatMap((d) => (only[d] === undefined && data?.filters?.[d] === undefined ? [] : [(data?.filters?.[d] ?? []).map((k) => (d === 'account' ? k.key : k.label[locale])).join(', ')])).filter((x) => x !== '');
  const sub = [chart.period !== 'page' && !isFixed(chart) && data !== null ? windowWords(data.period, locale) : '', chart.lead && chart.measure === 'turnover' && (chart.also ?? []).length === 0 ? t('umsatz.board.exclVat') : '', ...filtered].filter((x) => x !== '');

  const total: OpenValue = { chartId: chart.id };
  const before: OpenValue = { chartId: chart.id, series: 'previous' };
  const isOpen = (v: OpenValue) => sameValue(open, v);
  const toggle = (v: OpenValue) => acts.onOpen(isOpen(v) ? null : v);

  const cutWords = (date: string | null) => (date === null ? t('umsatz.board.running') : t('umsatz.board.until', { date: axisLabel(date, date, locale) }));
  const chosen = open !== null && open.chartId === chart.id && open.key !== undefined && open.series !== undefined ? { series: open.series, key: open.key } : null;
  const onValue = (ref: { series: string; key: string }) => toggle({ chartId: chart.id, key: ref.key, series: ref.series });

  const events_ = isEvents(chart) ? events(width, chart) : null;
  const figure = isFigure(chart);
  const value = chart.measure === 'to_book' ? toBook : (data?.total ?? null);
  const unit = chart.measure === 'to_book' ? 'count' : (data?.unit ?? 'money');
  const empty = data !== null && !figure && data.categories.every((_, i) => data.series.every((s) => s.values[i] === null || s.values[i] === 0)) && (data.total ?? 0) === 0;

  const big = (size: string) => (
    <div className="umsatz-big">
      <button type="button" className={`umsatz-big__value num ${size}${isOpen(total) ? ' is-open' : ''}`} aria-expanded={isOpen(total)} aria-disabled={value === null || value === 0 || undefined} onClick={() => (value === null || value === 0 ? undefined : toggle(total))}>
        {valueWords(value, unit, data?.currency)}
      </button>
      {data !== null && data.previousTotal !== null && data.previousTotal !== undefined && chart.compare !== 'none' ? (
        <button type="button" className={`umsatz-big__before num${isOpen(before) ? ' is-open' : ''}`} aria-expanded={isOpen(before)} aria-disabled={data.previousTotal === 0 || undefined} onClick={() => (data.previousTotal === 0 ? undefined : toggle(before))}>
          {deltaWords(t, data)}
        </button>
      ) : null}
    </div>
  );

  const rowsProps = { chart: drawn, width, open, onOpen: acts.onOpen, detail, full, onFull };
  const plotted = (d: ChartData, height: number, legend: 'above' | 'below') => (
    <InsightChart
      data={{ unit: d.unit, categories: d.categories, series: d.series.map((s) => (s.role === 'in' && d.series.some((x) => x.role === 'previous') ? { ...s, label: { en: 'This period', 'de-CH': 'Diese Periode' } } : s)) }}
      type={drawn.type === 'number' || drawn.type === 'table' ? 'line' : drawn.type}
      palette={chart.palette}
      h={level}
      locale={locale}
      format={(v) => valueWords(v, d.unit, d.currency)}
      summary={t('umsatz.board.summary', { name })}
      until={cutWords}
      previousLabel={t('umsatz.figures.compareWord.previous_period')}
      selected={chosen}
      onValue={onValue}
      plot={{ previous: 'bars', amounts: true, height, legend, partAmounts: true, noTable: true, opensBelow: true }}
    />
  );

  const body = (): ReactNode => {
    if (events_ !== null) return events_.body;
    if (error !== null) return <ErrorBanner error={error} context="read" />;
    if (chart.measure === 'to_book') return big('umsatz-big__value--small');
    if (data === null) return <Skeleton rows={Math.max(1, level * 2)} />;
    if (figure || drawn.type === 'number') {
      const trend = data.trend;
      if (trend === undefined || level < 2) return big('umsatz-big__value--small');
      const months: InsightCategory[] = trend.map((m) => ({ key: m.key, label: m.label, from: m.from, to: m.to }));
      return (
        <>
          {big('umsatz-big__value--small')}
          {plotted({ ...data, categories: months, series: [{ key: TREND_SERIES, label: { en: name, 'de-CH': name }, measure: chart.measure, role: 'in', values: trend.map((m) => m.value), total: null }] }, level >= 3 ? 150 : 110, 'below')}
          {level >= 3 ? (
            <ul className="umsatz-last">
              {trend
                .slice(-3)
                .reverse()
                .map((m) => {
                  const v: OpenValue = { chartId: chart.id, key: m.key, series: TREND_SERIES };
                  return (
                    <li key={m.key}>
                      <button type="button" className={isOpen(v) ? 'is-open' : ''} aria-expanded={isOpen(v)} onClick={() => toggle(v)}>
                        <span>{m.label[locale]}</span>
                        <span className="num">{valueWords(m.value, data.unit, data.currency)}</span>
                      </button>
                    </li>
                  );
                })}
            </ul>
          ) : null}
        </>
      );
    }
    if (empty) return <p className="umsatz-none">{t('umsatz.board.noBookings')}</p>;
    const time = isTime(drawn.groupBy);
    const height = PLOT[Math.max(1, Math.min(3, level)) as 1 | 2 | 3];
    const main =
      drawn.type === 'table' ? (
        <ListTable data={data} caption={name} {...rowsProps} />
      ) : drawn.type === 'donut' ? (
        <div className={`umsatz-ring${width < 520 ? ' umsatz-ring--below' : ''}`}>{plotted(data, 188, 'below')}</div>
      ) : time ? (
        plotted(data, height, chart.lead ? 'above' : 'below')
      ) : (
        <BarRows data={data} {...rowsProps} />
      );
    const list = level >= 3 && time && drawn.type !== 'table' ? <ListTable data={data} caption={name} {...rowsProps} /> : null;
    if (!chart.lead) return <>{main}{list}</>;
    const beside = time && drawn.type !== 'table' && width >= (editorInside ? 700 : 820);
    return (
      <>
        <div className={`umsatz-lead${beside ? ' umsatz-lead--beside' : ''}`}>
          {big(beside ? '' : 'umsatz-big__value--small')}
          <div className="umsatz-lead__chart">{main}</div>
        </div>
        {list}
      </>
    );
  };

  const markWord = chart.mark === undefined ? null : t(`umsatz.board.mark.${chart.mark}`);
  const corner = resize && !look && !phone && !editing && !isEvents(chart);
  return (
    <article
      ref={card}
      className={`umsatz-tile${editing ? ' is-editing' : ''}${agentOpen ? ' is-busy' : ''}${editorInside ? ' has-editor' : ''}${pulled === null ? '' : ' is-pulled'}`}
      style={style}
      aria-label={name}
      data-card={look ? undefined : chart.id}
      data-chart={chart.id}
    >
      <header className="umsatz-tile__head">
        <h2 className="umsatz-tile__title" aria-label={name}>
          {isEvents(chart) ? (
            name
          ) : (
            <Hint text={hintOf(t, chart, data)}>
              <button type="button" className="umsatz-tile__open umsatz-cut" aria-expanded={isOpen(total)} onClick={() => toggle(total)}>
                {name}
              </button>
            </Hint>
          )}
        </h2>
        {sub.length === 0 ? null : <span className="umsatz-tile__sub umsatz-cut">{sub.join(' · ')}</span>}
        {events_?.head}
        {markWord === null ? null : (
          <IconButton icon="agent" small className="umsatz-tile__mark" name={markWord} context="" onClick={acts.onSeen} />
        )}
        <span className="umsatz-spacer" />
        {look ? (
          chart.id === 'look-list' || isEvents(chart) ? null : <IconButton icon="add" small name={t('umsatz.board.keep')} context={name} onClick={acts.onKeep} />
        ) : (
          <CardTools chart={chart} name={name} editing={editing} phone={phone} inlineAgent={inlineAgent} agentOpen={agentOpen} onAgentOpen={setAgentOpen} acts={acts} />
        )}
      </header>
      {inlineAgent && agentOpen ? <AgentField chart={chart} name={name} onAgent={acts.onAgent} onClose={() => setAgentOpen(false)} /> : null}
      <div className="umsatz-tile__body" ref={bodyRef}>
        {body()}
        {notesIn(t, locale, data, empty).map((words) => (
          <p key={words} className="umsatz-none">{words}</p>
        ))}
      </div>
      {corner ? (
        <CornerGrip className="umsatz-corner" name={t('umsatz.board.size', { name })} context={t('umsatz.board.moveHint')} onPull={onPull} onStep={onStep} />
      ) : null}
      {pulled === null ? null : <PullOutline {...pulled} />}
    </article>
  );
}
