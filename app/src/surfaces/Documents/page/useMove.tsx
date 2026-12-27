/**
 * Moving a thing to its place (P22 to P26b, P28): one code for mouse, finger, pen and the arrow keys. The places come
 * from `placement.ts`; this file measures them, draws the marker with its words and hands the chosen one on.
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';

import { Overlay } from '../../../components/Overlay';
import { useT } from '../../../i18n';
import type { DraftView, EditOp } from './draftTypes';
import { nearestSlot, slotsFor, type Dragged, type PlaceModel, type Slot, type SlotWords } from './placement';

/** The pointer travels this far before a press becomes a drag. */
export const DRAG_START_PX = 5;
const EDGE_PX = 56;
const EDGE_STEP = 12;

export interface Moving {
  dragged: Dragged;
  id: string;
  name: string;
}

export function placeWords(t: ReturnType<typeof useT>, words: SlotWords, self = false): string {
  if (self) return t('beleg.at.self');
  const label = 'label' in words ? words.label : '';
  return t(`beleg.at.${words.at}`, { n: 'n' in words ? words.n : 0, label, name: label });
}

/** The engine's acts for one move. */
export function moveOps(view: DraftView, dragged: Dragged, slot: Slot): EditOp[] {
  if (dragged.kind === 'source' || dragged.kind === 'source_line' || dragged.id === undefined) return [];
  const id = dragged.id;
  const to = slot.to;
  if (dragged.kind === 'block') return to.place === 'lines' ? [{ op: 'block_move', partId: id, after: to.after }] : [];
  const part = view.parts.find((p) => p.id === id);
  if (part === undefined) return to.place === 'lines' ? [{ op: 'line_move', lineId: id, after: to.after }] : [];
  if (to.place !== 'lines') return [{ op: 'part_move', partId: id, place: to.place, seq: to.seq }];
  const move = { op: 'part_move', partId: id, after: to.after };
  if (part.kind !== 'text') return [move];
  // A text below a position belongs to it and goes with it; below a head or a sum it stands for itself.
  const bound = slot.words.at === 'below_position';
  const unbind = part.bound ? [{ op: 'part_set', partId: id, fields: { bound: false } }] : [];
  return [...unbind, move, ...(bound ? [{ op: 'part_set', partId: id, fields: { bound: true } }] : [])];
}

const slotRow = (root: HTMLElement | null, slot: Slot): HTMLElement | null => root?.querySelector<HTMLElement>(`[data-slot="${CSS.escape(slot.below)}"]`) ?? null;

function scrollerOf(el: HTMLElement | null): HTMLElement {
  for (let at = el?.parentElement ?? null; at !== null; at = at.parentElement) {
    const o = getComputedStyle(at).overflowY;
    if ((o === 'auto' || o === 'scroll') && at.scrollHeight > at.clientHeight) return at;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

export interface MoveApi {
  /** What is being dragged now, for the row's own look. */
  moving: Moving | null;
  /** The phone's «wohin?»: the thing that waits for its place. */
  placing: Moving | null;
  slots: Slot[];
  start: (what: Moving) => void;
  cancel: () => void;
  choose: (slot: Slot) => void;
  grip: (what: Moving) => { onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void; onKeyDown: (e: KeyboardEvent<HTMLElement>) => void };
  overlay: React.ReactNode;
}

export function useMove({ root, model, onMove, onStep, enabled }: { root: React.RefObject<HTMLElement | null>; model: PlaceModel; onMove: (what: Moving, slot: Slot) => void; onStep: (what: Moving, way: 'up' | 'down') => void; enabled: boolean }): MoveApi {
  const t = useT();
  const [drag, setDrag] = useState<(Moving & { x: number; y: number; slot: Slot | null }) | null>(null);
  const [placing, setPlacing] = useState<Moving | null>(null);
  const now = useRef({ model, onMove, onStep });
  now.current = { model, onMove, onStep };
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);

  const begin = (what: Moving, e: ReactPointerEvent<HTMLElement>) => {
    if (!enabled || e.button !== 0 || stop.current !== null) return;
    const from = { x: e.clientX, y: e.clientY };
    const at = { ...from };
    let live = false;
    let chosen: Slot | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;
    const slots = slotsFor(now.current.model, what.dragged);
    const aim = () => {
      chosen = nearestSlot(slots, at.y, (s) => slotRow(root.current, s)?.getBoundingClientRect().bottom ?? null);
      setDrag({ ...what, x: at.x, y: at.y, slot: chosen });
    };
    const move = (ev: PointerEvent) => {
      at.x = ev.clientX;
      at.y = ev.clientY;
      if (!live) {
        if (Math.hypot(at.x - from.x, at.y - from.y) < DRAG_START_PX) return;
        live = true;
        document.body.classList.add('beleg-dragging');
        const scroller = scrollerOf(root.current);
        timer = setInterval(() => {
          const box = scroller === document.scrollingElement ? { top: 0, bottom: window.innerHeight } : scroller.getBoundingClientRect();
          const step = at.y < box.top + EDGE_PX ? -EDGE_STEP : at.y > box.bottom - EDGE_PX ? EDGE_STEP : 0;
          if (step === 0) return;
          scroller.scrollTop += step;
          aim();
        }, 30);
      }
      ev.preventDefault();
      aim();
    };
    const end = (drop: boolean) => () => {
      stop.current?.();
      if (drop && live && chosen !== null && !chosen.self) now.current.onMove(what, chosen);
    };
    const up = end(true);
    const gone = end(false);
    const key = (ev: globalThis.KeyboardEvent) => {
      if (ev.key !== 'Escape' || !live) return;
      ev.preventDefault();
      ev.stopPropagation();
      stop.current?.();
    };
    stop.current = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', gone);
      window.removeEventListener('keydown', key, true);
      if (timer !== null) clearInterval(timer);
      document.body.classList.remove('beleg-dragging');
      stop.current = null;
      setDrag(null);
    };
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', gone);
    window.addEventListener('keydown', key, true);
  };

  const step = (what: Moving, e: KeyboardEvent<HTMLElement>) => {
    if (!enabled || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    now.current.onStep(what, e.key === 'ArrowUp' ? 'up' : 'down');
  };

  const marker = drag?.slot ?? null;
  const row = marker === null ? null : slotRow(root.current, marker);
  const box = row?.getBoundingClientRect() ?? null;
  const cancel = useCallback(() => {
    stop.current?.();
    setPlacing(null);
  }, []);
  return {
    moving: drag,
    placing,
    slots: placing === null ? [] : slotsFor(model, placing.dragged),
    start: setPlacing,
    cancel,
    choose: (slot) => {
      const what = placing;
      setPlacing(null);
      if (what !== null && !slot.self) onMove(what, slot);
    },
    grip: (what) => ({ onPointerDown: (e) => begin(what, e), onKeyDown: (e) => step(what, e) }),
    overlay:
      drag === null ? null : (
        <Overlay>
          {marker !== null && box !== null && (
            <div className="beleg-marker" data-testid="beleg-marker" style={{ left: box.left, top: box.bottom - 1, width: box.width }}>
              <span>{placeWords(t, marker.words, marker.self)}</span>
            </div>
          )}
          <div className="beleg-ghost" style={{ left: drag.x + 12, top: drag.y + 8 }}>
            {drag.name}
          </div>
        </Overlay>
      ),
  };
}
