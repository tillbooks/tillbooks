/**
 * D211 point 2: the key figures of one menu area, read from the engine's `area_figures`.
 *
 * EVERY FIGURE IS THE ENGINE'S. The Studio never recounts or sums: it shows what `area_figures` answers,
 * read defensively. A figure that is absent (the person's role may not read its source) or listed under
 * `failed` (its source refused or threw) shows NO figure, never a zero, and its page goes to the compact
 * row. A malformed entry is dropped the same way.
 *
 * WHEN IT READS. Once per area and workspace, again when the area changes, and when the window regains
 * focus or the tab becomes visible (debounced, so a focus and a visibility change are one read). No
 * polling loop. An answer overtaken by a newer read, or one that started under another area or
 * workspace, is dropped. While a refetch is in flight the last answer of the same area stays on screen.
 */
import { useEffect, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { VAT_PERIOD_LABEL } from '../../lib/vatPeriodLabel';
import { useWorkspaceId } from '../../app/workspace';
import type { AreaFigure, AreaFigureSub, AreaFigureValue } from '../../../../src/core/dashboards/areaFigures';

export type { AreaFigure, AreaFigureSub, AreaFigureValue };

/** What the page renders from: the figures by page navId, once the read answered. */
export type AreaFiguresState =
  | { status: 'loading' }
  | { status: 'ready'; figures: ReadonlyMap<string, AreaFigure> }
  | { status: 'error'; error: Err; retry: () => void };

/** How long a focus or visibility change waits before it reads, so the two arrive as one read. */
export const AREA_FIGURES_REFOCUS_MS = 300;

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v);
const MONTH = /^\d{4}-\d{2}$/;

function valueOf(raw: unknown): AreaFigureValue | null {
  if (!isRecord(raw)) return null;
  switch (raw.kind) {
    case 'money':
      return isInt(raw.minor) && typeof raw.currency === 'string' && raw.currency.length > 0 ? { kind: 'money', minor: raw.minor, currency: raw.currency } : null;
    case 'count':
      return isInt(raw.n) && raw.n >= 0 ? { kind: 'count', n: raw.n } : null;
    case 'percent':
      return isInt(raw.bp) ? { kind: 'percent', bp: raw.bp } : null;
    case 'period':
      return typeof raw.period === 'string' && (MONTH.test(raw.period) || VAT_PERIOD_LABEL.test(raw.period)) ? { kind: 'period', period: raw.period } : null;
    default:
      return null;
  }
}

function subOf(raw: unknown): AreaFigureSub | undefined {
  if (!isRecord(raw) || typeof raw.code !== 'string' || raw.code === '') return undefined;
  return {
    code: raw.code,
    ...(isInt(raw.n) ? { n: raw.n } : {}),
    ...(isInt(raw.minor) ? { minor: raw.minor } : {}),
    ...(typeof raw.currency === 'string' && raw.currency !== '' ? { currency: raw.currency } : {}),
    ...(typeof raw.period === 'string' && raw.period !== '' ? { period: raw.period } : {}),
    ...(raw.tone === 'warn' ? { tone: 'warn' as const } : {}),
  };
}

/**
 * The figures of an `area_figures` answer by page navId. A failed page is left out (it shows no figure),
 * and so is an entry the Studio cannot read; the first entry of a navId wins.
 */
export function parseAreaFigures(body: unknown): Map<string, AreaFigure> | null {
  if (!isRecord(body) || !Array.isArray(body.figures)) return null;
  const failed = new Set(Array.isArray(body.failed) ? body.failed.flatMap((f) => (isRecord(f) && typeof f.navId === 'string' ? [f.navId] : [])) : []);
  const out = new Map<string, AreaFigure>();
  for (const raw of body.figures) {
    if (!isRecord(raw) || typeof raw.navId !== 'string' || failed.has(raw.navId) || out.has(raw.navId)) continue;
    const value = valueOf(raw.value);
    if (value === null) continue;
    const sub = subOf(raw.sub);
    out.set(raw.navId, sub === undefined ? { navId: raw.navId, value } : { navId: raw.navId, value, sub });
  }
  return out;
}

/**
 * The figures of `areaId`, or `{ status: 'ready', figures: empty }` when `enabled` is false (the person
 * hid the figures, `overview.area_figures = hidden`) or there is no workspace: then nothing is read.
 * `settled` false (the person's preferences are still being read) holds the read back and answers
 * `loading`, so a person who hid the figures never causes a read on the way in.
 */
export function useAreaFigures(areaId: string, enabled: boolean, settled = true): AreaFiguresState {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const wanted = enabled && workspaceId !== null && areaId !== '';
  const active = wanted && settled;
  const key = `${workspaceId ?? ''}|${areaId}`;
  const [state, setState] = useState<{ key: string; value: AreaFiguresState }>({ key, value: { status: 'loading' } });
  const seq = useRef(0);

  useEffect(() => {
    if (!active || workspaceId === null) return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let live = true;
    const read = async (): Promise<void> => {
      const mine = ++seq.current;
      const res = await client.call('area_figures', { workspaceId, area: areaId });
      // Overtaken by a newer read, or the page moved on: this answer is not the current truth.
      if (!live || mine !== seq.current) return;
      const figures = isErr(res.body) ? null : parseAreaFigures(res.body);
      setState({ key, value: figures === null ? { status: 'error', error: isErr(res.body) ? res.body : { ok: false, error: 'unexpected_error' }, retry: () => void read() } : { status: 'ready', figures } });
    };
    const later = (): void => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void read();
      }, AREA_FIGURES_REFOCUS_MS);
    };
    const whenVisible = (): void => {
      if (document.visibilityState === 'visible') later();
    };
    // A new area or workspace starts from its own loading state, never from the last area's figures.
    setState((current) => (current.key === key ? current : { key, value: { status: 'loading' } }));
    void read();
    window.addEventListener('focus', later);
    document.addEventListener('visibilitychange', whenVisible);
    return () => {
      live = false;
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener('focus', later);
      document.removeEventListener('visibilitychange', whenVisible);
    };
  }, [active, client, workspaceId, areaId, key]);

  if (!wanted) return { status: 'ready', figures: EMPTY };
  if (!settled) return { status: 'loading' };
  // Until the effect has run for a new key, the old key's state is not this area's.
  return state.key === key ? state.value : { status: 'loading' };
}

const EMPTY: ReadonlyMap<string, AreaFigure> = new Map();
