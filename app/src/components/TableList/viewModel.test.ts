/**
 * The model of what waits over a view (`viewModel.ts`), without a page: single steps, then thousands of random orders of two
 * windows of mine that share what waits, a colleague and an agent. In every one of them: no accepted save replaces a value its
 * author was not shown or did not say yes to, and nobody's own last state is gone unless they dropped it or the view held it.
 * SYNTHETIC BY CONSTRUCTION.
 */
import { describe, expect, it } from 'vitest';

import { samePrefValue as same } from '../../lib/prefs';
import { allSent, clashes, drop, filterPart, going, isChange, partOf, put, send, shown, take, told, withParts, type Changes, type Kept, type Part, type ViewState } from './viewModel';

const all = () => true;
const KEPT: Kept = { columns: ['name', 'amount'], widths: {}, sort: [], filters: { amount: '<50' } };
const start = (kept = KEPT): ViewState => ({ kept, changes: {} });
const amount = filterPart('amount');
/** Every save of mine has its end, and the view holds this. */
const listed = (s: ViewState, kept: Kept) => told(s, kept, allSent(s.changes));

describe('one step at a time', () => {
  it('a change keeps what it was made from, whatever the view becomes, and both words are offered', () => {
    let s = put(start(), 'columns', ['name', 'place']);
    s = put(s, 'columns', ['name', 'place', 'amount']);
    s = listed(s, { ...KEPT, columns: ['amount', 'name'] });
    expect(s.changes).toEqual({ columns: { is: ['name', 'place', 'amount'], was: ['name', 'amount'] } });
    expect([clashes(s, all), send(s, all, 'one')]).toEqual([['columns'], null]);
    expect(send(take(s, s.kept, all), all, 'one')).toMatchObject({ patch: { columns: ['name', 'place', 'amount'] }, expected: { columns: ['amount', 'name'] } });
    expect(drop(s, all)).toEqual({ kept: s.kept, changes: {} });
    // A further change of mine is no answer to the question.
    expect(clashes(put(s, 'columns', ['place']), all)).toEqual(['columns']);
    // Mine goes over what I was shown, not over what arrived since.
    expect(clashes(take(listed(s, { ...KEPT, columns: ['sku'] }), s.kept, all), all)).toEqual(['columns']);
  });

  it('each filter column is a change of its own, and a save carries the others as the view has them', () => {
    let s = put(start(), filterPart('name'), 'Berg');
    s = listed(s, { ...KEPT, filters: { amount: '>50' } });
    expect(shown(s).filters).toEqual({ amount: '>50', name: 'Berg' });
    expect(send(s, all, 'one')).toMatchObject({ patch: { filters: { amount: '>50', name: 'Berg' } }, expected: { filters: { amount: '>50' } } });
    expect(Object.keys(send(s, all, 'one')?.patch ?? {})).toEqual(['filters']);
  });

  it('refused for one part, the others are as they were', () => {
    const s = send(put(put(start(), 'sort', ['mine']), 'columns', ['name']), all, 'one')!.state;
    expect(clashes(listed(s, { ...KEPT, columns: ['theirs'] }), all)).toEqual(['columns']);
  });

  it('where the view already is what I want there is nothing to ask', () => {
    const sent = send(put(start(), 'columns', ['name']), all, 'one')!.state;
    expect(clashes({ ...sent, kept: { ...KEPT, columns: ['name'] } }, all)).toEqual([]);
    expect(clashes({ ...sent, kept: { ...KEPT, columns: ['theirs'] } }, all)).toEqual(['columns']);
  });

  it('back to how it was is no change, but one while a save may have arrived', () => {
    const changed = put(start(), amount, '<500');
    expect(put(changed, amount, '<50').changes).toEqual({});
    const sent = send(changed, all, 'one')!.state;
    const back = put(sent, amount, '<50');
    expect(shown(back).filters).toEqual({ amount: '<50' });
    const after = listed(back, { ...KEPT, filters: { amount: '<500' } });
    expect(send(after, all, 'one')).toMatchObject({ patch: { filters: { amount: '<50' } }, expected: { filters: { amount: '<500' } } });
    // Sent as well, and the first one had arrived after all: that value is mine, so nobody asks me about it.
    const both = listed(send(back, all, 'two')!.state, { ...KEPT, filters: { amount: '<500' } });
    expect([clashes(both, all), send(both, all, 'one')?.patch]).toEqual([[], { filters: { amount: '<50' } }]);
    // Refused, and the list says that nothing arrived: then it is none.
    expect(listed(back, KEPT).changes).toEqual({});
  });

  it('a filter nobody sees goes into no view, and clearing it does', () => {
    const may = (part: Part, is: unknown) => part !== amount || is === '';
    const s = put(put(start(), amount, '<500'), 'columns', ['name']);
    expect(send(s, may, 'one')?.patch).toEqual({ columns: ['name'] });
    expect(send(s, may, 'one')?.state.changes[amount]).toEqual({ is: '<500', was: '<50' });
    // Nor do I take it over what I was not asked about.
    expect(take(listed(s, { ...KEPT, filters: { amount: '>50' } }), { ...KEPT, filters: { amount: '>50' } }, may).changes[amount]).toEqual({ is: '<500', was: '<50' });
    expect(send(put(s, amount, ''), may, 'one')?.patch).toEqual({ columns: ['name'], filters: {} });
    expect(Object.keys(drop(s, may).changes)).toEqual([amount]);
  });

  it('a width drawn while an answer came is made from what was on screen when the hand began', () => {
    const began = start().kept.widths;
    const s = listed(start(), { ...KEPT, widths: { amount: 300 } });
    expect(clashes(put(s, 'widths', { amount: 90 }, began), all)).toEqual(['widths']);
    expect(clashes(put(s, 'widths', { amount: 90 }), all)).toEqual([]);
  });

  it('the answer to a save speaks of the parts it carried, and of no other save', () => {
    const both = put(send(put(start(), 'sort', ['a']), all, 'one')!.state, 'columns', ['name']);
    const after = told(both, { ...KEPT, columns: ['name'], sort: ['a'] }, ['two'], ['columns']);
    expect(after.changes).toEqual({ sort: { is: ['a'], was: [], sent: { one: ['a'] } } });
    // The same part twice on its way: the first answer leaves the second.
    const twice = send(put(send(put(start(), 'sort', ['a']), all, 'one')!.state, 'sort', ['b']), all, 'two')!.state;
    expect(told(twice, { ...KEPT, sort: ['a'] }, ['one'], ['sort']).changes).toEqual({ sort: { is: ['b'], was: ['a'], sent: { two: ['b'] } } });
  });

  it('knows a change of its own shape', () => {
    const good: [Part, unknown][] = [['columns', { is: ['name'], was: null }], ['widths', { is: {}, was: {} }], ['sort', { is: [], was: [], sent: { one: ['a'] } }], [amount, { is: '', was: '<50' }]];
    const bad: [Part, unknown][] = [['columns', null], ['columns', { is: ['name'] }], ['columns', { is: null, was: [] }], ['widths', { is: [], was: {} }], ['sort', { is: [], was: [], sent: 7 }], [amount, { is: 5, was: '' }], ['colour', { is: 'red', was: 'blue' }]];
    expect([good, bad].map((list) => list.map(([part, c]) => isChange(part, c)))).toEqual([good.map(() => true), bad.map(() => false)]);
  });

  it('an undo starts from what I saved', () => {
    const s = put(start({ ...KEPT, sort: ['theirs'] }), 'sort', [], ['mine']);
    expect(clashes(s, all)).toEqual(['sort']);
  });
});

// --- random orders ------------------------------------------------------------------------------------------

const PARTS: Part[] = ['columns', 'widths', 'sort', filterPart('a'), filterPart('b')];

/** mulberry32: the same seed, the same walk. */
function dice(seed: number) {
  let a = seed;
  const next = (): number => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { chance: (p: number) => next() < p, one: <T,>(of: readonly T[]): T => of[Math.floor(next() * of.length)] as T };
}

interface Call {
  save: string;
  patch: Partial<Kept>;
  expected: Partial<Kept>;
  went: Changes;
  answer: 'none' | 'ok' | 'changed' | 'refused';
  view: Kept;
}
/** One person: what waits is one entry, whatever window it was made in. */
interface Person {
  name: string;
  changes: Changes;
  /** Every value a page of theirs showed, or they made, or said yes to, per part. */
  seen: Map<Part, unknown[]>;
  /** What they last made of a part, and how far the engine's history was then. */
  last: Map<Part, { value: unknown; from: number }>;
  /** Goes up with everything a window of theirs writes. */
  writes: number;
}
interface Window {
  who: Person;
  /** What this window knows of the view. */
  kept: Kept;
  hidden: Set<Part>;
  call: Call | null;
  /** Saves of this window that have their end, and it does not know which. */
  over: string[];
  /** A list asked for: what the engine held, and how much was written then. */
  list: { view: Kept; at: number } | null;
  /** A width being drawn: not said to anybody, and over whatever the view brings. */
  draft: { part: Part; value: unknown; was: unknown } | null;
  went: Changes[];
}

function walk(seed: number, steps: number): { saves: number; asked: number; drafts: number; crossed: number } {
  const { chance, one } = dice(seed);
  let n = 0;
  const fresh = (part: Part): unknown => {
    n += 1;
    return part === 'widths' ? { a: n } : part.startsWith('filter:') ? `>${n}` : [`v${n}`];
  };
  let engine: Kept = { columns: ['v'], widths: {}, sort: [], filters: { a: '1' } };
  const history: Kept[] = [engine];
  const write = (next: Kept) => {
    engine = next;
    history.push(next);
  };
  const person = (name: string): Person => ({ name, changes: {}, seen: new Map(), last: new Map(), writes: 0 });
  const window = (who: Person): Window => ({ who, kept: engine, hidden: new Set(), call: null, over: [], list: null, draft: null, went: [] });
  const me = person('me');
  const windows = [window(me), window(me), window(person('colleague'))];
  const may = (w: Window) => (part: Part, is: unknown) => !w.hidden.has(part) || is === '';
  const see = (who: Person, part: Part, value: unknown) => who.seen.set(part, [...(who.seen.get(part) ?? []), value]);
  const count = { saves: 0, asked: 0, drafts: 0, crossed: 0 };
  const why = (who: Person, part: Part, words: string) => `seed ${seed}, ${who.name}, ${part}: ${words}`;
  const state = (w: Window): ViewState => ({ kept: w.kept, changes: w.who.changes });
  const move = (w: Window, next: ViewState) => {
    w.kept = next.kept;
    w.who.changes = next.changes;
    w.who.writes += 1;
  };

  /** What the pages show after a step, and that nothing of a person's left them on its own. */
  const look = () => {
    for (const w of windows) {
      // The view's own value is on screen only where nothing of the person's lies over it.
      for (const part of PARTS) if (w.who.changes[part] === undefined && w.draft?.part !== part) see(w.who, part, partOf(w.kept, part));
      // What is on its way to the engine is forgotten by no window, or what was put back meanwhile is lost when it arrives.
      if (w.call?.answer === 'none') for (const part of Object.keys(w.call.went)) expect(w.who.changes[part]?.sent, why(w.who, part, 'a save on its way is forgotten')).toBeDefined();
      for (const [part, mine] of [...w.who.last]) {
        const change = w.who.changes[part];
        if (change !== undefined) expect(same(change.is, mine.value), why(w.who, part, 'the page shows something else than was made')).toBe(true);
        else {
          expect(history.slice(mine.from).some((k) => same(partOf(k, part), mine.value)), why(w.who, part, 'the last state is gone without a word')).toBe(true);
          w.who.last.delete(part);
        }
      }
    }
  };
  const make = (w: Window, part: Part, value: unknown, was?: unknown) => {
    const waits = w.who.changes[part]?.sent !== undefined;
    move(w, put(state(w), part, value, was));
    see(w.who, part, value);
    // Back to what the page shows as the view's, with nothing on its way, is no change of mine.
    if (!waits && same(value, partOf(w.kept, part))) w.who.last.delete(part);
    else w.who.last.set(part, { value, from: history.length - 1 });
  };
  /** The engine's own rule (`expectedProblem` in views.ts), and the check that matters: whose value goes? */
  const arrive = (w: Window, call: Call) => {
    if (chance(0.1)) {
      call.answer = 'refused';
      return;
    }
    const keys = Object.keys(call.patch) as (keyof Kept)[];
    const moved = keys.some((k) => !same(engine[k], call.expected[k]) && !same(engine[k], call.patch[k]));
    call.answer = moved ? 'changed' : 'ok';
    if (!moved) {
      const next = { ...engine, ...call.patch };
      for (const part of PARTS) {
        const theirs = partOf(engine, part);
        if (same(theirs, partOf(next, part))) continue;
        expect(call.went[part], why(w.who, part, 'a save changed a part it was not about')).toBeDefined();
        expect((w.who.seen.get(part) ?? []).some((v) => same(v, theirs)), why(w.who, part, `${JSON.stringify(theirs)} was written over and never shown`)).toBe(true);
      }
      write(next);
      count.saves += 1;
    }
    call.view = engine;
  };
  /** The answer to a save: the view held what I made last, also where it was changed again before I heard it. */
  const hear = (w: Window, view: Kept, call: Call) => {
    const parts = Object.keys(call.went);
    move(w, told(state(w), view, [call.save], parts));
    for (const [part, { value }] of [...w.who.last]) if (parts.includes(part) && w.who.changes[part] === undefined && same(partOf(view, part), value)) w.who.last.delete(part);
  };
  const answer = (w: Window, call: Call) => {
    w.call = null;
    if (windows.some((o) => o !== w && o.who === w.who && o.call !== null)) count.crossed += 1;
    // Lost, or refused without the view: the window knows nothing until it reads.
    if (call.answer === 'none' || call.answer === 'refused' || chance(0.15)) {
      w.over.push(call.save);
      return;
    }
    hear(w, call.view, call);
  };
  /** The list is here. One that is older than what was written since is asked for again. */
  const read = (w: Window) => {
    if (w.call !== null || w.list === null) return;
    const view = w.list.at === w.who.writes ? w.list.view : engine;
    w.list = null;
    const { over } = w;
    w.over = [];
    move(w, told(state(w), view, over));
    if (clashes(state(w), all).length > 0) count.asked += 1;
  };
  const ask = (w: Window) => (w.list = { view: engine, at: w.who.writes });
  const save = (w: Window) => {
    const name = `s${(n += 1)}`;
    const out = w.call === null ? send(state(w), may(w), name) : null;
    if (out === null) return;
    move(w, out.state);
    w.went.push(out.went);
    w.call = { save: name, patch: out.patch, expected: out.expected, went: out.went, answer: 'none', view: engine };
  };
  /** The person says that theirs goes over what they are asked about. */
  const yes = (w: Window, which: (part: Part, is: unknown) => boolean) => {
    for (const part of clashes(state(w), which)) see(w.who, part, partOf(w.kept, part));
    move(w, take(state(w), w.kept, which));
  };
  const rest = (w: Window) => {
    if (w.draft === null) return;
    const { part, value, was } = w.draft;
    w.draft = null;
    make(w, part, value, was);
  };

  look();
  for (let i = 0; i < steps; i += 1) {
    const w = one(windows);
    const part = one(PARTS);
    const step = one(['make', 'make', 'back', 'draw', 'draw', 'save', 'save', 'save', 'arrive', 'arrive', 'answer', 'answer', 'ask', 'read', 'open', 'take', 'drop', 'hide', 'undo', 'agent'] as const);
    // What the hand is drawing is moved by nothing else in this window.
    const free = (of: Part) => w.draft?.part !== of;
    if (step === 'make') free(part) && make(w, part, fresh(part));
    else if (step === 'back') free(part) && make(w, part, w.who.changes[part]?.was ?? partOf(w.kept, part));
    else if (step === 'draw') {
      // The hand begins, or it rests: what came in between was not on screen.
      if (w.draft !== null) rest(w);
      else {
        w.draft = { part, value: fresh(part), was: partOf(shown(state(w)), part) };
        count.drafts += 1;
      }
    } else if (step === 'save') save(w);
    else if (step === 'arrive') {
      if (w.call?.answer === 'none') arrive(w, w.call);
    } else if (step === 'answer') {
      // A request that never arrived is lost too.
      if (w.call !== null) answer(w, w.call);
    } else if (step === 'ask') ask(w);
    else if (step === 'read') read(w);
    else if (step === 'open') {
      // Closed and opened again, beside the other one. What any window sent was with the engine before this one asks.
      for (const o of windows) if (o.who === w.who && o.call?.answer === 'none' && (o !== w || chance(0.5))) arrive(o, o.call);
      Object.assign(w, window(w.who), { over: allSent(JSON.parse(JSON.stringify(w.who.changes)) as Changes) });
      ask(w);
      read(w);
    } else if (step === 'take') {
      yes(w, may(w));
      save(w);
    } else if (step === 'drop') {
      for (const p of going(state(w), may(w))) make(w, p, partOf(w.kept, p));
    } else if (step === 'hide') {
      if (!w.hidden.delete(part) && part.startsWith('filter:')) w.hidden.add(part);
    } else if (step === 'undo') {
      for (const [p, { is, was }] of Object.entries(w.went.pop() ?? {})) if (w.who.changes[p] === undefined && free(p)) make(w, p, was, is);
    } else {
      // An agent that names no `expected` changes the view as it finds it.
      write(withParts(engine, [[part, fresh(part)]]));
    }
    look();
  }

  // The hand rests: one window after the other says its last word, and the view holds it.
  for (const w of windows) {
    rest(w);
    w.hidden.clear();
    for (const o of windows) if (o.who === w.who && o.call !== null) answer(o, o.call);
    for (const o of windows) if (o.who === w.who) (ask(o), read(o));
    look();
    const last = shown(state(w));
    yes(w, all);
    save(w);
    if (w.call !== null) {
      const call = w.call as Call;
      for (let i = 0; i < 50 && call.answer !== 'ok'; i += 1) arrive(w, call);
      w.call = null;
      hear(w, engine, call);
    }
    expect(w.who.changes, `seed ${seed}: ${w.who.name} still waits`).toEqual({});
    expect(same(engine, last), `seed ${seed}: the view is not what ${w.who.name} had on screen`).toBe(true);
  }
  return count;
}

describe('two windows of one person, a colleague and an agent, in any order', () => {
  it('nothing is written over that its author was not shown, and nobody loses a last state', () => {
    const sum = { saves: 0, asked: 0, drafts: 0, crossed: 0 };
    for (let seed = 1; seed <= 4000; seed += 1) for (const [what, times] of Object.entries(walk(seed, 100))) sum[what as keyof typeof sum] += times;
    // The walks do reach what they are about.
    expect(sum.saves).toBeGreaterThan(10000);
    expect(sum.asked).toBeGreaterThan(1000);
    expect(sum.drafts).toBeGreaterThan(5000);
    expect(sum.crossed).toBeGreaterThan(1000);
  });
});
