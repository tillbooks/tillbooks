/**
 * A kept entry against the engine's door (`claimIdempotencyArgs`): the same arguments replay, others conflict, a refusal
 * writes nothing or is remembered under its key, and an answer can get lost before or after the booking.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { KeptWindow, saveEnd, type KeptEntry, type SaveEnd } from './keptEntry';
import { keptName, readKept } from './keptStore';
import { memoryStorage } from './test-support';

const NAME = keptName('user_a', 'ws_1', 'demo');

/** The books, and what the engine remembers of a key. */
class Door {
  readonly booked: { key: string; args: string }[] = [];
  /** Kept by the second verb, under `<key>:draft`. */
  readonly drafts: { key: string; args: string }[] = [];
  private readonly spent = new Map<string, { args: string; end: 'stored' | 'refused' }>();
  post(key: string, args: string, verdict: 'book' | 'refuse' | 'refuse and remember'): SaveEnd {
    const before = this.spent.get(key);
    if (before !== undefined) return before.args === args ? before.end : 'known';
    if (verdict === 'refuse') return 'refused';
    const end = verdict === 'book' ? 'stored' : 'refused';
    this.spent.set(key, { args, end });
    const [entry = '', as] = key.split(':');
    if (end === 'stored') (as === undefined ? this.booked : this.drafts).push({ key: entry, args });
    return end;
  }
  has(key: string): boolean {
    return this.booked.some((b) => b.key === key);
  }
}

beforeEach(() => {
  Object.defineProperty(window, 'sessionStorage', { value: memoryStorage(), configurable: true, writable: true });
});

/** A seeded draw, so a red sequence can be run again. */
function drawer(seed: number): (n: number) => number {
  let s = seed + 0x6d2b79f5;
  return (n) => {
    s = Math.imul(s ^ (s >>> 15), 1 | s);
    s ^= s + Math.imul(s ^ (s >>> 7), 61 | s);
    return ((s ^ (s >>> 14)) >>> 0) % n;
  };
}

/** One tab with the demo form: a text, a day that starts today, and a value the page derives by itself. */
class Tab {
  win = new KeptWindow();
  entry: KeptEntry | null = null;
  text = '';
  day = '';
  /** What was let go last, as it stood. */
  gone: string | null = null;
  private leaveScreen: (() => void) | null = null;
  constructor(readonly world: { today: string; derived: string }) {}
  open(): void {
    if (this.entry !== null) return;
    const entry = this.win.entry(NAME, 'browser');
    this.entry = entry;
    const reopen = (): void => {
      this.text = (entry.field('text') as string | undefined) ?? '';
      this.day = (entry.besideOf('day') as string | undefined) ?? this.world.today;
    };
    reopen();
    entry.shows('day', () => this.day);
    this.leaveScreen = entry.attach({ redraw: () => undefined, startOver: () => { this.text = ''; this.day = this.world.today; }, reopen });
  }
  leave(): void {
    this.leaveScreen?.();
    this.entry = null;
  }
  reload(): void {
    this.leave();
    this.win = new KeptWindow();
  }
  type(text: string): void {
    this.text = text;
    this.entry?.type('text', text === '' ? undefined : text);
  }
  args(): string {
    return JSON.stringify([this.text, this.day, this.world.derived]);
  }
}

describe('one entry has one key', () => {
  it('drawn sequences: never two bookings of one entry, never a doubt unsaid, never a typed word lost', () => {
    let bookings = 0;
    let doubts = 0;
    let undone = 0;
    let drafts = 0;
    for (let seed = 0; seed < 30000; seed += 1) {
      window.localStorage.clear();
      window.sessionStorage.clear();
      const draw = drawer(seed);
      const door = new Door();
      const world = { today: 'd1', derived: 'k0' };
      const tabs = [new Tab(world), new Tab(world)];
      const out: { tab: Tab; win: KeptWindow; tell: (end: SaveEnd) => void; end: SaveEnd; key: string; text: string }[] = [];
      const sent = new Set<string>();
      const steps: string[] = [];
      const check = (tab: Tab, person: boolean, act: () => void): void => {
        const { entry, text } = tab;
        const key = entry?.held === true ? entry.idempotencyKey() : null;
        act();
        if (entry === null || tab.entry !== entry || key === null || person) return;
        const now = entry.held ? entry.idempotencyKey() : null;
        const why = `seed ${seed}: ${steps.join(', ')}`;
        if (now === key) return expect(tab.text, why).toBe(text);
        // Another key without the person's word: the act is in the books just as it stood here, or nothing of it is.
        if (tab.text !== text) expect([...door.booked, ...door.drafts].some((b) => b.key === key && (JSON.parse(b.args) as string[])[0] === text), why).toBe(true);
        else expect(door.has(key), why).toBe(false);
      };
      for (let step = 0; step < 14; step += 1) {
        const tab = tabs[draw(4) === 0 ? 1 : 0] as Tab;
        const what = draw(14);
        if (what === 0) { steps.push(`${tabs.indexOf(tab)} leave`); tab.leave(); }
        else if (what === 1) { steps.push(`${tabs.indexOf(tab)} reload`); tab.reload(); }
        else if (what === 2) { steps.push('next day'); world.today = `d${step + 2}`; }
        else if (what === 3) { steps.push('derived'); world.derived = `k${step + 1}`; }
        else if (what <= 6 && out.length > 0) {
          const [save] = out.splice(draw(out.length), 1);
          if (save === undefined) continue;
          const lost = draw(3) === 0;
          steps.push(`${tabs.indexOf(tab)} answer to ${tabs.indexOf(save.tab)} ${save.text} ${lost ? 'lost' : save.end}`);
          // A window that was loaded anew hears nothing of its earlier saves.
          if (save.win === save.tab.win) check(save.tab, false, () => save.tell(lost ? 'lost' : save.end));
        } else {
          tab.open();
          const { entry } = tab;
          if (entry === null) continue;
          if (what === 7) { steps.push(`${tabs.indexOf(tab)} discard`); tab.gone = entry.held ? JSON.stringify([tab.text, tab.day, entry.idempotencyKey()]) : null; check(tab, true, () => entry.discard()); }
          else if (what === 12) {
            if (!entry.canUndo) continue;
            steps.push(`${tabs.indexOf(tab)} undo`);
            entry.undo();
            undone += 1;
            expect(JSON.stringify([tab.text, tab.day, entry.idempotencyKey()]), `seed ${seed}: ${steps.join(', ')}`).toBe(tab.gone);
          }
          else if (what === 8 && entry.doubt !== null) { steps.push(`${tabs.indexOf(tab)} as new`); check(tab, true, () => entry.asNew()); }
          else if (what === 9 || tab.text === '') { const text = `t${draw(3)}`; steps.push(`${tabs.indexOf(tab)} type ${text}`); tab.type(text); }
          else {
            const key = entry.idempotencyKey();
            const args = tab.args();
            const draft = what === 13;
            if (draft && !entry.takes('draft')) continue;
            // A draft of a booked entry would lie there to be booked again.
            if (draft) { drafts += 1; expect(door.has(key), `seed ${seed}: ${steps.join(', ')}, ${tabs.indexOf(tab)} draft`).toBe(false); }
            const sentKey = draft ? `${key}:draft` : key;
            const tell = tab.win.sent(sentKey);
            expect(tell).not.toBeNull();
            const verdict = (['book', 'book', 'refuse', 'refuse and remember'] as const)[draw(4)] as 'book';
            const end = door.post(sentKey, args, verdict);
            steps.push(`${tabs.indexOf(tab)} ${draft ? 'draft' : 'send'} ${tab.text} (${end})`);
            sent.add(`${tabs.indexOf(tab)} ${key}`);
            out.push({ tab, win: tab.win, tell: tell as (e: SaveEnd) => void, end, key, text: tab.text });
          }
        }
        // Whatever stands on a screen and may be in the books says so, unless its answer is still on its way.
        for (const one of tabs) {
          if (one.entry === null || !one.entry.held) continue;
          const key = one.entry.idempotencyKey();
          const waits = out.some((o) => o.key === key && o.win === one.win);
          if (!door.has(key) || waits) continue;
          // The other tab booked it and this one has not asked yet: its next click is a replay or a refusal.
          if (one.entry.doubt === null) expect(sent.has(`${tabs.indexOf(one)} ${key}`), `seed ${seed}: ${steps.join(', ')}`).toBe(false);
          else doubts += 1;
        }
      }
      expect(new Set(door.booked.map((b) => b.key)).size).toBe(door.booked.length);
      bookings += door.booked.length;
    }
    // The draw really reached what it is about.
    expect(bookings).toBeGreaterThan(3000);
    expect(doubts).toBeGreaterThan(1000);
    expect(undone).toBeGreaterThan(200);
    expect(drafts).toBeGreaterThan(500);
  });
});

describe('what an answer means', () => {
  const body = (extra: object): { ok: boolean } => ({ ok: false, ...extra });
  it('only a plain refusal says that nothing was written', () => {
    expect(saveEnd({ status: 200, body: { ok: true } })).toBe('stored');
    expect(saveEnd({ status: 422, body: body({ error: 'period_locked' }) })).toBe('refused');
    expect(saveEnd({ status: 422, body: body({ error: 'idempotency_key_conflict' }) })).toBe('known');
    for (const extra of [{ error: 'transport_error' }, { error: 'store_busy', partial: true }, { error: 'schema_newer_than_runtime', completed: true }])
      expect(saveEnd({ status: 422, body: body(extra) })).toBe('lost');
    expect(saveEnd({ status: 0, body: body({}) })).toBe('lost');
    expect(saveEnd({ status: 503, body: body({}) })).toBe('lost');
  });
});

it('writes the doubt before the save leaves, so a reload in between knows of it', () => {
  const tab = new Tab({ today: 'd1', derived: '' });
  tab.open();
  tab.type('Miete');
  tab.win.sent(tab.entry?.idempotencyKey());
  expect(readKept(NAME)?.state).toBe('open');
});

it('an entry in doubt keeps its place in the storage when another window goes on typing its own', () => {
  const world = { today: 'd1', derived: '' };
  const [a, b] = [new Tab(world), new Tab(world)];
  a.open();
  b.open();
  a.type('Strom');
  b.type('Miete');
  b.win.sent(b.entry?.idempotencyKey())?.('lost');
  a.type('Strom Mai');
  expect(readKept(NAME)).toMatchObject({ state: 'open', fields: { text: 'Miete' } });
});

it('a second verb may take the entry again after its own lost answer, never while the first verb is in doubt', () => {
  const tab = new Tab({ today: 'd1', derived: '' });
  tab.open();
  tab.type('Miete');
  const { entry } = tab;
  if (entry === null) throw new Error('not open');
  expect(entry.offers('draft')).toBe(true);
  tab.win.sent(`${entry.idempotencyKey()}:draft`)?.('lost');
  expect(entry.offers('draft')).toBe(true);
  tab.win.sent(entry.idempotencyKey())?.('lost');
  expect(entry.offers('draft')).toBe(false);
});

describe('letting go and taking back, with the same entry in another tab', () => {
  const two = (): [Tab, Tab] => {
    const world = { today: 'd1', derived: '' };
    const [a, b] = [new Tab(world), new Tab(world)];
    a.open();
    a.type('Miete');
    b.open();
    return [a, b];
  };
  const send = (tab: Tab, end: SaveEnd): void => tab.win.sent(tab.entry?.idempotencyKey())?.(end);

  it('sent there without an answer: the doubt stands in both, also after a reload', () => {
    const [a, b] = two();
    b.entry?.discard();
    send(a, 'lost');
    b.entry?.undo();
    expect(b.entry?.doubt).toBe('open');
    a.reload();
    a.open();
    expect([a.text, a.entry?.doubt]).toEqual(['Miete', 'open']);
  });

  it('booked there and over: what is taken back says that it may be stored', () => {
    const [a, b] = two();
    b.entry?.discard();
    send(a, 'stored');
    b.entry?.undo();
    expect([b.text, b.entry?.doubt, b.entry?.takes('draft')]).toEqual(['Miete', 'open', false]);
  });

  it('untouched there: taken back without any doubt', () => {
    const [, b] = two();
    b.entry?.discard();
    expect(readKept(NAME)).toBeNull();
    expect(JSON.stringify(window.localStorage.getItem(NAME))).not.toContain('Miete');
    b.entry?.undo();
    expect([b.text, b.entry?.doubt, b.entry?.takes('draft')]).toEqual(['Miete', null, true]);
  });
});

it('a setter that changes nothing after letting go makes no doubt', () => {
  const tab = new Tab({ today: 'd1', derived: '' });
  tab.open();
  tab.type('Miete');
  tab.entry?.discard();
  tab.type('');
  tab.entry?.undo();
  expect([tab.text, tab.entry?.doubt, tab.entry?.takes('draft')]).toEqual(['Miete', null, true]);
  tab.entry?.discard();
  tab.type('');
  tab.leave();
  expect(window.localStorage.getItem(NAME)).toBeNull();
});

it('something new, a save or a closed form ends the way back, and nothing of the letting go stays behind', () => {
  const tab = new Tab({ today: 'd1', derived: '' });
  const letGo = (): void => {
    tab.open();
    tab.type('Miete');
    tab.entry?.discard();
    expect(tab.entry?.canUndo).toBe(true);
  };
  letGo();
  tab.type('S');
  tab.type('');
  expect(tab.entry?.canUndo).toBe(false);
  letGo();
  tab.win.sent(tab.entry?.idempotencyKey())?.('stored');
  expect(tab.entry?.canUndo).toBe(false);
  letGo();
  tab.leave();
  expect(window.localStorage.getItem(NAME)).toBeNull();
  tab.open();
  expect(tab.entry?.canUndo).toBe(false);
});

describe('the saves of a change to a stored record', () => {
  const entry = () => new KeptWindow().entry('till-kept:2:p:ws:contacts.edit/k1', 'window');

  it('a value this form once stored stays its own, whatever is stored after it', () => {
    const one = entry();
    one.landed(one.sends({ name: 'X' }, { name: 'A' }).n, true);
    one.landed(one.sends({ email: 'y@probst.example' }, { email: '' }).n, true);
    expect([one.owns('name', 'X'), one.owns('email', 'y@probst.example'), one.owns('name', 'Fremd')]).toEqual([true, true, false]);
  });

  it('the key of a save let go of serves until the books have taken one of them, then there is another', () => {
    const one = entry();
    const { key } = one.sends({ name: 'X' }, { name: 'A' });
    one.discard();
    const next = one.sends({ name: 'Y' }, { name: 'A' });
    expect(next.key).toBe(key);
    one.landed(next.n, true);
    expect(one.sends({ name: 'Z' }, { name: 'Y' }).key).not.toBe(key);
  });

  it('a value found in the books settles a save only when no open save replaces just that value', () => {
    const one = entry();
    one.sends({ name: 'X' }, { name: 'A' });
    one.sends({ name: 'A' }, { name: 'A' });
    expect([one.seen('name', 'A'), one.opens('name')]).toEqual([false, true]);
    expect([one.seen('name', 'X'), one.opens('name')]).toEqual([true, false]);
  });

  it('stored when its form is gone: the books are unread, for the next form too; stored for its own form: they are known', () => {
    const one = entry();
    one.landed(one.sends({ name: 'X' }, { name: 'A' }).n, true);
    expect(one.isUnread).toBe(false);
    one.landed(one.sends({ name: 'Y' }, { name: 'X' }).n, false);
    expect(one.isUnread).toBe(true);
    one.reads().known();
    expect(one.isUnread).toBe(false);
  });

  it('a reading knows nothing of what was let go of after it began', () => {
    const one = entry();
    one.sends({ name: 'X' }, { name: 'A' });
    one.discard();
    const { known } = one.reads();
    one.sends({ name: 'Y' }, { name: 'A' });
    one.discard();
    known();
    expect(one.isUnread).toBe(true);
    one.reads().known();
    expect(one.isUnread).toBe(false);
  });

  it('typed back to its start while the books are unread, a field stays typed; an untouched one is not', () => {
    const one = entry();
    one.landed(one.sends({ name: 'X' }, { name: 'A' }).n, false);
    one.type('name', 'B');
    expect([one.sticks('name'), one.sticks('email')]).toEqual([true, false]);
    one.reads().known();
    expect(one.sticks('name')).toBe(false);
  });

  it('emptied out of the storage under a form that still shows it, an entry keeps what was typed', () => {
    const one = entry();
    one.attach({ redraw: () => undefined, startOver: () => undefined });
    one.type('name', 'X');
    const { n } = one.sends({ name: 'X' }, { name: 'A' });
    window.sessionStorage.clear();
    one.wasRefused(n, false);
    expect(one.field('name')).toBe('X');
  });

  it('a form that begins knows nothing, until a reading that began after it', () => {
    const one = entry();
    expect(one.isUnread).toBe(false);
    const before = one.reads();
    one.begins();
    expect(before.counts()).toBe(false);
    before.known();
    expect(one.isUnread).toBe(true);
    const after = one.reads();
    expect(after.counts()).toBe(true);
    after.known();
    expect(one.isUnread).toBe(false);
  });

  it('found in the books, a save may still be on its way: the next one goes out under its key', () => {
    const one = entry();
    const { key } = one.sends({ name: 'X' }, { name: 'A' });
    one.seen('name', 'X');
    expect([one.isOpen, one.sends({ name: 'B' }, { name: 'X' }).key]).toEqual([false, key]);
  });

  it('no two sends are the same: each has its number, also after a reload of the window', () => {
    const one = entry();
    const sent = [one.sends({ name: 'X' }, { name: 'A' }), one.sends({ name: 'X' }, { name: 'A' }), entry().sends({ name: 'X' }, { name: 'A' })];
    expect(sent.map(({ n }) => n)).toEqual([1, 2, 3]);
    expect(new Set(sent.map(({ key }) => key)).size).toBe(1);
  });

  it('a save let go of is waited for, but not for ever; an open one is not waited for', async () => {
    const one = entry();
    const never = new Promise(() => undefined);
    const { n } = one.sends({ name: 'X' }, { name: 'A' });
    void one.flies(never);
    let since = Date.now();
    await one.quiet(200);
    expect(Date.now() - since).toBeLessThan(100);
    one.discard();
    since = Date.now();
    await one.quiet(200);
    expect(Date.now() - since).toBeGreaterThan(150);
    // It ends after all: only a plain refusal says that it is not in the books.
    const landed = vi.fn();
    one.attach({ redraw: () => undefined, startOver: () => undefined, landed });
    one.reads().known();
    expect([one.isPast(n, 'refused'), one.isUnread]).toEqual([true, false]);
    expect([one.isPast(n, 'stored'), one.isUnread, landed.mock.calls.length]).toEqual([true, true, 1]);
  });
});
