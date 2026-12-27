/**
 * What a person arranged on a page, held on the screen and stored at once (S23, S24): one JSON preference through the one
 * preference store (`prefs_set`). A change shows at once; writes go one after the other and only the newest waits, so a
 * slow answer never takes back a later change. A refused write puts the stored arrangement back and says so; a stored one says
 * nothing (owner, 24.12.2026: «such notifications or elements to click away after saving are useless»).
 *
 * Undo steps back through what this visit changed, each step the whole state before it. A page that changes values too
 * puts its own steps in the same row (`did`), so one button and one key take back the last thing, whatever it was.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useI18n } from '../../i18n';
import { usePref, type PrefValue } from '../../lib/prefs';
import { arranged, arrangementNow, isStart, keepView, MAX_VIEWS, movedTab, openView, packedState, pinned, placedField, removeView, START, startOf, stateOf, tabsOf, viewsNow, type Arrangement, type Catalogue, type WorkspaceState } from './arrangement';
import type { BoxAct } from './BoxBoard';
import { settle, startBox, type Box } from './grid';
import { useUndo } from './useUndo';

const STEPS = 60;

/** One change of the arrangement, whatever stands there when it is laid on. */
type Act = (now: WorkspaceState) => WorkspaceState;
/** What stood before a change: known for good once the change is laid on what is stored. */
interface Before {
  state: WorkspaceState;
}

/** The way back of a step of the page's own. It answers true once it is done; a page that says why not answers false. */
export type WayBack = () => Promise<boolean>;

export interface WorkspaceArrangement {
  now: Arrangement;
  view: string;
  views: { id: string; name: string }[];
  /** The open view is not as the page ships. */
  changed: boolean;
  /** What was refused, and a changed value of the page's own with its «Rückgängig»: rendered once by the page. */
  line: React.ReactNode;
  say: (text: string, undoable?: boolean) => void;
  setBoxes: (next: Box[], act: BoxAct, name: string) => void;
  showBox: (id: string, on: boolean, name: string) => void;
  pin: (id: string, on: boolean) => void;
  placeField: (id: string, before: string | null) => void;
  stepField: (id: string, by: 1 | -1) => void;
  moveTab: (id: string, by: number) => void;
  showTab: (id: string, on: boolean) => void;
  resetTabs: () => void;
  openView: (id: string) => void;
  keepView: (name: string) => boolean;
  removeView: (id: string) => void;
  reset: () => void;
  undo: () => void;
  /** The last thing done here was an arrangement, so «Rückgängig» in the menu of the view takes it back. */
  canUndo: () => boolean;
  /**
   * Something of the page's own is changed: its words, and its way back. Said at the change, not at the answer, so undo never
   * takes the step before it; what it answers takes the step out again when the change was refused.
   */
  did: (words: string, back: WayBack) => () => void;
  /** The page's own steps no longer apply (another record is open). */
  forget: () => void;
}

/** The view a person means by an id on screen, found again by its name: an id drawn before the stored views were read may be another's. */
function viewMeant(drawn: WorkspaceState, id: string): (now: WorkspaceState) => string {
  const name = drawn.views.find((v) => v.id === id)?.name;
  return (now) => (now.views.find((v) => v.id === id && v.name === name) ?? now.views.find((v) => v.name === name))?.id ?? START;
}

/** `prefKey` is a JSON preference whose root is an object; `page` the page's own lists, stable between renders. */
export function useWorkspace(prefKey: string, page: Catalogue): WorkspaceArrangement {
  const { t } = useI18n();
  const [stored, store, { status }] = usePref<Record<string, never>>(prefKey);
  const ready = useRef(true);
  ready.current = status === 'ready';
  const [mine, setMine] = useState<WorkspaceState | null>(null);
  const steps = useRef<(Before | WayBack)[]>([]);
  const waiting = useRef<{ busy: boolean; next: Act[]; early: number; last: Promise<boolean> | boolean }>({ busy: false, next: [], early: 0, last: true });
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const read = useMemo(() => stateOf(stored, page), [stored, page]);
  const state = mine ?? read;
  const latest = useRef(state);
  latest.current = state;
  const refused = useRef(() => undefined as void);

  const write = useCallback(
    async (how: Act) => {
      const w = waiting.current;
      // On what is stored by then: the value holds the person's named views beside this change.
      const lay = (acts: readonly Act[]) => store((is) => packedState(acts.reduce((now, act) => act(now), stateOf(is, page)), page) as PrefValue as Record<string, never>);
      let good = true;
      if (!ready.current && !w.busy) {
        // Not read yet: the store itself keeps them in turn, and takes them along to another company.
        w.early += 1;
        w.last = lay([how]);
        good = await w.last;
        w.early -= 1;
        // Only one still on its way has a say in what follows it.
        if (w.early === 0 && !w.busy) w.last = true;
        if (w.early > 0 || w.busy) return;
      } else {
        w.next.push(how);
        if (w.busy) return;
        w.busy = true;
        good = await w.last;
        if (!good) w.next = [];
        while (w.next.length > 0) {
          const acts = w.next;
          w.next = [];
          good = await lay(acts);
          if (!good) w.next = [];
        }
        w.busy = false;
        w.last = true;
      }
      if (!alive.current) return;
      setMine(null);
      if (!good) {
        steps.current = steps.current.filter((s) => typeof s === 'function');
        refused.current();
      }
    },
    [store, page],
  );
  const show = useCallback(
    (how: Act) => {
      const next = how(latest.current);
      latest.current = next;
      setMine(next);
      void write(how);
    },
    [write],
  );

  const undoing = useRef(() => undefined as void);
  const { say, hush, line } = useUndo({ canUndo: () => steps.current.length > 0, undo: () => undoing.current() });
  refused.current = () => say(t('arrange.refused'));
  undoing.current = () => {
    const last = steps.current.pop();
    if (last === undefined) return;
    if (typeof last === 'function') {
      void last().then((done) => {
        if (done && alive.current) say(t('arrange.undone'), true);
      });
      return;
    }
    show(() => last.state);
    hush();
  };

  const same = (a: WorkspaceState, b: WorkspaceState): boolean => JSON.stringify(packedState(a, page)) === JSON.stringify(packedState(b, page));
  const act = (how: Act): boolean => {
    const was = latest.current;
    if (same(how(was), was)) return false;
    const before: Before = { state: was };
    steps.current = [...steps.current.slice(1 - STEPS), before];
    show((now) => {
      before.state = now;
      return how(now);
    });
    // A line that still stands offers the way back of the step before: it goes, or its button would take back this one.
    hush();
    return true;
  };
  const change = (how: (now: Arrangement) => Arrangement): boolean => act((now) => arranged(now, page, how));

  return {
    now: arrangementNow(state, page),
    view: state.cur,
    views: viewsNow(state),
    changed: !isStart(state, page),
    line,
    say,
    setBoxes: (next) => {
      const drawn = arrangementNow(latest.current, page).boxes;
      const alike = (a: Box | undefined, b: Box | undefined) => JSON.stringify(a) === JSON.stringify(b);
      const moved = next.filter((n) => !alike(n, drawn.find((b) => b.id === n.id)));
      void change(
        (a) => {
          // The board may draw fewer boxes than are stored (one a person may not see): those stay as they are.
          const boxes = a.boxes.map((b) => moved.find((n) => n.id === b.id) ?? b);
          // Laid on another board than the one drawn (not read yet at the drag), no box may come to lie on another.
          return { ...a, boxes: a.boxes.every((b) => alike(b, drawn.find((d) => d.id === b.id))) ? boxes : settle(boxes) };
        },
      );
    },
    showBox: (id, on) =>
      void change(
        (a) => {
          const start = page.boxes.find((b) => b.id === id);
          if (start === undefined) return a;
          // Back at the foot of the board, in the size it starts with; settled so it never lies on another.
          const foot = Math.max(0, ...a.boxes.filter((b) => !b.off).map((b) => b.y + b.h));
          return { ...a, boxes: settle(a.boxes.map((b) => (b.id !== id ? b : on ? { ...startBox(start), y: foot } : { ...b, off: true }))) };
        },
      ),
    pin: (id, on) => void change((a) => ({ ...a, fields: pinned(a.fields, id, on) })),
    placeField: (id, before) => void change((a) => ({ ...a, fields: placedField(a.fields, id, before) })),
    stepField: (id, by) =>
      void change((a) => {
        const at = a.fields.indexOf(id);
        const to = at + by;
        if (at < 0 || to < 0 || to >= a.fields.length) return a;
        return { ...a, fields: placedField(a.fields, id, by < 0 ? a.fields[to]! : (a.fields[to + 1] ?? null)) };
      }),
    moveTab: (id, by) => void change((a) => ({ ...a, tabs: movedTab(a.tabs, page, id, by) })),
    showTab: (id, on) =>
      void change((a) => {
        if (id === page.fixedTab || (!on && tabsOf(a.tabs, page).shown.length <= 1)) return a;
        return { ...a, tabs: { ...a.tabs, hidden: on ? a.tabs.hidden.filter((k) => k !== id) : [...a.tabs.hidden, id] } };
      }),
    resetTabs: () => void change((a) => ({ ...a, tabs: { order: [], hidden: [] } })),
    // Opening a view changes nothing in it, so it is no step of its own; the way back restores the view a change was made in.
    openView: (id) => {
      if (same(openView(latest.current, id), latest.current)) return;
      hush();
      const there = viewMeant(latest.current, id);
      show((now) => openView(now, there(now)));
    },
    keepView: (name) => {
      const was = latest.current;
      const next = keepView(was, page, name);
      if (next === was) {
        say(t('arrange.views.full', { count: MAX_VIEWS }));
        return false;
      }
      act((now) => keepView(now, page, name));
      return true;
    },
    removeView: (id) => {
      const there = viewMeant(latest.current, id);
      if (id !== START) act((now) => (there(now) === START ? now : removeView(now, there(now))));
    },
    reset: () => void change(() => startOf(page)),
    undo: () => undoing.current(),
    canUndo: () => steps.current.length > 0 && typeof steps.current[steps.current.length - 1] !== 'function',
    did: (words, back) => {
      steps.current = [...steps.current.slice(1 - STEPS), back];
      say(words, true);
      return () => {
        if (!steps.current.includes(back)) return;
        steps.current = steps.current.filter((s) => s !== back);
        hush();
      };
    },
    forget: useCallback(() => {
      if (!steps.current.some((s) => typeof s === 'function')) return;
      steps.current = steps.current.filter((s) => typeof s !== 'function');
      hush();
    }, [hush]),
  };
}
