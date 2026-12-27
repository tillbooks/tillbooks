/**
 * D303, ONE CHART CARD on the Insights board («C, korrigiert», owner 20.12.2026).
 *
 *  - The title, and the whole card with it, opens the figures behind it; a value opens the bookings behind that value
 *    (R3.5, R3.6). Under the title stands the time the figures are for.
 *  - The agent button takes a sentence about THIS chart and redraws it (R3.3). Where its field opens is the person's
 *    `insights.agent_edit`: below the button (`popover`, the pick), inside the card (`inline`), or in the ask field
 *    with the chart as its topic (`ask_field`, the page handles that one).
 *  - X takes the chart off the board; the page offers Rückgängig (R3.2).
 *  - The corner resizes on the 12-column grid, S, M, L, Voll by 1 to 3 rows (R3.7), by dragging (`insights.resize`
 *    `drag`, the pick) or from a menu (`menu`), or both. The arrow keys on the corner do the same. While it is dragged
 *    only an outline of the new size moves; the board takes it when the corner is let go.
 *  - A card at rest shows its chart and nothing else: the agent button, X and the corner come when it is pointed at or
 *    focused, and stand there on a touch screen. The height follows the content; `room` says how much the board has.
 *  - A chart the agent added or changed carries its mark until the person has seen it.
 */
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';

import { useI18n } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { IconButton } from '../../components/IconButton';
import { FloatingCard } from '../../components/FloatingCard';
import { Segmented } from '../../components/Segmented';
import { Tooltip } from '../../components/Tooltip';
import { PullOutline } from '../../components/workspace/Board';
import { CornerGrip } from '../../components/workspace/CornerGrip';
import { useCornerPull } from '../../components/workspace/useCornerPull';
import { AgentMarkGlyph } from '../../components/icons';
import { ErrorBanner } from '../../components/states/ErrorBanner';
import { Skeleton } from '../../components/states/Skeleton';
import { InsightChart, PREVIOUS_SERIES, TREND_SERIES } from '../../components/charts/InsightChart';
import { axisLabel, fullLabel, monthName } from '../../components/charts/insightScale';
import type { Placed } from '../../components/workspace/closeUp';
import { draftedTitle, formatValue, periodText, ROWS, sizeName, snapWidth, WIDTHS, type ChartData, type ChartSpec, type InsightValueRef } from './model';

export interface InsightCardProps {
  chart: ChartSpec;
  /** Where the board put the card. */
  place: Placed;
  /** The value the data panel shows, when it is this chart's. */
  selected: InsightValueRef | null;
  /** This card's data is open (the whole card, or one of its values). */
  open: boolean;
  agentEdit: string;
  resize: string;
  /** Bumped by the page after a write, so the card reads its figures again. */
  version: number;
  onOpen: (value: InsightValueRef | null, valueLabel?: string) => void;
  /** The name of the value that stands open, said once the card has read it (a page come back to). */
  onNamed?: (valueLabel: string | undefined) => void;
  onRemove: () => void;
  /** The agent's redraw from one sentence; answers null when it took, else why not, in words. */
  onAgent: (sentence: string) => Promise<string | null>;
  /** `ask_field`: the ask field takes this chart as its topic. */
  onAgentAsk: () => void;
  onResize: (w: number, h: number) => void;
  /** Extra content under the chart (the data, when `insights.data_open` is `expand`). */
  below?: ReactNode;
  /** Its figures stand open in the band right under it: box and band are one shape. */
  banded?: boolean;
}

export function InsightCard({ chart, place, selected, open, agentEdit, resize, version, onOpen, onNamed, onRemove, onAgent, onAgentAsk, onResize, below, banded = false }: InsightCardProps) {
  const { t, locale } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [data, setData] = useState<ChartData | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [empty, setEmpty] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
  const [sentence, setSentence] = useState('');
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [sizeOpen, setSizeOpen] = useState(false);
  const agentAnchor = useRef<HTMLSpanElement | null>(null);
  const sizeAnchor = useRef<HTMLSpanElement | null>(null);
  const cardRef = useRef<HTMLElement | null>(null);
  const fieldId = useId();
  /** A month of a key figure's line is named by its month, its previous year as such. */
  const nameOf = (ref: InsightValueRef): string | undefined => {
    if (ref.series === TREND_SERIES) return monthName(ref.key, locale);
    if (ref.series === PREVIOUS_SERIES && ref.key === 'total') return t('insights.card.previous');
    const words = data?.categories.find((c) => c.key === ref.key)?.label[locale];
    return words === undefined ? undefined : fullLabel(ref.key, words);
  };
  const openName = open && selected !== null && data !== null ? nameOf(selected) : undefined;
  useEffect(() => {
    if (openName !== undefined) onNamed?.(openName);
  }, [openName, onNamed]);
  const spec = JSON.stringify({ ...chart, w: 0, h: 0, mark: undefined });

  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    setError(null);
    void client.call('insights_chart_data', { workspaceId, chartId: chart.id }).then((res) => {
      if (!live) return;
      if (isErr(res.body)) {
        // A forecast without a bank account has nothing to say yet: an empty chart, not a failure.
        setEmpty(res.body.error === 'needs_bank_account');
        setError(res.body.error === 'needs_bank_account' ? null : res.body);
        setData(null);
      } else {
        setEmpty(false);
        setData(res.body as unknown as ChartData);
      }
    });
    return () => {
      live = false;
    };
    // The figures depend on the spec, not on the size: a resize keeps the data it has.
  }, [client, workspaceId, chart.id, spec, version]);

  const title = draftedTitle(chart.title, t);
  const dragMode = resize !== 'menu';
  const menuMode = resize !== 'drag';

  const sendAgent = async (e: FormEvent) => {
    e.preventDefault();
    if (sentence.trim() === '' || busy) return;
    setBusy(true);
    const why = await onAgent(sentence.trim());
    setBusy(false);
    setRefused(why);
    if (why !== null) return;
    // Sent is done: the field closes, and the keyboard is back on the button it came from.
    setSentence('');
    setAgentOpen(false);
    agentAnchor.current?.querySelector('button')?.focus({ preventScroll: true });
  };

  const closeAgent = () => {
    setAgentOpen(false);
    setRefused(null);
  };
  const agentField = (
    <form className="insights-agent" onSubmit={(e) => void sendAgent(e)}>
      <label className="visually-hidden" htmlFor={fieldId}>
        {t('insights.agent.label', { title })}
      </label>
      <input
        id={fieldId}
        className="field insights-agent__input"
        value={sentence}
        placeholder={t('insights.agent.placeholder')}
        onChange={(e) => {
          setSentence(e.target.value);
          setRefused(null);
        }}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return;
          closeAgent();
          agentAnchor.current?.querySelector('button')?.focus({ preventScroll: true });
        }}
        autoFocus
      />
      <button type="submit" className="btn btn--primary btn--sm" disabled={busy || sentence.trim() === ''}>
        {t('insights.agent.send')}
      </button>
      {refused === null ? null : (
        <p className="insights-agent__refused" role="alert">
          {refused}
        </p>
      )}
    </form>
  );

  // The corner, shared by every box of the Studio. The figures it has stay: only the size is stored.
  const { pulled, onPull, onStep } = useCornerPull({
    box: cardRef,
    size: { w: chart.w, h: chart.h },
    row: (height) => height / Math.max(1, chart.h),
    words: ({ w, h }) => `${t(`insights.size.${sizeName(w)}`)} · ${h}`,
    onSize: ({ w, h }) => onResize(w ?? chart.w, h),
  });

  const unit = data?.unit ?? 'money';
  const currency = data?.currency ?? '';
  const count = data === null ? 0 : data.categories.length;
  const hasValues = data !== null && data.series.some((s) => s.values.some((v) => v !== null && (v !== 0 || chart.type === 'number')));
  const level = chart.type === 'number' ? Math.max(chart.h, place.room) : chart.h;
  const markWord = chart.mark === 'new' ? t('insights.mark.new') : chart.mark === 'changed' ? t('insights.mark.changed') : null;

  return (
    <article
      ref={cardRef}
      className={`insights-card${open ? ' is-open' : ''}${banded ? ' is-banded' : ''}${pulled !== null ? ' is-resizing' : ''}${agentOpen || sizeOpen ? ' is-busy' : ''}${chart.mark !== undefined ? ' is-marked' : ''}${menuMode ? ' has-size' : ''}`}
      style={{ gridColumn: `${place.col} / span ${place.span}`, gridRow: `${place.row} / span ${place.rows}` }}
      aria-label={title}
      data-chart={chart.id}
      onClick={(e) => {
        // The whole card opens its figures; a control, a value or a link inside it acts on its own.
        // What opens over the card (its size, the agent's field) and the bookings unfolded in it are not the card.
        const target = e.target as Element;
        if (cardRef.current?.contains(target) !== true || target.closest('button, a, input, form, .ic-value, .ic-table, .insights-data, details') !== null) return;
        onOpen(null);
      }}
    >
      <header className="insights-card__head">
        <h3 className="insights-card__title">
          <button type="button" className="insights-card__open" onClick={() => onOpen(null)}>
            {title}
          </button>
        </h3>
        {markWord === null ? null : (
          <Tooltip content={markWord}>
            <span className="insights-card__mark" role="img" aria-label={markWord} tabIndex={0}>
              <AgentMarkGlyph size={16} />
            </span>
          </Tooltip>
        )}
        <span className="insights-card__tools">
          <span ref={agentAnchor}>
            <IconButton
              icon="agent"
              name={t('insights.card.agent')}
              context={t('insights.card.agentContext')}
              aria-expanded={agentEdit === 'ask_field' ? undefined : agentOpen}
              onClick={() => (agentEdit === 'ask_field' ? onAgentAsk() : agentOpen ? closeAgent() : setAgentOpen(true))}
              small
            />
          </span>
          {menuMode ? (
            <span ref={sizeAnchor}>
              <IconButton icon="resize" name={t('insights.card.resize')} context={t('insights.card.resizeContext')} aria-expanded={sizeOpen} onClick={() => setSizeOpen((x) => !x)} small />
            </span>
          ) : null}
          <IconButton quiet={false} icon="close" name={t('insights.card.remove')} context={t('insights.card.removeContext', { title })} onClick={onRemove} small />
        </span>
        {empty ? null : <p className="insights-card__period">{data === null ? '\u00a0' : periodText(chart, data, locale)}</p>}
      </header>
      {agentEdit === 'inline' && agentOpen ? agentField : null}
      <FloatingCard open={agentEdit === 'popover' && agentOpen} anchorRef={agentAnchor} align="end" estimate={56} follow dialog aria-label={t('insights.agent.label', { title })} className="insights-popover" onDismiss={closeAgent}>
        {agentField}
      </FloatingCard>
      <FloatingCard open={sizeOpen} anchorRef={sizeAnchor} align="end" estimate={96} dialog aria-label={t('insights.card.size')} className="insights-popover insights-size" onDismiss={() => setSizeOpen(false)}>
        <Segmented label={t('insights.card.width')} value={String(snapWidth(chart.w))} options={WIDTHS.map((x) => ({ value: String(x), label: t(`insights.size.${sizeName(x)}`) }))} onChange={(v) => onResize(Number(v), chart.h)} />
        <Segmented label={t('insights.card.rows')} value={String(chart.h)} options={ROWS.map((x) => ({ value: String(x), label: String(x) }))} onChange={(v) => onResize(chart.w, Number(v))} />
      </FloatingCard>
      <div className="insights-card__body">
        {error !== null ? <ErrorBanner error={error} context="read" /> : null}
        {data === null && error === null && !empty ? <Skeleton rows={Math.max(2, chart.h * 2)} /> : null}
        {empty || (data !== null && !hasValues) ? <p className="insights-card__empty">{t('insights.card.noData')}</p> : null}
        {data !== null && hasValues ? (
          <InsightChart
            data={data}
            type={chart.type}
            palette={chart.palette}
            h={level}
            locale={locale}
            format={(v) => formatValue(v, unit, currency)}
            summary={chart.type === 'number' ? title : t('insights.card.summary', { title, count })}
            until={(date) => (date === null ? t('insights.card.running') : t('insights.card.until', { date: axisLabel(date, date, locale) }))}
            previousLabel={t('insights.card.previous')}
            selected={selected}
            onValue={(ref) => onOpen(ref, nameOf(ref))}
          />
        ) : null}
        {below}
      </div>
      {dragMode ? <CornerGrip className="insights-card__corner" name={t('insights.card.resize')} context={t('insights.card.resizeContext')} onPull={onPull} onStep={onStep} /> : null}
      {pulled !== null ? <PullOutline {...pulled} /> : null}
    </article>
  );
}
