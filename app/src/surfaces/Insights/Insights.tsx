/**
 * D303, THE INSIGHTS PAGE at `/insights`, built to the owner's «C, korrigiert» of 20.12.2026
 * (`docs/ux/insights-layout-frame.md`, its picks table binding; the mockup `docs/planning/artifacts/insights-layout-options.html`).
 *
 *  - The ask field comes first: a sentence becomes a chart (`insights_ask`, then `insights_chart_add`), with three
 *    questions the agent drafted from this book under it (R3.1).
 *  - The board is the person's own per book, drafted by the agent (the starter board until the first change): X is
 *    the only act on a chart, with Rückgängig (R3.2), and every chart has the agent button (R3.3).
 *  - «Neue Grafik» proposes KPIs for the person's role, Inhaber, Buchhaltung or Verkauf (R3.4).
 *  - The data opens in a band under the box (`insights.data_open`, the pick of 24.12.2026), in a panel on the right
 *    (`panel`, the pick before it), in the card (`expand`) or on the page (`journal`); a value marks itself in its chart
 *    (R3.5, R3.6).
 *  - Cards sit on the 12-column grid and resize by their corner (R3.7); every change saves at once (R3.8). The board
 *    closes up after every change and keeps its order (`layout.ts`).
 *  - The counter in the head shows the charts the agent added or changed (`insights.refresh_show`, the pick `counter`;
 *    `marks` leaves only the card marks, `toast` says it once). The cadence is the agent's: a setting and a verb it
 *    calls (`insights_refresh_status`), never a job here (R3.9).
 *  - The gear holds the Insights settings, palette included (R3.10).
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';

import { useI18n } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { usePageLocked } from '../../lib/page-access';
import { useOpenedFigure } from '../../lib/addressState';
import { usePref } from '../../lib/prefs';
import { useWorkspaceId } from '../../app/workspace';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { IconButton } from '../../components/IconButton';
import { PageViewMenu } from '../../components/PageViewMenu';
import { FloatingCard } from '../../components/FloatingCard';
import { Segmented } from '../../components/Segmented';
import { Tooltip } from '../../components/Tooltip';
import { ActionFeedback } from '../../components/ActionFeedback';
import { AgentMarkGlyph, UndoGlyph } from '../../components/icons';
import { ErrorBanner } from '../../components/states/ErrorBanner';
import { PermissionDenied } from '../../components/states/PermissionDenied';
import { Skeleton } from '../../components/states/Skeleton';
import { refusalText } from '../../components/states/refusalText';
import { InsightCard } from './InsightCard';
import { DataPanel } from './DataPanel';
import { DataBand } from './DataBand';
import { bandLine } from '../../components/workspace/bandLine';
import { columnsFor, layoutBoard } from '../../components/workspace/closeUp';
import { changesOf, draftedTitle, type ChartSpec, type InsightValueRef, type Marks } from './model';
import './Insights.css';

interface Board {
  charts: ChartSpec[];
  marks: Marks;
}

/** What was refused. A stored board says nothing (S23, owner 24.12.2026). */
interface Notice {
  message: string;
}

interface Opened {
  chartId: string;
  value: InsightValueRef | null;
  valueLabel?: string;
}

const ROLES = ['owner', 'accounting', 'sales'] as const;

/** The gear's choices, in the order of the frame's settings table. */
const GEAR_KEYS = ['insights.data_open', 'insights.agent_edit', 'insights.resize', 'insights.refresh_show', 'insights.refresh', 'insights.refresh_only_new', 'appearance.chart_palette'] as const;

function RefreshDays() {
  const { t } = useI18n();
  const [cadence] = usePref<string>('insights.refresh');
  const [days, setDays] = usePref<number>('insights.refresh_days');
  const id = useId();
  if (cadence !== 'custom') return null;
  return (
    <div className="page-view__choice insights-days">
      <label className="page-view__label" htmlFor={id}>
        {t('insights.gear.days')}
      </label>
      <input id={id} className="field insights-days__input" type="number" min={1} max={365} value={days} onChange={(e) => void setDays(Math.max(1, Math.min(365, Number(e.target.value) || 1)))} />
    </div>
  );
}

/** One board per book: a switch of the book starts a new page, so no figure of the old one stays up. */
export function Insights() {
  const workspaceId = useWorkspaceId();
  return <InsightsBoard key={workspaceId ?? ''} />;
}

/** The two answers a full or a last board gives, in its own words. */
const REFUSALS = { board_full: 'insights.refused.boardFull', board_would_be_empty: 'insights.refused.lastChart' } as const;

function InsightsBoard() {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const locked = usePageLocked('insights');
  const [dataOpen] = usePref<string>('insights.data_open');
  const [agentEdit] = usePref<string>('insights.agent_edit');
  const [resize] = usePref<string>('insights.resize');
  const [refreshShow] = usePref<string>('insights.refresh_show');
  const [role, setRole] = usePref<string>('insights.role');

  const [board, setBoard] = useState<Board | null>(null);
  const [loadError, setLoadError] = useState<Err | null>(null);
  const [version, setVersion] = useState(0);
  const [questions, setQuestions] = useState<{ question: string; chart: ChartSpec }[]>([]);
  const [proposals, setProposals] = useState<ChartSpec[]>([]);
  const [question, setQuestion] = useState('');
  const [topic, setTopic] = useState<string | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  /** Takes the last change of the board back: in the menu of the gear, never announced (S23, S24). */
  const [back, setBack] = useState<(() => Promise<void>) | null>(null);
  // The opened figure stands in the address, so «Zurück» from a booking finds its data open; its name comes from the card.
  const [figure, setFigure] = useOpenedFigure();
  const [valueLabel, setValueLabel] = useState<string | undefined>(undefined);
  const opened = useMemo<Opened | null>(
    () => (figure === null ? null : { chartId: figure.chartId, value: figure.key === undefined || figure.series === undefined ? null : { series: figure.series, key: figure.key }, ...(valueLabel !== undefined ? { valueLabel } : {}) }),
    [figure, valueLabel],
  );
  const setOpened = (next: Opened | null): void => {
    setValueLabel(next?.valueLabel);
    setFigure(next === null ? null : { chartId: next.chartId, ...(next.value ?? {}) });
  };
  const [newOpen, setNewOpen] = useState(false);
  const [marksToastSeen, setMarksToastSeen] = useState(false);
  const newAnchor = useRef<HTMLSpanElement | null>(null);
  const askRef = useRef<HTMLInputElement | null>(null);
  const [boardEl, setBoardEl] = useState<HTMLDivElement | null>(null);
  const [columns, setColumns] = useState<number>(12);
  const askId = useId();
  const asking = useRef(new Set<string>());
  const adding = useRef(new Set<string>());

  const call = useCallback(
    async <T,>(verb: string, input: Record<string, unknown> = {}): Promise<T | Err> => {
      const res = await client.call(verb, { workspaceId, ...input });
      return (isErr(res.body) ? res.body : (res.body as unknown as T)) as T | Err;
    },
    [client, workspaceId],
  );

  const load = useCallback(async () => {
    if (workspaceId === null) return;
    const r = await call<Board>('insights_board_get');
    if (isErr(r as Err)) setLoadError(r as Err);
    else {
      setLoadError(null);
      setBoard({ charts: (r as Board).charts, marks: (r as Board).marks });
    }
  }, [call, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    void call<{ questions: { question: string; chart: ChartSpec }[]; charts: ChartSpec[] }>('insights_suggestions', { role }).then((r) => {
      if (!live || isErr(r as Err)) return;
      const ok = r as { questions: { question: string; chart: ChartSpec }[]; charts: ChartSpec[] };
      setQuestions(ok.questions);
      setProposals(ok.charts);
    });
    return () => {
      live = false;
    };
  }, [call, workspaceId, role]);

  /** A write, then the board read again; a refusal lands on the notice line in the engine's words. */
  const write = async <T,>(verb: string, input: Record<string, unknown>): Promise<T | null> => {
    const r = await call<T>(verb, input);
    if (isErr(r as Err)) {
      setNotice({ message: refusalText(t, r as Err, { keys: REFUSALS }) });
      return null;
    }
    setNotice(null);
    await load();
    setVersion((v) => v + 1);
    return r as T;
  };

  const addChart = async (chart: ChartSpec, position = 0): Promise<boolean> => {
    // A double click adds once: the second answer would say «already there» and take Rückgängig away. Another chart goes its way.
    if (adding.current.has(chart.id)) return false;
    adding.current.add(chart.id);
    const r = await write<{ chart: ChartSpec; added: boolean }>('insights_chart_add', { chart, position }).finally(() => {
      adding.current.delete(chart.id);
    });
    if (r === null) return false;
    const saved = r.chart;
    // Already on the board: nothing changed, so the way back of the change before it stays.
    if (r.added) setBack(() => async () => void (await write('insights_chart_remove', { chartId: saved.id })));
    return true;
  };

  const removeChart = async (chart: ChartSpec) => {
    const r = await write<{ removed: boolean; chart: ChartSpec | null; position: number | null }>('insights_chart_remove', { chartId: chart.id });
    if (r === null || !r.removed || r.chart === null) return;
    if (opened?.chartId === chart.id) setOpened(null);
    const gone = r.chart;
    const at = r.position ?? 0;
    setBack(() => async () => void (await write('insights_chart_add', { chart: gone, position: at })));
  };

  /** The agent button: TILL reads the sentence as a change of this chart, then saves it; Rückgängig sends `previous` back. */
  const agentRedraw = async (chart: ChartSpec, sentence: string): Promise<string | null> => {
    const asked = await call<{ chart: ChartSpec; previous?: ChartSpec }>('insights_ask', { question: sentence, chartId: chart.id });
    if (isErr(asked as Err)) {
      const e = asked as Err & { examples?: string[] };
      return refusalText(t, e, { keys: { not_understood: 'insights.ask.notUnderstood' }, params: { examples: (e.examples ?? []).join(' · ') } });
    }
    const next = (asked as { chart: ChartSpec }).chart;
    const answer = await call<{ chart: ChartSpec; previous: ChartSpec }>('insights_chart_update', { chartId: chart.id, changes: changesOf(next) });
    if (isErr(answer as Err)) return refusalText(t, answer as Err);
    await load();
    setVersion((v) => v + 1);
    const r = answer as { chart: ChartSpec; previous: ChartSpec };
    const previous = r.previous;
    setBack(() => async () => void (await write('insights_chart_update', { chartId: chart.id, changes: changesOf(previous) })));
    return null;
  };

  const resizeChart = async (chart: ChartSpec, w: number, h: number) => {
    setNotice(null);
    // Optimistic: the card takes its size at once, the save follows.
    setBoard((b) => (b === null ? b : { ...b, charts: b.charts.map((c) => (c.id === chart.id ? { ...c, w, h } : c)) }));
    const r = await call<unknown>('insights_board_arrange', { sizes: [{ chartId: chart.id, w, h }] });
    if (isErr(r as Err)) {
      setNotice({ message: refusalText(t, r as Err) });
      await load();
    } else setBack(() => async () => void (await write('insights_board_arrange', { sizes: [{ chartId: chart.id, w: chart.w, h: chart.h }] })));
  };

  const ask = async (e: FormEvent) => {
    e.preventDefault();
    const words = question.trim();
    // One sentence is sent once, however often Enter is pressed; the next one does not wait for it.
    if (words === '' || asking.current.has(words)) return;
    asking.current.add(words);
    try {
      await send(words);
    } finally {
      asking.current.delete(words);
    }
  };
  /** Empties the field of the sentence that was sent, never of what the person has typed since. */
  const sent = (words: string) => setQuestion((now) => (now.trim() === words ? '' : now));

  const send = async (words: string) => {
    setAskError(null);
    const target = topic === null ? undefined : board?.charts.find((c) => c.id === topic);
    if (target !== undefined) {
      // Sent is done: the field is the board's own again. A sentence TILL cannot read stays, with the reason under it.
      const why = await agentRedraw(target, words);
      setAskError(why);
      if (why === null) {
        sent(words);
        setTopic((now) => (now === target.id ? null : now));
      }
      return;
    }
    const r = await call<{ chart: ChartSpec }>('insights_ask', { question: words });
    if (isErr(r as Err)) {
      const err = r as Err & { examples?: string[] };
      setAskError(refusalText(t, err, { keys: { not_understood: 'insights.ask.notUnderstood' }, params: { examples: (err.examples ?? []).join(' · ') } }));
      return;
    }
    // A chart that did not go on the board leaves the sentence where it is.
    if (await addChart((r as { chart: ChartSpec }).chart)) sent(words);
  };

  const clearMarks = async () => {
    await write('insights_marks_clear', {});
    setMarksToastSeen(true);
  };

  const resetBoard = async () => {
    const r = await write<{ reset: boolean }>('insights_board_reset', {});
    if (r !== null) {
      setOpened(null);
      setBack(null);
    }
  };

  // The board's own width decides its columns: the page, the space beside the data, or a phone.
  useLayoutEffect(() => {
    if (boardEl === null || typeof ResizeObserver === 'undefined') return undefined;
    const read = () => {
      if (boardEl.clientWidth > 0) setColumns(columnsFor(boardEl.clientWidth));
    };
    read();
    const seen = new ResizeObserver(read);
    seen.observe(boardEl);
    return () => seen.disconnect();
  }, [boardEl]);

  const wide = dataOpen === 'expand' ? opened?.chartId : undefined;
  const laid = useMemo(() => layoutBoard((board?.charts ?? []).map((c) => (c.id === wide ? { ...c, w: 12 } : c)), columns), [board, columns, wide]);
  // `band`: the line under the opened box is the band's, and what stood below moves down by it.
  const band = useMemo(() => (dataOpen === 'band' && opened !== null ? bandLine(laid, opened.chartId, columns) : null), [dataOpen, opened, laid, columns]);
  const places = band?.places ?? laid;

  // Beside the data the board has fewer columns: the card that was opened stays in view while its neighbours move.
  useEffect(() => {
    if (opened === null || boardEl === null) return;
    const card = [...boardEl.children].find((el) => el.getAttribute('data-chart') === opened.chartId);
    // The band first, then its box: where both do not fit, the box and the top of the band are what is seen.
    boardEl.querySelector('[data-band]')?.scrollIntoView?.({ block: 'nearest' });
    card?.scrollIntoView?.({ block: 'nearest' });
  }, [opened?.chartId, boardEl, columns]);

  const marked = board === null ? 0 : board.marks.new + board.marks.changed;
  const topicChart = topic === null ? undefined : board?.charts.find((c) => c.id === topic);
  const openChart = opened === null ? undefined : board?.charts.find((c) => c.id === opened.chartId);
  const onBoard = new Set((board?.charts ?? []).map((c) => c.id));
  const fresh = proposals.filter((p) => !onBoard.has(p.id));

  const counter =
    refreshShow === 'counter' && marked > 0 ? (
      <Tooltip content={t('insights.counter.context', { count: marked })}>
        <button type="button" className="btn btn--secondary btn--sm insights-counter" aria-label={`${t('insights.counter.name')}: ${marked}`} onClick={() => void clearMarks()}>
          <AgentMarkGlyph size={16} />
          <span className="num">{marked}</span>
        </button>
      </Tooltip>
    ) : null;

  const actions = (
    <>
      {counter}
      <span ref={newAnchor}>
        <button type="button" className="btn btn--secondary btn--sm" aria-expanded={newOpen} onClick={() => setNewOpen((x) => !x)}>
          {t('insights.new.open')}
        </button>
      </span>
      <PageViewMenu
        keys={GEAR_KEYS}
        allHref="/my-settings"
        lead={<RefreshDays />}
        extra={(close) => (
          <>
            {back !== null && (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => {
                  close();
                  setBack(null);
                  void back();
                }}
              >
                <UndoGlyph size={16} />
                {t('insights.toast.undo')}
              </button>
            )}
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => {
                close();
                void resetBoard();
              }}
            >
              {t('insights.gear.resetBoard')}
            </button>
          </>
        )}
      />
    </>
  );

  const dataPanel = (chart: ChartSpec, closeName?: string) =>
    opened === null ? null : (
      <DataPanel
        chart={chart}
        value={opened.value}
        {...(opened.valueLabel !== undefined ? { valueLabel: opened.valueLabel } : {})}
        {...(closeName !== undefined ? { closeName } : {})}
        onClose={() => setOpened(null)}
      />
    );

  const header = <SurfaceHeader title={t('insights.title')} help={<SurfaceHelp surface="Insights" />} actions={actions} />;

  // Her board answers her, and every figure on it would be refused: the padlock, never an empty board.
  if (locked) {
    return (
      <section className="insights">
        <SurfaceHeader title={t('insights.title')} help={<SurfaceHelp surface="Insights" />} />
        <PermissionDenied />
      </section>
    );
  }

  // `journal`: the data has the page, the board waits behind «Zurück zum Board».
  if (dataOpen === 'journal' && openChart !== undefined) {
    return (
      <section className="insights">
        {header}
        {dataPanel(openChart, t('insights.data.back'))}
      </section>
    );
  }

  const showPanel = dataOpen === 'panel' && openChart !== undefined;

  return (
    <section className="insights">
      {header}
      <FloatingCard open={newOpen} anchorRef={newAnchor} align="end" estimate={280} dialog aria-label={t('insights.new.title')} className="insights-popover insights-new" onDismiss={() => setNewOpen(false)}>
        <p className="insights-new__title">{t('insights.new.title')}</p>
        <Segmented label={t('insights.new.role')} value={role} options={ROLES.map((r) => ({ value: r, label: t(`insights.role.${r}`) }))} onChange={(v) => void setRole(v)} />
        {fresh.length === 0 ? (
          <p className="insights-new__empty">{t('insights.new.empty')}</p>
        ) : (
          <ul className="insights-new__list">
            {fresh.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm insights-new__item"
                  onClick={() => {
                    setNewOpen(false);
                    void addChart(p);
                  }}
                >
                  {draftedTitle(p.title, t)}
                </button>
              </li>
            ))}
          </ul>
        )}
      </FloatingCard>

      <form className="insights-ask" onSubmit={(e) => void ask(e)}>
        <div className="insights-ask__bar">
          <AgentMarkGlyph size={20} />
          {topicChart === undefined ? null : (
            <span className="insights-ask__topic">
              {draftedTitle(topicChart.title, t)}
              <IconButton quiet={false} icon="close" name={t('insights.ask.clearChart')} context={draftedTitle(topicChart.title, t)} onClick={() => setTopic(null)} small />
            </span>
          )}
          <label className="visually-hidden" htmlFor={askId}>
            {t('insights.ask.label')}
          </label>
          <input
            ref={askRef}
            id={askId}
            className="input insights-ask__input"
            value={question}
            placeholder={topicChart === undefined ? t('insights.ask.placeholder') : t('insights.ask.placeholderChart', { title: draftedTitle(topicChart.title, t) })}
            onChange={(e) => {
              setQuestion(e.target.value);
              setAskError(null);
            }}
          />
          <IconButton icon="add" type="submit" name={t('insights.ask.build')} context={t('insights.ask.buildContext')} disabled={question.trim() === ''} small />
        </div>
        {topicChart === undefined && questions.length > 0 ? (
          <div className="insights-ask__suggestions" role="group" aria-label={t('insights.ask.suggestions')}>
            {questions.map((q) => (
              <Tooltip key={q.question} content={t('insights.ask.suggestionContext')}>
                <button type="button" className="btn btn--ghost btn--sm insights-ask__suggestion" onClick={() => void addChart(q.chart)}>
                  <AgentMarkGlyph size={16} />
                  {draftedTitle(q.question, t)}
                </button>
              </Tooltip>
            ))}
          </div>
        ) : null}
        {askError === null ? null : <ActionFeedback tone="error" message={askError} />}
      </form>

      {notice === null ? null : (
        <ActionFeedback tone="info" message={notice.message} onDismiss={() => setNotice(null)} dismissLabel={t('insights.marksSeen')} />
      )}
      {refreshShow === 'toast' && marked > 0 && !marksToastSeen ? (
        <ActionFeedback tone="info" message={t('insights.marksToast', { count: marked })} onDismiss={() => void clearMarks()} dismissLabel={t('insights.marksSeen')} />
      ) : null}

      {loadError !== null ? <ErrorBanner error={loadError} context="read" onRetry={() => void load()} /> : null}
      {board === null && loadError === null ? <Skeleton rows={6} /> : null}
      {board !== null ? (
        <div className={`insights-main${showPanel ? ' has-panel' : ''}`}>
          <div ref={setBoardEl} className="insights-board" role="group" aria-label={t('insights.title')} style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
            {board.charts.flatMap((chart) => {
              const isOpen = opened?.chartId === chart.id;
              const expand = dataOpen === 'expand' && isOpen;
              const place = places.get(chart.id);
              if (place === undefined) return [];
              const card = (
                <InsightCard
                  key={chart.id}
                  {...(band !== null && isOpen && band.joined !== 'none' ? { banded: true } : {})}
                  chart={chart}
                  place={place}
                  selected={isOpen ? (opened?.value ?? null) : null}
                  open={isOpen}
                  onNamed={setValueLabel}
                  agentEdit={agentEdit}
                  resize={resize}
                  version={version}
                  onOpen={(value, valueLabel) =>
                    // In a band the box is the band's handle: a second click on it closes its figures.
                    setOpened(dataOpen === 'band' && isOpen && value === null && opened?.value === null ? null : { chartId: chart.id, value, ...(valueLabel !== undefined ? { valueLabel } : {}) })
                  }
                  onRemove={() => void removeChart(chart)}
                  onAgent={(sentence) => agentRedraw(chart, sentence)}
                  onAgentAsk={() => {
                    setTopic(chart.id);
                    askRef.current?.focus();
                  }}
                  onResize={(w, h) => void resizeChart(chart, w, h)}
                  below={expand ? dataPanel(chart) : undefined}
                />
              );
              if (band === null || band.after !== chart.id || openChart === undefined || opened === null) return [card];
              return [
                card,
                <DataBand
                  key="band"
                  source={{ chartId: openChart.id }}
                  name={draftedTitle(openChart.title, t)}
                  value={opened.value}
                  onValue={(value, label) => setOpened({ chartId: openChart.id, value, ...(label !== undefined ? { valueLabel: label } : {}) })}
                  onClose={() => setOpened(null)}
                  backName={t('insights.title')}
                  joined={band.joined}
                  row={band.row}
                />,
              ];
            })}
          </div>
          {showPanel && openChart !== undefined ? <aside className="insights-panel">{dataPanel(openChart)}</aside> : null}
        </div>
      ) : null}
    </section>
  );
}

export default Insights;
