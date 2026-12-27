/**
 * THE AGENT OF EVERY PAGE (owner's picks of 24.12.2026, round 2412-3: «Panel at the edge», «One line on top», «All in the agent»).
 *
 * One store for the whole frame. A page tells it three things, each by mounting something and by nothing else:
 *   - what the agent SEES: the page (`SurfaceHeader`), the opened record, the marked rows (`useAgentSees`);
 *   - what the page EXPLAINS: its help and its marked terms, which are fixed guidance entries (`SurfaceHelp`, `ConceptTerm`),
 *     hand their entry over instead of drawing a mark (`useExplain`); every (i) and (?) a page writes itself stays on the page;
 *   - what TILL can ANSWER from its own figures about the record (`useAgentSource`, the item page's closed list).
 *
 * RIGHTS. Nothing here reads the book. An explanation is a guidance entry by key, the same for everybody; a source answers
 * through a verb of its own, which the engine closes by right. So the panel can never say more than the page may show.
 *
 * Outside an `AgentProvider` (a component test that mounts one control) every hook does nothing, and the marks stay on the page.
 */
import { createContext, createElement, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';

import type { Err } from '../../lib/client';
import { usePref } from '../../lib/prefs';

/** A row of an answer: a label with its figure, or a heading over the rows that follow. One that names a record leads to it, as a whole. */
export interface AnswerRow {
  label: string;
  value?: string;
  note?: string;
  heading?: true;
  to?: string;
  /** The sum of the rows above: bold, under a line. */
  total?: true;
}

/** `door`: the way to where the figures stand, asked each time the answer is drawn; null once one is there. */
/** `node`: what the page draws under the rows of its answer (a proposal to take or leave); the rows may be empty then. */
export type AgentAnswer = { ok: true; rows: AnswerRow[]; node?: ReactNode; door?: () => { label: string; go: () => void } | null } | { ok: false; error: Err };

/** What TILL answers itself about the record on the page. */
export interface AgentSource {
  /**
   * The questions that can be asked now, in the order the search lists them. `heard`: other words the search finds it by;
   * `ofRow`: it is about the opened row or figure and goes when that is taken off the line on top.
   */
  questions: readonly { id: string; label: string; heard?: string; ofRow?: true }[];
  /** Which of them stand as suggestions, best first. */
  suggested: readonly string[];
  /** `input`: what `read` took out of a typed sentence, passed on as it is. */
  answer: (id: string, input?: Readonly<Record<string, unknown>>) => Promise<AgentAnswer>;
  /**
   * A sentence the page understands TO THE LAST WORD is a known question with what it names (a unit, a quantity, a day); anything
   * else is null and goes to the person's agent on Enter, as picked (round 2412-3). Asked only where the person left
   * `agent.read_sentences` on, and only after the suggested questions did not match word for word.
   */
  read?: (typed: string) => { id: string; input?: Readonly<Record<string, unknown>> } | null;
}

/** A text of the page that used to stand behind an (i), a (?) or a marked term. */
export interface Explanation {
  /** `page`: what the page shows; `term`: a word. */
  kind: 'page' | 'term';
  /** Where it stands among the questions of the page: 0 before the page's own «Was zeigt diese Seite?» (1), 2 after it, terms last. */
  rank?: 0 | 1 | 2;
  /** The question it answers, as the panel lists it. */
  question: string;
  body: ReactNode;
  /** It says something of this record or this moment (a name, a number of days): the panel shows it as the page says it now, or not at all. */
  ofNow?: true;
  /** An example in fixed type under the text. */
  example?: string;
  /** Statutory citations, listed under the text. */
  articles?: readonly string[];
  /** Related terms of the corpus: each is a question of its own. */
  seeAlso?: readonly { key: string; term: string }[];
  learnMore?: { href: string; label: string };
}

/** `row`: the opened row of a table. It is the record of a list page; on a record's own page the record stays the record. */
export type SeenKind = 'record' | 'marks' | 'row';

interface Seen {
  label: string;
  /** Its id, or its name where the page gave none. */
  is: string;
}

type Listener = () => void;

export class AgentStore {
  private listeners = new Set<Listener>();
  private version = 0;
  readonly handedTexts = new Map<string, Explanation>();
  /** The label, and WHICH record or row it is: two of them may carry the same name. */
  readonly seen = new Map<SeenKind, Map<string, Seen>>([
    ['record', new Map()],
    ['marks', new Map()],
    ['row', new Map()],
  ]);
  readonly pages = new Map<string, string>();
  readonly sources = new Map<string, AgentSource>();
  /** The panels of a page that are open: the agent closes them (S8, one panel at a time). */
  readonly pagePanels = new Map<string, () => void>();
  open = false;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  snapshot = (): number => this.version;
  /** Told at once: many marks mounting in one pass still draw the panel once, React gathers them. */
  changed(): void {
    this.version += 1;
    for (const listener of [...this.listeners]) listener();
  }
  /** A question the PAGE asks (a door on a tab): the panel opens and answers it as if it were asked there. */
  /** `at`: the page and the record it was asked on; it is answered there or not at all. */
  asked: { n: number; at: string; id: string; input?: Readonly<Record<string, unknown>>; words?: string } | null = null;
  private askSeq = 0;
  ask(id: string, input?: Readonly<Record<string, unknown>>, words?: string): void {
    this.askSeq += 1;
    this.asked = { n: this.askSeq, at: this.here(), id, ...(input === undefined ? {} : { input }), ...(words === undefined ? {} : { words }) };
    if (this.open) this.changed();
    else this.setOpen(true);
  }
  setOpen(open: boolean): void {
    if (this.open === open) return;
    this.open = open;
    if (open) for (const close of [...this.pagePanels.values()]) close();
    this.changed();
  }
  /** The newest of what was told: the page on top is the one that mounted last. */
  page(): string | null {
    return [...this.pages.values()].at(-1) ?? null;
  }
  private top(kind: SeenKind): Seen | null {
    return [...this.seen.get(kind)!.values()].at(-1) ?? null;
  }
  sees(kind: 'record' | 'marks'): string | null {
    const own = this.top(kind)?.label ?? null;
    return own !== null || kind === 'marks' ? own : (this.top('row')?.label ?? null);
  }
  /** The record the page itself stands on; an opened row or figure of the page is not one. */
  ownRecord(): string | null {
    return this.top('record')?.label ?? null;
  }
  /** Which record that is: its id, or its name where the page gave none. */
  recordIs(): string | null {
    return this.top('record')?.is ?? null;
  }
  /** Which row or figure stands open: its id, or its name. */
  rowIs(): string | null {
    return this.top('row')?.is ?? null;
  }
  /** The place a question is asked on. */
  here(): string {
    return JSON.stringify([this.page(), this.recordIs()]);
  }
  source(): AgentSource | null {
    return [...this.sources.values()].at(-1) ?? null;
  }
}

interface AgentContextValue {
  store: AgentStore;
  /** The button stands in the page heads (`agent.page_button`). */
  button: boolean;
  /** The page help and the marked terms live in the panel (`help.marks` = `agent`), not at the spot. */
  marksInAgent: boolean;
}

const AgentContext = createContext<AgentContextValue | null>(null);

/** `dock` false: no panel is mounted here (the first start, before a company exists), so no button and every mark stays on the page. */
export function AgentProvider({ children, store: given, dock = true }: { children: ReactNode; store?: AgentStore; dock?: boolean }) {
  const [own] = useState(() => new AgentStore());
  const store = given ?? own;
  const [button] = usePref<boolean>('agent.page_button');
  const [marks] = usePref<string>('help.marks');
  const on = button !== false && dock;
  const value = useMemo(() => ({ store, button: on, marksInAgent: on && marks !== 'page' }), [store, on, marks]);
  // Switched off while it stood open: nothing is left at the edge.
  useEffect(() => {
    if (!on) store.setOpen(false);
  }, [on, store]);
  return createElement(AgentContext.Provider, { value }, children);
}

export function useAgentContext(): AgentContextValue | null {
  return useContext(AgentContext);
}

/** The store as it is now; the component draws again when something was told. */
export function useAgentStore(): AgentStore | null {
  const ctx = useContext(AgentContext);
  useSyncExternalStore(ctx?.store.subscribe ?? noSubscribe, ctx?.store.snapshot ?? zero, ctx?.store.snapshot ?? zero);
  return ctx?.store ?? null;
}
const noSubscribe = () => () => undefined;
const zero = () => 0;

/** Whether this page's marks have moved into the panel. False outside a provider: a text is never lost. */
export function useMarksInAgent(): boolean {
  return useContext(AgentContext)?.marksInAgent === true;
}

/** What lies over the page: the agent button is behind it, so a mark in it could not be asked about. */
/** And a panel of the page: the agent takes its place (one panel at a time), so its marks would go with it. `data-marks-stay` is for a place of a page's own that closes when something else is pressed. */
const OVER_THE_PAGE = '[role=dialog], dialog, [aria-modal=true], .drawer, .detail-drawer, [role=menu], [role=listbox], [popover], .wsp-panel, [data-marks-stay]';

/**
 * WHERE ONE MARK STANDS. A mark moves into the panel only where the panel can be reached from it: in the page itself. In a
 * dialog, a drawer, a popover or a menu, and outside the page (the menu at the left), it stays at the spot. The mark puts the
 * `anchor` where it would stand; `moved` is false once that place is one where it has to stay.
 */
export function useMarkMoves(wanted: boolean): { moved: boolean; anchor: RefObject<HTMLSpanElement | null> } {
  const inAgent = useMarksInAgent() && wanted;
  const anchor = useRef<HTMLSpanElement | null>(null);
  const [stays, setStays] = useState(false);
  useLayoutEffect(() => {
    const at = anchor.current;
    if (!inAgent || at === null) return;
    // And only where an agent button stands on this page: a page with a head of its own has none, so its help stays.
    const page = at.closest('main');
    // A button inside a dialog or a drawer is none of the page (a head there loses it one pass later).
    const button = page === null ? [] : [...page.querySelectorAll('.agent-open')].filter((b) => b.closest(OVER_THE_PAGE) === null);
    if (button.length === 0 || at.closest(OVER_THE_PAGE) !== null) setStays(true);
  });
  return { moved: inAgent && !stays, anchor };
}

let ids = 0;
function useKey(): string {
  const key = useRef<string | null>(null);
  if (key.current === null) key.current = `a${(ids += 1)}`;
  return key.current;
}

function useTold<T>(map: (store: AgentStore) => Map<string, T>, value: T | null, same: (a: T, b: T) => boolean): void {
  const ctx = useContext(AgentContext);
  const key = useKey();
  const store = ctx?.store ?? null;
  const held = useRef(value);
  held.current = value;
  // Every pass: the newest words stand in the store, and the panel is told only when what it lists has changed.
  useEffect(() => {
    if (store === null) return;
    const into = map(store);
    const was = into.get(key);
    const now = held.current;
    if (now === null) {
      if (was !== undefined) {
        into.delete(key);
        store.changed();
      }
      return;
    }
    into.set(key, now);
    if (was === undefined || !same(was, now)) store.changed();
  });
  useEffect(
    () => () => {
      if (store !== null && map(store).delete(key)) store.changed();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store, key],
  );
}

const explanationsOf = (store: AgentStore) => store.handedTexts;
const pagesOf = (store: AgentStore) => store.pages;
const sourcesOf = (store: AgentStore) => store.sources;
const recordsOf = (store: AgentStore) => store.seen.get('record')!;
const marksOf = (store: AgentStore) => store.seen.get('marks')!;
const rowsOf = (store: AgentStore) => store.seen.get('row')!;
const sameText = (a: string, b: string) => a === b;
const sameSeen = (a: Seen, b: Seen) => a.label === b.label && a.is === b.is;
/** Words that changed under the same question are told too; a drawn node is new on every pass and says nothing. */
const sameQuestion = (a: Explanation, b: Explanation) => a.question === b.question && a.kind === b.kind && (typeof a.body !== 'string' || a.body === b.body);
const sameSource = (a: AgentSource, b: AgentSource) => a.suggested.join() === b.suggested.join() && a.questions.map((q) => q.id + q.label).join() === b.questions.map((q) => q.id + q.label).join();

/** Hand a text of the page to the panel; null hands nothing. */
export function useExplain(explanation: Explanation | null): void {
  useTold(explanationsOf, explanation, sameQuestion);
}

/** The page one is on, by its title. */
export function useAgentPage(title: string | null): void {
  useTold(pagesOf, title, sameText);
}

/** The opened record or the marked rows, in the words the line on top shows; null while there is none. */
/** `id`: which record or row it is: the answers in the panel go with it, also where the next one has the same name. */
export function useAgentSees(kind: SeenKind, label: string | null, id?: string): void {
  useTold(kind === 'record' ? recordsOf : kind === 'row' ? rowsOf : marksOf, label === null ? null : { label, is: id ?? label }, sameSeen);
}

/** What TILL answers itself about the record. */
export function useAgentSource(source: AgentSource | null): void {
  useTold(sourcesOf, source, sameSource);
}

/** A panel of the page: opening it closes the agent, and the agent closes it. */
export function usePagePanel(open: boolean, close: () => void): void {
  const store = useContext(AgentContext)?.store ?? null;
  const key = useKey();
  const shut = useRef(close);
  shut.current = close;
  useEffect(() => {
    if (store === null || !open) return undefined;
    store.setOpen(false);
    store.pagePanels.set(key, () => shut.current());
    return () => {
      store.pagePanels.delete(key);
    };
  }, [store, key, open]);
}

/** The button's own state: null where no button stands. */
/**
 * For a door of the page («Aufträge 3» on a tab): asks one of the page's own questions in the panel, which opens for it.
 * `words` stand as the person's line; without them the question's own label does. Null where no panel is.
 */
export function useAgentAsk(): ((id: string, input?: Readonly<Record<string, unknown>>, words?: string) => void) | null {
  const ctx = useContext(AgentContext);
  const store = ctx?.store ?? null;
  const ask = useCallback((id: string, input?: Readonly<Record<string, unknown>>, words?: string) => store?.ask(id, input, words), [store]);
  return store === null || ctx === null || !ctx.button ? null : ask;
}

export function useAgentToggle(): { open: boolean; toggle: () => void; close: () => void } | null {
  const ctx = useContext(AgentContext);
  const store = useAgentStore();
  const toggle = useCallback(() => store?.setOpen(!store.open), [store]);
  const close = useCallback(() => store?.setOpen(false), [store]);
  return ctx === null || store === null || !ctx.button ? null : { open: store.open, toggle, close };
}
