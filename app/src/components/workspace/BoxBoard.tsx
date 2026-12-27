/**
 * THE BOXES OF A WORKSPACE (D324, S26): summaries a person chose, on the one board. A box is moved by its head, pulled at its
 * corner, hidden in its menu, and all of it by keyboard. There is no edit mode.
 *
 *  - A box is as high as what it shows. Pulled higher it shows more (its next `levels`), and then takes that height; past
 *    its last step it does not grow, so no box has an empty half.
 *  - With twelve columns a box has a place of its own. Beside a panel (six) it is moved among the others; on a phone by menu.
 *  - The board computes places from what the boxes show now and hands the page a whole new set to store after an act, never
 *    because a figure came in.
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';

import { useI18n } from '../../i18n';
import { MOTION_TOKENS, motionMs, prefersReducedMotion } from '../../lib/motion';
import { ChevronRightGlyph } from '../icons';
import { OverflowMenu, type OverflowMenuItem } from '../OverflowMenu';
import { Tooltip } from '../Tooltip';
import { Board, useBoardHost, useCarry } from './Board';
import { CornerGrip } from './CornerGrip';
import { follow, scrollAtEdge, scrollerOf } from './follow';
import { besides, columnsAt, fillRoom, fixedSides, GAP, MIN_ROWS, MIN_W, narrowed, past, reading, ROW, rowsFor, settle, startBox, type Box, type BoxStart } from './grid';

/** The room a box has for its content. */
export interface BoxRoom {
  /** From 1 (one figure) to `levels`. */
  level: number;
  levels: number;
  /** The inner width in px. */
  width: number;
}

export interface BoxSpec extends BoxStart {
  title: string;
  icon?: ReactNode;
  content: (room: BoxRoom) => ReactNode;
  /** The box is the door to its tab. */
  onOpen?: () => void;
}

export type BoxAct = 'moved' | 'sized' | 'hidden';

export interface BoxBoardProps {
  specs: readonly BoxSpec[];
  boxes: readonly Box[];
  onChange: (next: Box[], act: BoxAct, id: string) => void;
  /** On six columns a box keeps its side whatever it holds; otherwise the boxes are packed without a hole. */
  fixed?: boolean;
}

const HEAD = 44;
const FOOT = 16;
const SIDE = 18;
/** What a click opens instead of the box itself. */
const OWN = 'button, a, input, select, textarea, summary, [role="button"], [data-door]';

type Hand =
  | { kind: 'move'; id: string; base: Box[]; x: number; y: number; left: number; top: number; width: number; height: number }
  | { kind: 'pull'; id: string; base: Box[]; w: number; rows: number; lv: number; seeking: boolean; need: number; released: boolean };

interface BoxViewProps {
  spec: BoxSpec;
  room: BoxRoom;
  style: CSSProperties;
  className: string;
  menu: OverflowMenuItem[];
  mobile: boolean;
  words: { menu: string; tip: string; open: string; size: string; sizeTip: string };
  size: string | null;
  onHeight: (id: string, px: number) => void;
  onHead: (e: ReactPointerEvent, id: string) => void;
  onPull: ((e: ReactPointerEvent, id: string) => void) | null;
  onStep: (id: string, dx: -1 | 0 | 1, dy: -1 | 0 | 1, sizing: boolean) => void;
}

function BoxView({ spec, room, style, className, menu, mobile, words, size, onHeight, onHead, onPull, onStep }: BoxViewProps) {
  const content = useRef<HTMLDivElement | null>(null);
  const { id, onOpen } = spec;
  useLayoutEffect(() => {
    const el = content.current;
    if (el === null) return undefined;
    const tell = () => onHeight(id, el.offsetHeight);
    if (typeof ResizeObserver === 'undefined') return undefined;
    const seen = new ResizeObserver(tell);
    seen.observe(el);
    return () => seen.disconnect();
  }, [id, onHeight]);
  // Another step or width draws other content: its height counts before it is painted, not a frame later.
  useLayoutEffect(() => {
    if (content.current !== null) onHeight(id, content.current.offsetHeight);
  });
  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Enter' && e.target === e.currentTarget && onOpen !== undefined) {
      e.preventDefault();
      onOpen();
      return;
    }
    const step = ({ ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] } as const)[e.key as 'ArrowRight'];
    if (step === undefined || !e.altKey) return;
    e.preventDefault();
    onStep(id, step[0], step[1], e.shiftKey);
  };
  const onClick = (e: MouseEvent<HTMLElement>) => {
    if (onOpen === undefined || (e.target as Element).closest(OWN) !== null || (globalThis.getSelection?.()?.toString() ?? '') !== '') return;
    onOpen();
  };
  return (
    <section className={className} style={style} role="group" aria-label={spec.title} aria-keyshortcuts={onOpen === undefined ? undefined : 'Enter'} tabIndex={0} data-card={id} data-level={room.level} onKeyDown={onKey} onClick={onClick}>
      <div className={`wsp-box__head${mobile ? ' is-mobile' : ''}`} onPointerDown={mobile ? (e) => onHead(e, id) : undefined}>
        {spec.icon === undefined ? null : (
          <span className="wsp-box__icon" aria-hidden="true">
            {spec.icon}
          </span>
        )}
        <h2 className="wsp-box__title wsp-cut">{spec.title}</h2>
        <OverflowMenu className="wsp-box__more" label={words.menu} tooltip={words.tip} items={menu} dense />
        {onOpen === undefined ? null : (
          <Tooltip content={words.open} quiet>
            <button type="button" className="btn btn--ghost btn--icon btn--sm wsp-box__open" onClick={onOpen}>
              <span className="visually-hidden">{words.open}</span>
              <ChevronRightGlyph size={16} />
            </button>
          </Tooltip>
        )}
      </div>
      <div className="wsp-box__body">
        <div className="wsp-box__content" ref={content}>
          {spec.content(room)}
        </div>
      </div>
      {onPull === null ? null : <CornerGrip name={words.size} context={words.sizeTip} onPull={(e) => onPull(e, id)} onStep={(dx, dy) => onStep(id, dx, dy, true)} />}
      {size === null ? null : (
        <span className="wsp-box__size" aria-live="polite">
          {size}
        </span>
      )}
    </section>
  );
}

/** A box that keeps flipping between two heights (wide and low, narrow and high) stays at the higher one. */
const CALM_MS = 400;

export function BoxBoard({ specs, boxes, onChange, fixed = false }: BoxBoardProps) {
  const { t } = useI18n();
  const host = useBoardHost();
  const { width } = host;
  const columns = columnsAt(width);
  const cell = (width - GAP * (columns - 1)) / columns;
  const [rows, setRows] = useState<ReadonlyMap<string, number>>(new Map());
  const [hand, setHand] = useState<Hand | null>(null);
  const flips = useRef(new Map<string, { was: number; at: number; times: number }>());
  const acted = useRef(0);

  const heights = useRef(rows);
  const onHeight = useCallback((id: string, px: number) => {
    // A test DOM and a box that is not drawn measure nothing: the stored height stands.
    if (px === 0) return;
    const need = rowsFor(HEAD + px + FOOT);
    // Counted here and not in a state updater: React may call an updater twice, and the second call forgot every flip.
    const is = heights.current.get(id);
    if (is === need) return;
    if (is !== undefined) {
      const last = flips.current.get(id);
      const again = last !== undefined && last.was === need && Date.now() - last.at < CALM_MS ? last.times + 1 : 0;
      if (again > 4 && need < is) return;
      flips.current.set(id, { was: is, at: Date.now(), times: again });
    }
    heights.current = new Map(heights.current).set(id, need);
    setRows(heights.current);
  }, []);

  const mine = useMemo(() => boxes.filter((b) => specs.some((s) => s.id === b.id)), [boxes, specs]);
  /** The stored boxes at the height of what they show now. On fewer columns the stored height stays what twelve gave it. */
  const measured = useMemo(() => mine.map((b) => ({ ...b, h: rows.get(b.id) ?? b.h })), [mine, rows]);
  const settled = useMemo(() => settle(measured), [measured]);
  const wide = columns === 12;
  const drawn = useMemo(() => {
    if (hand !== null) {
      // The others may stand narrower while one is in the hand, and higher for it.
      const mineNow = hand.kind === 'move' ? { x: hand.x, y: hand.y } : { w: hand.w, h: hand.rows, lv: hand.lv, auto: false };
      return settle(hand.base.map((b) => (b.id === hand.id ? { ...b, ...mineNow } : { ...b, h: rows.get(b.id) ?? b.h })), hand.id).filter((b) => !b.off);
    }
    return wide ? fillRoom(settled) : fixed && columns === 6 ? fixedSides(settled) : narrowed(settled, columns);
  }, [hand, rows, settled, wide, columns, fixed]);

  const nameOf = (id: string): string => specs.find((s) => s.id === id)?.title ?? '';
  const base = wide ? settled : mine;
  const commit = (next: Box[], act: BoxAct, id: string) => {
    const focused = document.activeElement as HTMLElement | null;
    acted.current = Date.now();
    onChange(next, act, id);
    // The boxes stand in the page in the order they are read, so a move may take the focus off its button.
    window.requestAnimationFrame(() => {
      if (document.activeElement === document.body || document.activeElement === null) (focused?.isConnected === true ? focused : host.grid.current?.querySelector<HTMLElement>(`[data-card="${id}"]`))?.focus({ preventScroll: true });
    });
  };

  // ---- the hand: by the head on twelve columns, among the others on six
  const { carried, carry } = useCarry(host, { drop: (id, to) => commit(besides(base, id, to), 'moved', id) });
  const boxEl = (id: string) => host.grid.current?.querySelector<HTMLElement>(`[data-card="${id}"]`) ?? null;
  const onHead = (e: ReactPointerEvent, id: string) => {
    if (e.button !== 0 || (e.target as Element).closest('button') !== null) return;
    if (!wide) {
      carry(e, id, nameOf(id));
      return;
    }
    const el = boxEl(id);
    const me = settled.find((b) => b.id === id);
    if (el === null || me === undefined) return;
    e.preventDefault();
    el.focus({ preventScroll: true });
    const scroller = scrollerOf(host.grid.current);
    const from = { left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight, scroll: scroller.scrollTop };
    let at = { x: me.x, y: me.y };
    follow(e, {
      move: (ev, dx, dy) => {
        scrollAtEdge(scroller, ev.clientY);
        const left = from.left + dx;
        const top = from.top + dy + scroller.scrollTop - from.scroll;
        at = { x: Math.max(0, Math.min(12 - me.w, Math.round(left / (cell + GAP)))), y: Math.max(0, Math.round(top / (ROW + GAP))) };
        // It leans over the board's edge a little and is never lost behind the menu.
        setHand({ kind: 'move', id, base: settled, ...at, left: Math.max(-SIDE, Math.min(width - from.width + SIDE, left)), top, width: from.width, height: from.height });
      },
      end: (took) => {
        setHand(null);
        if (!took) return;
        const next = settle(settle(settled.map((b) => (b.id === id ? { ...b, ...at } : b)), id));
        const now = next.find((b) => b.id === id)!;
        if (now.x !== me.x || now.y !== me.y) commit(next, 'moved', id);
      },
    });
  };

  // ---- the corner: columns by width, steps of content by height
  const levelsOf = (id: string): number => specs.find((s) => s.id === id)?.levels ?? 1;
  const onPull = (e: ReactPointerEvent, id: string) => {
    const el = boxEl(id);
    const me = settled.find((b) => b.id === id);
    if (e.button !== 0 || el === null || me === undefined) return;
    e.preventDefault();
    const from = { width: el.offsetWidth, height: el.offsetHeight };
    follow(e, {
      move: (_ev, dx, dy) => {
        const w = Math.max(MIN_W, Math.min(12 - me.x, Math.round((from.width + dx + GAP) / (cell + GAP))));
        const high = Math.max(MIN_ROWS, Math.round((from.height + dy + GAP) / (ROW + GAP)));
        setHand((was) => (was?.kind === 'pull' && was.w === w && was.rows === high ? was : { kind: 'pull', id, base: settled, w, rows: high, lv: levelsOf(id), seeking: true, need: high, released: false }));
      },
      end: (took) => setHand((was) => (took && was?.kind === 'pull' ? { ...was, released: true } : null)),
    });
  };
  // The most a box shows is found by drawing it: the highest step whose content fits, before anything is painted.
  useLayoutEffect(() => {
    if (hand?.kind !== 'pull') return;
    if (hand.seeking) {
      const px = boxEl(hand.id)?.querySelector<HTMLElement>('.wsp-box__content')?.offsetHeight ?? 0;
      const need = px === 0 ? hand.rows : rowsFor(HEAD + px + FOOT);
      setHand(need <= hand.rows || hand.lv === 1 ? { ...hand, seeking: false, need } : { ...hand, lv: hand.lv - 1 });
      return;
    }
    if (!hand.released) return;
    const { id, w, lv, need } = hand;
    setHand(null);
    const was = hand.base.find((b) => b.id === id)!;
    if (was.w === w && was.lv === lv) return;
    commit(settle(settle(hand.base.map((b) => (b.id === id ? { ...b, w, lv, h: need, auto: false } : b)), id)), 'sized', id);
  });

  // ---- the same by keyboard and menu
  const order = [...settled].filter((b) => !b.off).sort(reading);
  const step = (id: string, by: 1 | -1) => {
    const next = order[order.findIndex((b) => b.id === id) + by];
    if (next !== undefined) commit(besides(base, id, { id: next.id, after: by > 0 }), 'moved', id);
  };
  const size = (id: string, dw: number, dlv: number) => {
    const me = settled.find((b) => b.id === id);
    if (me === undefined) return;
    // At the right edge a box grows to the left.
    const w = Math.max(MIN_W, Math.min(12, me.w + dw));
    const lv = Math.max(1, Math.min(levelsOf(id), me.lv + dlv));
    if (w === me.w && lv === me.lv) return;
    commit(settle(settle(settled.map((b) => (b.id === id ? { ...b, w, lv, x: Math.min(b.x, 12 - w), auto: false } : b)), id)), 'sized', id);
  };
  const onStep = (id: string, dx: -1 | 0 | 1, dy: -1 | 0 | 1, sizing: boolean) => {
    if (sizing) {
      if (wide) size(id, dx, dy);
      return;
    }
    if (!wide) {
      step(id, dx + dy > 0 ? 1 : -1);
      return;
    }
    const next = past(settled, id, dx, dy);
    if (JSON.stringify(next) !== JSON.stringify(settled)) commit(next, 'moved', id);
  };
  const menuOf = (b: Box, spec: BoxSpec): OverflowMenuItem[] => {
    const me = settled.find((x) => x.id === b.id) ?? b;
    const levels = spec.levels ?? 1;
    const at = order.findIndex((x) => x.id === b.id);
    const start = startBox(spec);
    const sized = (key: string, dw: number, dlv: number, off: boolean): OverflowMenuItem => ({ key, label: t(`arrange.box.${key}`), stay: true, disabled: off, onSelect: () => size(b.id, dw, dlv) });
    return [
      ...(wide
        ? [
            sized('wider', 1, 0, me.w >= 12),
            sized('narrower', -1, 0, me.w <= MIN_W),
            ...(levels > 1 ? [sized('more', 0, 1, me.lv >= levels), sized('less', 0, -1, me.lv <= 1)] : []),
            { key: 'asStart', label: t('arrange.box.asStart'), disabled: me.w === start.w && me.lv === start.lv && me.auto, onSelect: () => commit(settle(settled.map((x) => (x.id === b.id ? { ...start, x: Math.min(x.x, 12 - start.w), y: x.y } : x))), 'sized', b.id) },
          ]
        : [
            { key: 'up', label: t('arrange.box.up'), disabled: at <= 0, onSelect: () => step(b.id, -1) },
            { key: 'down', label: t('arrange.box.down'), disabled: at >= order.length - 1, onSelect: () => step(b.id, 1) },
          ]),
      { key: 'hide', label: t('arrange.box.hide'), rule: true, onSelect: () => commit(settle(base.map((x) => (x.id === b.id ? { ...x, off: true } : x))), 'hidden', b.id) },
    ];
  };

  // ---- a box that makes room slides there
  const stood = useRef(new Map<string, { x: number; y: number }>());
  const held = hand?.kind === 'move' ? hand.id : null;
  useLayoutEffect(() => {
    const grid = host.grid.current;
    if (grid === null) return;
    const now = new Map<string, { x: number; y: number }>();
    const ms = motionMs(MOTION_TOKENS.shift);
    for (const el of grid.querySelectorAll<HTMLElement>('[data-card]')) {
      const id = el.dataset.card as string;
      const at = { x: el.offsetLeft, y: el.offsetTop };
      const was = stood.current.get(id);
      now.set(id, at);
      if (was === undefined || id === held || (was.x === at.x && was.y === at.y)) continue;
      if ((hand === null && Date.now() - acted.current > CALM_MS) || ms === 0 || prefersReducedMotion() || typeof el.animate !== 'function') continue;
      el.animate([{ translate: `${was.x - at.x}px ${was.y - at.y}px` }, { translate: '0 0' }], { duration: ms, easing: 'ease-out' });
    }
    stood.current = now;
  });

  // While one is in the hand the boxes keep their order in the page.
  const lined = useRef<string[]>([]);
  if (hand === null) lined.current = [...drawn].sort(reading).map((b) => b.id);
  const ghost = hand === null ? undefined : drawn.find((b) => b.id === hand.id);
  const placeOf = (b: Box): CSSProperties => ({ gridColumn: `${b.x + 1} / span ${b.w}`, gridRow: `${b.y + 1} / span ${b.h}` });
  return (
    <Board host={host} columns={columns} rows carried={carried} className={hand === null ? '' : 'is-live'}>
      {ghost === undefined || hand?.kind !== 'move' ? null : <span className="wsp-ghost" style={placeOf(ghost)} />}
      {lined.current.map((id) => {
        const b = drawn.find((x) => x.id === id);
        const spec = specs.find((s) => s.id === id);
        if (b === undefined || spec === undefined) return null;
        const levels = spec.levels ?? 1;
        const moving = hand?.kind === 'move' && hand.id === id;
        return (
          <BoxView
            key={id}
            spec={spec}
            room={{ level: wide || (columns === 6 && b.w === 6) ? Math.min(levels, b.lv) : 1, levels, width: Math.round(b.w * cell + (b.w - 1) * GAP - 2 * SIDE) }}
            style={moving ? { left: hand.left, top: hand.top, width: hand.width, height: hand.height } : carried?.id === id ? { ...placeOf(b), opacity: 0.25 } : placeOf(b)}
            className={`wsp-box${moving ? ' is-held' : ''}${hand?.kind === 'pull' && hand.id === id ? ' is-pulled' : ''}`}
            menu={menuOf(b, spec)}
            mobile={columns > 1}
            words={{ menu: t('arrange.box.menu', { name: spec.title }), tip: t('arrange.box.menuTip'), open: t('arrange.box.open', { name: spec.title }), size: t('arrange.box.size', { name: spec.title }), sizeTip: t('arrange.box.sizeTip') }}
            size={hand?.kind === 'pull' && hand.id === id ? t('arrange.box.columns', { count: hand.w }) : null}
            onHeight={onHeight}
            onHead={onHead}
            onPull={wide ? onPull : null}
            onStep={onStep}
          />
        );
      })}
    </Board>
  );
}
