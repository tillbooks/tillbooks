/**
 * turnover-2, THE BOARD of the Umsatz page: «Meine Ansicht» as the person arranged it, or one of the views along a
 * month, a source, an account or a customer. The cards close up by Insights' own rules (`closeUp.ts`); a value
 * opens its bookings under the line its card stands in, or inside its own list. One value is open at a time.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';

import { useI18n } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useOpenedFigure } from '../../lib/addressState';
import { usePref } from '../../lib/prefs';
import { ErrorBanner } from '../../components/states/ErrorBanner';
import { Skeleton } from '../../components/states/Skeleton';
import { TREND_SERIES } from '../../components/charts/InsightChart';
import { Board, useBoardHost, useCarry } from '../../components/workspace/Board';
import { columnsFor, layoutBoard } from '../../components/workspace/closeUp';
import { BoardCard, FigureStrip, type CardActs, type Figures } from './BoardCard';
import { BoardEditor } from './BoardEditor';
import { Bookings } from './Bookings';
import { complete, figuresKey, isEvents, isFigure, isFixed, isTime, itemsOf, keptLook, looksOf, nameOf, refOf, sameValue, type BoardChart, type ChartData, type Item, type View, type Window } from './boardModel';
import type { Board as BoardState } from './useBoard';
import type { ToBook } from './figureWords';

export interface BoardProps {
  workspaceId: string;
  board: BoardState;
  view: View;
  window: Window;
  tick: number;
  phone: boolean;
  toBook: ToBook | null;
  /** The rows waiting to be booked, for the figure that counts them. */
  toBookPanel: (width: number, onClose: () => void) => ReactNode;
  events: (width: number, chart: BoardChart) => { head: ReactNode; body: ReactNode };
  /** A loaded file is reviewed: its events stand first, whatever the board shows. */
  eventsFirst: boolean;
  /** False for a person who may not book: «Zu buchen» comes from the review, which they cannot run. */
  canPost: boolean;
  editing: string | null;
  onEditing: (chartId: string | null) => void;
  /** A chart to bring into view (one just added). */
  reveal: string | null;
  onKept: (id: string, name: string) => void;
  say: (text: string, undo?: boolean) => void;
}

/** The figures of every chart on the screen, read once per question and kept while the answer is the same. */
function useFigures({ workspaceId, charts, window: page, tick, settled }: { workspaceId: string; charts: readonly BoardChart[]; window: Window; tick: number; settled: () => Promise<unknown> }): Map<string, Figures> {
  const client = useClient();
  const cache = useRef(new Map<string, Figures | 'asked'>());
  const last = useRef(new Map<string, Figures>());
  const [, redraw] = useState(0);
  const scope = `${workspaceId}|${page.from}|${page.to}|${tick}`;
  const scopeNow = useRef(scope);
  if (scopeNow.current !== scope) {
    if (scopeNow.current.split('|')[0] !== workspaceId) last.current = new Map();
    scopeNow.current = scope;
    cache.current = new Map();
  }
  const asked = charts.filter((c) => c.measure !== 'to_book' && !isEvents(c)).map((c) => ({ chart: c, key: `${c.id.startsWith('look-') || (c.hidden ?? []).length > 0 ? c.id : ''}${figuresKey(c)}` }));
  const keys = asked.map((a) => `${a.chart.id}=${a.key}`).join('\n');
  useEffect(() => {
    for (const { chart, key } of asked) {
      if (cache.current.has(key)) continue;
      cache.current.set(key, 'asked');
      void (async () => {
        const ref = refOf(chart);
        if ('chartId' in ref) await settled();
        const { body } = await client.call('turnover_chart_data', { workspaceId, ...ref, from: page.from, to: page.to });
        if (scopeNow.current !== scope) return;
        cache.current.set(key, isErr(body) ? { chart, data: null, error: body } : { chart, data: body as unknown as ChartData, error: null });
        redraw((n) => n + 1);
      })();
    }
    // `asked` is `keys` in full.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, scope, keys]);
  const out = new Map<string, Figures>();
  for (const { chart, key } of asked) {
    const f = cache.current.get(key);
    if (f !== undefined && f !== 'asked') last.current.set(chart.id, f);
    const shown = last.current.get(chart.id);
    if (shown !== undefined) out.set(chart.id, shown);
  }
  return out;
}

export function UmsatzBoard({ workspaceId, board, view, window: page, tick, phone, toBook, toBookPanel, events, eventsFirst, canPost, editing, onEditing, reveal, onKept, say }: BoardProps) {
  const { t, locale } = useI18n();
  const client = useClient();
  const [agentEdit] = usePref<string>('insights.agent_edit');
  const host = useBoardHost();
  const { width } = host;
  // In the address, so «Zurück» from a booking finds the same list open.
  const [open, setOpen] = useOpenedFigure();
  const [full, setFull] = useState<ReadonlySet<string>>(new Set());
  const [inside, setInside] = useState(false);

  const scope = `${workspaceId}|${view}|${page.from}|${page.to}`;
  const scopeWas = useRef(scope);
  useEffect(() => {
    if (scopeWas.current === scope) return;
    scopeWas.current = scope;
    setOpen(null);
    setFull(new Set());
  }, [scope, setOpen]);

  const charts = useMemo<BoardChart[]>(() => {
    const mine = view === 'mine' ? (board.charts ?? []) : looksOf(view, board.palette);
    if (!eventsFirst) return mine;
    const own = mine.find(isEvents);
    return [own ?? complete({ id: 'look-events', measure: 'settlements' }, board.palette), ...mine.filter((c) => c !== own)];
  }, [view, board.charts, board.palette, eventsFirst]);

  const read = charts.map((c) => (full.has(c.id) && !isTime(c.groupBy) && c.type === 'bar' ? { ...c, top: 0 } : c));
  const figures = useFigures({ workspaceId, charts: read, window: page, tick, settled: board.settled });

  // A figure that is zero stands, unless the person hides those; the turnover itself always stands, and so does a zero
  // that is without something (`notes`): only what is truly nothing is hidden.
  const visible = charts.filter((c) => {
    if (c.measure === 'to_book' && !canPost) return false;
    if (board.empty !== 'hide' || !isFigure(c) || c.measure === 'turnover' || editing === c.id) return true;
    if ((figures.get(c.id)?.data?.notes ?? []).some((n) => n.code !== 'nothing_booked' && n.code !== 'nothing_together')) return true;
    const value = c.measure === 'to_book' ? toBook?.count : figures.get(c.id)?.data?.total;
    return value === undefined ? c.measure !== 'to_book' : value !== 0 && value !== null;
  });
  const items = itemsOf(visible, phone ? 2 : 3);
  const columns = columnsFor(width);
  const places = layoutBoard(items, columns);
  const has = (item: Item, id: string): boolean => ('strip' in item ? item.strip.some((c) => c.id === id) : item.id === id);

  // ---- the open value: inside its own list, or under the line of its card
  const openChart = open === null ? undefined : read.find((c) => c.id === open.chartId);
  const openData = openChart === undefined ? undefined : figures.get(openChart.id)?.data;
  const inline = open !== null && open.key !== undefined && openChart !== undefined && ((openChart.type === 'table' && (openData?.series.length ?? 1) === 1) || (openChart.type === 'bar' && !isTime(openChart.groupBy)));
  const opened = open === null || inline ? undefined : items.find((i) => has(i, open.chartId));
  const hostAt = opened === undefined ? undefined : places.get(opened.id);
  // The last row of the line the card stands in: every card that shares a row with it, and what those share.
  let lineEnd = hostAt === undefined ? null : hostAt.row + hostAt.rows - 1;
  if (lineEnd !== null) for (const p of places.values()) if (p.row <= lineEnd && p.row + p.rows - 1 > lineEnd) lineEnd = p.row + p.rows - 1;
  const lastInLine = lineEnd === null ? null : (items.filter((i) => places.get(i.id)!.row + places.get(i.id)!.rows - 1 <= lineEnd!).at(-1)?.id ?? null);

  const openName = (): string => {
    if (open === null || openChart === undefined) return '';
    const name = nameOf(openChart, locale);
    const previous = open.series === 'previous';
    const word = openData?.compare ? t(`umsatz.figures.compareWord.${openData.compare.mode}`) : '';
    if (open.key === undefined) return previous ? `${name}, ${word}` : name;
    if (open.series === TREND_SERIES) return openData?.trend?.find((m) => m.key === open.key)?.label[locale] ?? name;
    const c = openData?.categories.find((x) => x.key === open.key);
    if (c === undefined) return name;
    if (previous) return c.previous?.label[locale] ?? `${c.label[locale]}, ${word}`;
    const series = (openData?.series ?? []).filter((s) => s.role !== 'previous');
    const own = series.length > 1 ? series.find((s) => s.key === open.series) : undefined;
    return own === undefined ? c.label[locale] : `${c.label[locale]}, ${own.label[locale]}`;
  };
  const close = useCallback(() => setOpen(null), [setOpen]);
  const bookings = (room: number, inList: boolean): ReactNode =>
    open === null || openChart === undefined ? null : openChart.measure === 'to_book' ? (
      toBookPanel(room, close)
    ) : (
      <Bookings key={JSON.stringify([open.chartId, open.key, open.series])} workspaceId={workspaceId} chart={openChart} open={open} window={page} tick={tick} name={openName()} width={room} inline={inList} onClose={close} />
    );

  const panel = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (open === null) return undefined;
    const at = panel.current ?? host.grid.current?.querySelector('.umsatz-in, .data-table-detail');
    at?.scrollIntoView?.({ block: 'nearest' });
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('[role="listbox"], [role=dialog], [role="menu"]') !== null) return;
      setOpen(null);
    };
    // On the window, so a filter's own popup hears Escape first and closes alone.
    globalThis.addEventListener('keydown', key);
    return () => globalThis.removeEventListener('keydown', key);
  }, [open, setOpen, host.grid]);

  useEffect(() => {
    if (reveal !== null) document.querySelector(`[data-card="${reveal}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [reveal]);

  // ---- the acts
  const all = board.charts ?? [];
  const shut = (id: string) => {
    if (open?.chartId === id) setOpen(null);
  };
  const move = (id: string, by: 1 | -1) => {
    const order = all.map((c) => c.id);
    const at = order.indexOf(id);
    const to = at + by;
    if (at < 0 || to < 0 || to >= order.length) return;
    order.splice(to, 0, ...order.splice(at, 1));
    board.arrange(order);
  };
  const remove = (chart: BoardChart) => {
    if (all.length <= 1) {
      say(t('umsatz.board.lastStays'));
      return;
    }
    shut(chart.id);
    if (editing === chart.id) onEditing(null);
    board.remove(chart.id);
  };

  const { carried, carry } = useCarry(host, {
    start: () => onEditing(null),
    drop: (id, to) => {
      const order = all.map((c) => c.id).filter((x) => x !== id);
      order.splice(order.indexOf(to.id) + (to.after ? 1 : 0), 0, id);
      if (order.join() === all.map((c) => c.id).join()) return;
      setOpen(null);
      board.arrange(order);
    },
  });

  const acts: CardActs = {
    onOpen: (value) => {
      onEditing(null);
      setOpen(sameValue(open, value) ? null : value);
    },
    onEdit: onEditing,
    onRemove: remove,
    onMove: move,
    onGrip: (e, chart) => carry(e, chart.id, nameOf(chart, locale)),
    onSize: (chart, w, h) => {
      board.resize(chart.id, w, h);
    },
    onAgent: async (chart, sentence) => {
      await board.settled();
      const { body } = await client.call('turnover_ask', { workspaceId, question: sentence, chartId: chart.id });
      if (isErr(body)) return t('umsatz.board.notUnderstood');
      shut(chart.id);
      board.update(chart.id, (body as unknown as { changes: Record<string, unknown> }).changes);
      return null;
    },
    onKeep: () => {
      if (view === 'mine') return;
      const kept = keptLook(view, board.palette);
      onKept(board.add(kept), nameOf(complete({ ...kept }, board.palette), locale));
    },
    onSeen: board.seen,
  };

  useLayoutEffect(() => {
    if (editing === null) setInside(false);
  }, [editing]);

  if (view === 'mine' && board.charts === null && !eventsFirst) return board.loadError === null ? <Skeleton /> : <ErrorBanner error={board.loadError} onRetry={board.reload} context="read" />;

  const editedAt = editing === null ? -1 : all.findIndex((c) => c.id === editing);
  const edited = all[editedAt];
  return (
    <>
      {board.writeError === null ? null : <ErrorBanner message={t(`umsatz.refusal.${board.writeError.error === 'board_full' || board.writeError.error === 'board_would_be_empty' ? board.writeError.error : 'board'}`)} />}
      <Board host={host} columns={columns} className="umsatz-board" carried={carried}>
        {items.map((item) => {
          const p = places.get(item.id)!;
          const row = lineEnd !== null && p.row > lineEnd ? p.row + 1 : p.row;
          const style: CSSProperties = { gridColumn: `${p.col} / span ${p.span}`, gridRow: `${row} / span ${p.rows}` };
          return [
            'strip' in item ? (
              <FigureStrip key={item.id} charts={item.strip} figures={figures} toBook={toBook?.count ?? null} editing={editing} open={open} phone={phone} acts={acts} style={style} />
            ) : (
              <BoardCard
                key={item.id}
                chart={item.chart}
                figures={figures.get(item.id)}
                level={item.chart.type === 'number' || item.chart.type === 'table' ? item.h : Math.max(item.h, Math.min(3, p.room))}
                style={carried?.id === item.id ? { ...style, opacity: 0.25 } : style}
                editing={editing === item.id}
                editorInside={editing === item.id && inside && !isFixed(item.chart)}
                open={open}
                full={full.has(item.id)}
                onFull={() => setFull((s) => new Set([...s, item.id]))}
                phone={phone}
                resize
                inlineAgent={agentEdit === 'inline'}
                toBook={toBook?.count ?? null}
                acts={acts}
                detail={(room) => bookings(room, true)}
                events={events}
              />
            ),
            lastInLine === item.id && lineEnd !== null ? (
              <section key="bookings" ref={panel} className="umsatz-det" style={{ gridColumn: '1 / -1', gridRow: lineEnd + 1 }} aria-label={t('umsatz.entries.of', { name: openName() })}>
                {bookings(width - 32, false)}
              </section>
            ) : null,
          ];
        })}
      </Board>
      {edited === undefined || view !== 'mine' ? null : (
        <BoardEditor
          key={edited.id}
          workspaceId={workspaceId}
          chart={edited}
          data={figures.get(edited.id)?.data ?? null}
          window={page}
          phone={phone}
          place={{ at: editedAt, of: all.length }}
          onInside={setInside}
          onChange={(changes) => {
            if (!('w' in changes && Object.keys(changes).length <= 2) && !('h' in changes) && !('title' in changes) && !('palette' in changes)) shut(edited.id);
            board.update(edited.id, changes);
          }}
          onMove={(by) => move(edited.id, by)}
          onRemove={() => remove(edited)}
          onClose={() => onEditing(null)}
        />
      )}
    </>
  );
}
