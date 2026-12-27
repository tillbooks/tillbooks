/**
 * turnover-2, the board as the page holds it: the charts of `turnover_board_get`, changed on the screen first and stored
 * at once, one write after the other. A write the engine refuses says so and the stored board stands again. Undo steps
 * back through what this visit changed (`turnover_board_restore`), the setting for empty figures included.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { usePref } from '../../lib/prefs';
import type { InsightText } from '../../components/charts/InsightChart';
import { changed, complete, isFigure, type BoardChart } from './boardModel';

const STEPS = 60;

export interface Proposal {
  name: InsightText;
  chart: Record<string, unknown>;
}

interface Step {
  charts?: BoardChart[];
  empty?: string;
  /** The board the change replaced, as its answer named it: whole, with the cards this book has no figure for now. */
  whole?: BoardChart[] | undefined;
}

export interface Board {
  charts: BoardChart[] | null;
  loadError: Err | null;
  writeError: Err | null;
  proposals: Proposal[];
  palette: string;
  reload: () => void;
  /** Resolves once every write so far is stored: a chart read by its id is read after its change. */
  settled: () => Promise<unknown>;
  update: (chartId: string, changes: Record<string, unknown>) => void;
  /** Answers the new chart's id. */
  add: (fields: Record<string, unknown>) => string;
  remove: (chartId: string) => void;
  /** The chart to stand at `to` among the others; the sizes of some. */
  arrange: (order: string[]) => void;
  resize: (chartId: string, w: number, h: number) => void;
  reset: () => void;
  seen: () => void;
  empty: string;
  setEmpty: (value: string) => void;
  canUndo: () => boolean;
  undo: () => void;
}

let ids = 0;
const newId = (): string => `c${Date.now().toString(36)}${(ids += 1).toString(36)}`;

export function useBoard(workspaceId: string, enabled: boolean): Board {
  const client = useClient();
  const [charts, setCharts] = useState<BoardChart[] | null>(null);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [loadError, setLoadError] = useState<Err | null>(null);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [tick, setTick] = useState(0);
  const [emptyPref, writeEmpty] = usePref<string>('turnover.empty_figures');
  const [palettePref] = usePref<string>('appearance.chart_palette');
  const empty = emptyPref ?? 'show';
  const palette = palettePref ?? 'geldfluss';
  const now = useRef<BoardChart[]>([]);
  const steps = useRef<Step[]>([]);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const waiting = useRef(0);
  // Another company's answers are dropped: every write and read belongs to the visit it began in.
  const visit = useRef(0);

  const show = useCallback((next: BoardChart[]) => {
    now.current = next;
    setCharts(next);
  }, []);

  useEffect(() => {
    visit.current += 1;
    steps.current = [];
    waiting.current = 0;
    queue.current = Promise.resolve();
    now.current = [];
    setCharts(null);
    setWriteError(null);
  }, [workspaceId]);

  useEffect(() => {
    if (!enabled) return;
    const mine = visit.current;
    void client.call('turnover_board_get', { workspaceId }).then(({ body }) => {
      if (mine !== visit.current) return;
      if (isErr(body)) {
        setLoadError(body);
        return;
      }
      const b = body as unknown as { charts: BoardChart[]; proposals: Proposal[] };
      setLoadError(null);
      setProposals(b.proposals);
      show(b.charts);
    });
  }, [client, workspaceId, enabled, tick, show]);

  // `input` may be read when its turn comes: an undo sends the board its change answered it replaced.
  const send = (verb: string, input: Record<string, unknown> | (() => Record<string, unknown>), then?: (body: unknown) => void) => {
    const mine = visit.current;
    waiting.current += 1;
    setWriteError(null);
    const run = async () => {
      if (mine !== visit.current) return;
      const { body } = await client.call(verb, { workspaceId, ...(typeof input === 'function' ? input() : input) });
      if (mine !== visit.current) return;
      waiting.current -= 1;
      if (isErr(body)) {
        setWriteError(body);
        steps.current = [];
        setTick((n) => n + 1);
        return;
      }
      then?.(body);
      // The last answer is the board as it is stored; an earlier one would take back what was changed since.
      const stored = (body as unknown as { charts?: BoardChart[] }).charts;
      if (waiting.current === 0 && stored !== undefined) show(stored);
    };
    queue.current = queue.current.then(run, run);
  };

  const step = (s: Step) => {
    steps.current = [...steps.current.slice(1 - STEPS), s];
  };
  const replaced = (s: Step) => (body: unknown) => {
    s.whole = (body as { previousCharts?: BoardChart[] }).previousCharts;
  };
  const change = (next: BoardChart[], verb: string, input: Record<string, unknown>) => {
    const before: Step = { charts: now.current };
    step(before);
    show(next);
    send(verb, input, replaced(before));
  };

  return {
    charts,
    loadError,
    writeError,
    proposals,
    palette,
    reload: () => setTick((n) => n + 1),
    settled: () => queue.current,
    update: (chartId, changes) => change(now.current.map((c) => (c.id === chartId ? changed(c, changes) : c)), 'turnover_chart_update', { chartId, changes }),
    add: (fields) => {
      const chart = complete({ ...fields, id: newId() }, palette);
      const next = [...now.current];
      // A small figure joins the small figures; everything else stands at the end, where it was just added.
      const small = isFigure(chart) && chart.w <= 3 ? next.map((c) => isFigure(c) && c.w <= 3).lastIndexOf(true) + 1 : 0;
      const at = small > 0 ? small : next.length;
      next.splice(at, 0, chart);
      const { mark: _m, ...given } = chart;
      change(next, 'turnover_chart_add', { chart: given, position: at });
      return chart.id;
    },
    remove: (chartId) => change(now.current.filter((c) => c.id !== chartId), 'turnover_chart_remove', { chartId }),
    arrange: (order) => change(order.map((id) => now.current.find((c) => c.id === id) as BoardChart), 'turnover_board_arrange', { order }),
    resize: (chartId, w, h) => change(now.current.map((c) => (c.id === chartId ? { ...c, w, h } : c)), 'turnover_board_arrange', { sizes: [{ chartId, w, h }] }),
    reset: () => {
      const before: Step = { charts: now.current, empty };
      step(before);
      send('turnover_board_reset', {}, replaced(before));
      if (empty !== 'show') void writeEmpty('show');
    },
    seen: () => {
      show(now.current.map(({ mark: _m, ...c }) => c as BoardChart));
      send('turnover_marks_clear', {});
    },
    empty,
    setEmpty: (value) => {
      if (value === empty) return;
      step({ empty });
      void writeEmpty(value);
    },
    canUndo: () => steps.current.length > 0,
    undo: () => {
      const last = steps.current.at(-1);
      if (last === undefined) return;
      steps.current = steps.current.slice(0, -1);
      if (last.empty !== undefined && last.empty !== empty) void writeEmpty(last.empty);
      if (last.charts === undefined) return;
      show(last.charts);
      send('turnover_board_restore', () => ({ charts: last.whole ?? last.charts }));
    },
  };
}
