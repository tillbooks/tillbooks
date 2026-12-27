/**
 * The desk against a MODEL BOOK (the store paper, «Tests»): random sequences of what a person does and what the book
 * answers, in any order the transport allows, with lost answers, refusals, failed reads, old answers given again and a
 * second writer. The invariants I1 to I9 of the paper are asserted after every step, I7 after a drain.
 */
import { describe, expect, it } from 'vitest';
import { sharesOn, type Share, type ShareSet, type SharesAnswer } from './costCenterShares';
import { alive, amountsShown, bookShares, busyAsset, newDesk, normal, shut, step, type Book, type Desk, type Event, type Send } from './shareDesk';

const DAYS = ['2027-01-01', '2027-02-01', '2027-03-01'];
const OWN: Record<string, string | null> = { A: 'X', B: null };
const sh = (...pairs: [string, number][]): Share[] => pairs.map(([costCenterId, bp]) => ({ costCenterId, bp }));
const CONTENTS: Share[][] = [sh(['X', 10000]), sh(['X', 6000], ['Y', 4000]), sh(['X', 5000], ['Y', 3000], ['Z', 2000]), sh(['Y', 10000]), sh(['Z', 7000], ['Y', 3000])];
const amt = (day: string, shares: readonly Share[]): string => `${day}#${normal(shares)}`;

class Model {
  sets: Record<string, { day: string; shares: Share[] }[]> = { A: [], B: [] };
  keys = new Map<string, 'ok' | 'refused'>();
  writes = 0;
  at(asset: string, day: string): Share[] {
    let hit: { day: string; shares: Share[] } | null = null;
    for (const s of this.sets[asset]!) if (s.day <= day && (hit === null || s.day >= hit.day)) hit = s;
    return hit === null ? [{ costCenterId: OWN[asset] ?? null, bp: 10000 }] : hit.shares;
  }
  list(asset: string): SharesAnswer {
    const all = this.sets[asset]!;
    const sets: ShareSet[] = all.map((s, i) => ({ setId: `${asset}${i}`, validFrom: s.day, validUntil: null, replaced: all.slice(i + 1).some((o) => o.day === s.day), inForce: false, shares: s.shares, setBy: null, setAt: null }));
    return { used: true, monthRule: 'by_days', sets: sets.reverse(), own: OWN[asset] ?? null };
  }
  write(asset: string, day: string, shares: Share[]): void {
    this.sets[asset]!.push({ day, shares });
    this.writes += 1;
  }
  books(kind: string, asset: string | null, day: string): Record<string, Book> {
    if (kind === 'editor' && asset !== null) return { [asset]: { kind: 'list', answer: this.list(asset) } };
    return Object.fromEntries(['A', 'B'].map((a) => [a, { kind: 'row', shares: this.at(a, day), row: amt(day, this.at(a, day)), own: OWN[a] ?? null } as Book]));
  }
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

interface Expect {
  asset: string;
  day: string;
  content: string;
  undo: boolean;
  used: boolean;
  /** Ended without a write, in a way the paper allows. */
  ended?: boolean;
  view: string;
}

class Run {
  desk: Desk = newDesk('desk');
  book = new Model();
  pending: Send[] = [];
  answered: { send: Send; event: Event }[] = [];
  expects: Expect[] = [];
  retried = new Set<string>();
  sentKeys = new Map<string, string>();
  said: Send[] = [];
  dones: Send[] = [];
  needsRead = new Set<string>();
  lastRead = new Map<string, string>();
  lastList = new Map<string, SharesAnswer>();
  log: string[] = [];
  /** The test's own account of what «Rückgängig» may take back: the stores said, newest per asset and day. */
  stores: { id: number; asset: string; day: string }[] = [];
  undone = new Set<number>();
  undoing = new Map<number, number>();
  needList = new Set<string>();
  days = new Map<string, string>();
  /** What the book said at the read just before a store was sent, by act (the paper's A3); then by its record. */
  was: Desk | null = null;
  pre = new Map<number, string>();
  befores = new Map<number, string>();
  /** Views that were opened again: the closed one's new name, and the request number from which the name is the new view's. */
  renames: { name: string; to: string; at: number }[] = [];

  /** The view a request was sent for, under the name it has now. */
  viewOf(s: { view: string; n: number }): string {
    let id = s.view;
    for (const x of this.renames) if (x.name === s.view && s.n < x.at && id === s.view) id = x.to;
    return id;
  }

  apply(event: Event): void {
    this.before(event);
    const was = this.desk;
    const res = step(this.desk, event);
    this.desk = res.desk;
    this.was = was;
    if (event.e === 'open' && was.views[event.view]?.closed === true) {
      // Opened again: the closed view goes on under a name of its own, and the test's account follows it.
      const to = Object.keys(this.desk.views).find((k) => k.startsWith(`${event.view}#`) && was.views[k] === undefined)!;
      expect(to, 'a view opened again is a new view').toBeDefined();
      this.renames.push({ name: event.view, to, at: Number(to.split('#')[1]) });
      for (const x of this.expects) x.view = x.view === event.view ? to : x.view === `day:${event.view}` ? `day:${to}` : x.view;
      const moved = <V,>(m: Map<string, V>, from: string, into: string): void => {
        for (const [k, val] of [...m]) if (k.startsWith(from)) { m.delete(k); m.set(into + k.slice(from.length), val); }
      };
      moved(this.lastRead, `${event.view}|`, `${to}|`);
      moved(this.lastList, `view:${event.view}`, `view:${to}`);
      for (const k of [...this.needsRead]) if (k.startsWith(`${event.view}|`)) { this.needsRead.delete(k); this.needsRead.add(`${to}|${k.slice(event.view.length + 1)}`); }
      this.days.set(to, was.views[event.view]!.day);
      this.days.delete(event.view);
    }
    if (event.e === 'leave' && !event.blocked && !shut(was, event.view, event.asset)) {
      // I7, last clause: a row that was left holds no whole draft that differs from the book, unless it is marked or
      // its act waits.
      const v = this.desk.views[event.view]!;
      const row = v.rows[event.asset]!;
      const shown = bookShares(v, event.asset);
      if (row.content !== null && shown !== null && normal(shown) !== normal(row.content)) expect(row.refused !== null || row.unsaved !== null || busyAsset(this.desk, event.asset), 'I7 a left draft at rest').toBe(true);
    }
    if (event.e === 'type' && shut(was, event.view, event.asset)) {
      // R1: a shut row takes no typing.
      expect(this.desk.views[event.view]?.rows[event.asset]?.draft ?? null, 'R1 shut').toEqual(was.views[event.view]?.rows[event.asset]?.draft ?? null);
    }
    for (const s of res.send) this.sent(s);
    for (const [id, v] of Object.entries(this.desk.views)) {
      // R5: a view that went to another day holds no draft of the old one.
      // (The one a «Ab» choice carries stays on its row until its store ended, C1 with R2.)
      const carried = this.desk.out?.act.kind === 'day+store' && this.desk.out.act.view === id ? this.desk.out.act.asset : null;
      if (this.days.get(id) !== undefined && this.days.get(id) !== v.day) for (const [asset, row] of Object.entries(v.rows)) if (asset !== carried) expect(row.draft, 'R5 drafts').toBeNull();
      this.days.set(id, v.day);
    }
    for (const a of [...this.desk.queue, ...(this.desk.out === null ? [] : [this.desk.out.act])]) if (a.kind === 'undo' && a.record !== null) this.undoing.set(a.id, a.record);
    this.log.push(`${JSON.stringify(event).slice(0, 110)} => out ${this.desk.out === null ? '-' : `${this.desk.out.act.kind}#${this.desk.out.act.id}/${this.desk.out.phase}/${this.desk.out.end}`} q[${this.desk.queue.map((x) => `${x.kind}#${x.id}`).join(',')}] send[${res.send.map((x) => x.t + ('n' in x ? x.n : '')).join(',')}] exp ${this.expects.filter((x) => !x.used).length}`);
    this.check();
  }

  /** The oracle: what this event of the person asks the book to do, read from what the screen shows. */
  before(event: Event): void {
    const d = this.desk;
    if (event.e === 'leave' && !event.blocked) {
      const v = d.views[event.view];
      const row = v?.rows[event.asset];
      if (v === undefined || row === undefined || shut(d, event.view, event.asset) || row.content === null || row.refused !== null || row.unsaved !== null) return;
      const shown = bookShares(v, event.asset);
      if (shown === null || normal(shown) === normal(row.content)) return;
      this.expects.push({ asset: event.asset, day: v.day, content: normal(row.content), undo: false, used: false, view: event.view });
    }
    if (event.e === 'retry') {
      const v = d.views[event.view];
      const row = v?.rows[event.asset];
      if (v === undefined || row === undefined) return;
      if (row.unsaved !== null) this.retried.add(row.unsaved.key);
      else if (row.refused !== null && row.content !== null) this.expects.push({ asset: event.asset, day: v.day, content: normal(row.content), undo: false, used: false, view: event.view });
    }
    if (event.e === 'day') {
      const v = d.views[event.view];
      if (v === undefined || v.kind !== 'editor' || v.asset === null) return;
      const waiting = [...this.expects].reverse().find((x) => !x.used && x.view === `day:${event.view}`);
      // A month takes nothing along and leaves what waits on its own day.
      if (event.carry === false) return;
      const newest = d.queue.filter((a) => a.view === event.view && (a.kind === 'day' || a.kind === 'day+store')).pop();
      if (waiting !== undefined && newest?.kind === 'day+store') {
        waiting.day = event.day;
        return;
      }
      // A store sent again by «Erneut versuchen» that still waits: the new day takes its draft over (R5), as a new act.
      const again = newest?.kind === 'day+store' ? newest : undefined;
      if (again !== undefined && again.content !== null) {
        this.retried.delete(again.key);
        this.expects.push({ asset: v.asset, day: event.day, content: normal(again.content), undo: false, used: false, view: `day:${event.view}` });
        return;
      }
      const row = v.rows[v.asset];
      if (row === undefined || row.draft === null || row.content === null || busyAsset(d, v.asset)) return;
      this.expects.push({ asset: v.asset, day: event.day, content: normal(row.content), undo: false, used: false, view: `day:${event.view}` });
    }
    if (event.e === 'undo') {
      const mine = this.stores.find((x) => x.id === event.record);
      const newest = mine !== undefined && this.stores.filter((x) => x.asset === mine.asset && x.day === mine.day).pop()?.id === mine.id;
      // The module's own word is asked too, so that both accounts are compared.
      expect(alive(d, event.record), 'R6 alive').toBe(newest && !this.undone.has(event.record) && ![...this.undoing.values()].includes(event.record));
      if (!alive(d, event.record)) return;
      const r = d.records.find((x) => x.id === event.record)!;
      // What the undo writes is the test's own account of the book before that store, not the module's record.
      this.expects.push({ asset: r.asset, day: r.day, content: this.befores.get(r.id)!, undo: true, used: false, view: r.view });
    }
  }

  sent(s: Send): void {
    if (s.t === 'say') {
      this.said.push(s);
      // An undo that found another book is over for good.
      if (s.what === 'changed' && s.record !== null) this.undone.add(s.record);
      if (s.what === 'stored' && s.record !== null) {
        const r = this.desk.records.find((x) => x.id === s.record)!;
        this.stores.push({ id: r.id, asset: r.asset, day: r.day });
        // A3: what the record holds as «before» is what the book said at the read just before this store.
        const mine = this.pre.get(this.was!.out!.act.id);
        expect(normal(r.before), 'A3 before').toBe(mine);
        this.befores.set(r.id, mine!);
        // C4: a store that went through leaves no draft on its row.
        expect(this.desk.views[r.view]?.rows[r.asset]?.draft ?? null, 'C4 draft').toBeNull();
      }
      return;
    }
    if (s.t === 'done') {
      this.dones.push(s);
      const record = this.undoing.get(s.act);
      this.undoing.delete(s.act);
      if (s.ok && record !== undefined) {
        this.undone.add(record);
        // C5: the list was read after the undo's write.
        expect(this.needList.has(`desk:${s.act}`), 'C5 list after undo').toBe(false);
      }
      // I8: an undo is said done only when the book took its write.
      if (s.ok && this.book.keys.get(`desk:${s.act}`) !== 'ok') {
        // Its write got no answer: then the list read after it must say the state before the store.
        const mine = this.sentKeys.get(`desk:${s.act}`)!.split('|');
        const list = this.lastList.get(mine[0]!)!;
        expect(normal(sharesOn(list.sets, mine[1]!, list.own ?? null)), 'I8 done').toBe(mine.slice(2).join('|'));
      }
      return;
    }
    if (s.t === 'write') {
      // I2: one write at a time.
      expect(this.pending.filter((p) => p.t === 'write').length, 'I2').toBe(0);
      const again = this.sentKeys.get(s.key);
      if (again !== undefined) {
        // I6: the same key only after «Erneut versuchen», and with the same content.
        expect(this.retried.has(s.key), `I6 ${s.key}`).toBe(true);
        expect(again).toBe(`${s.asset}|${s.day}|${normal(s.shares)}`);
        this.retried.delete(s.key);
      } else {
        // I1: every write is one act of the person, with its asset, day and content.
        const isUndo = this.desk.out?.act.kind === 'undo';
        const hit = this.expects.find((x) => !x.used && x.undo === isUndo && x.asset === s.asset && x.day === s.day && x.content === normal(s.shares));
        expect(hit, `I1: a write nobody asked for ${JSON.stringify(s)} EXPECTS ${JSON.stringify(this.expects.slice(-3))} RETRIED ${[...this.retried].join()}\n${this.log.slice(-25).join('\n')}`).toBeDefined();
        hit!.used = true;
        // One line on the asset's own cost centre gives the shares up, by the book's word and no other.
        expect(s.giveUp, 'giveUp').toBe(s.shares.length === 1 && (s.shares[0]!.costCenterId ?? null) === (OWN[s.asset] ?? null));
        if (!isUndo) {
          // A3: no store is sent before the book was read for it.
          expect(this.pre.has(this.desk.out!.act.id), 'A3 read before the store').toBe(true);
          // S5: a store whose content the view's book already holds is not sent.
          const v = this.desk.views[this.desk.out!.act.view]!;
          const shown = bookShares(v, s.asset);
          if (shown !== null && v.day === s.day) expect(normal(shown), 'S5').not.toBe(normal(s.shares));
        }
        if (hit!.undo) {
          // I8: an undo is sent only against the book its store left.
          const rec = this.desk.records.find((r) => r.id === this.desk.out?.act.record)!;
          const list = this.lastList.get(s.asset)!;
          expect(normal(sharesOn(list.sets, s.day, list.own ?? null)), 'I8 before').toBe(normal(rec.wrote));
        }
        this.sentKeys.set(s.key, `${s.asset}|${s.day}|${normal(s.shares)}`);
      }
    }
    this.pending.push(s);
  }

  /** Answers one request. `how`: ok, refused, lost (the book took it, no answer), dropped (it never arrived), failed (a read). */
  answer(i: number, how: 'ok' | 'refused' | 'lost' | 'dropped' | 'failed'): void {
    const s = this.pending.splice(i, 1)[0]!;
    let event: Event;
    if (s.t === 'write') {
      const seen = this.book.keys.get(s.key);
      let end: 'ok' | 'refused' | 'lost';
      if (seen !== undefined) end = how === 'lost' || how === 'dropped' ? 'lost' : seen;
      else if (how === 'refused') {
        this.book.keys.set(s.key, 'refused');
        end = 'refused';
      } else if (how === 'dropped') end = 'lost';
      else {
        this.book.write(s.asset, s.day, s.shares);
        this.book.keys.set(s.key, 'ok');
        end = how === 'lost' ? 'lost' : 'ok';
      }
      event = { e: 'wrote', n: s.n, end, text: end === 'refused' ? 'nein' : null };
      if (this.desk.out?.act.kind === 'undo') this.needList.add(s.key);
      for (const [id, v] of Object.entries(this.desk.views)) if (!v.closed && (v.kind === 'table' || v.asset === s.asset)) this.needsRead.add(`${id}|${s.asset}`);
    } else if (s.t === 'read') {
      const ok = how !== 'failed';
      const id = this.viewOf(s);
      event = { e: 'read', n: s.n, ok, day: s.day, books: ok ? this.book.books(s.kind, s.asset, s.day) : {} };
      const out = this.desk.out;
      if (ok && out !== null && out.phase === 'pre' && out.n === s.n && out.act.kind !== 'undo' && out.act.asset !== null) this.pre.set(out.act.id, normal(this.book.at(out.act.asset, out.act.day)));
      if (ok) {
        for (const a of s.kind === 'editor' ? [s.asset!] : ['A', 'B']) {
          this.needsRead.delete(`${id}|${a}`);
          if (s.kind === 'table') this.lastRead.set(`${id}|${a}|${s.day}`, normal(this.book.at(a, s.day)));
        }
        if (s.kind === 'editor') this.lastList.set(`view:${id}`, this.book.list(s.asset!));
      }
    } else if (s.t === 'list') {
      const ok = how !== 'failed';
      const answer = ok ? this.book.list(s.asset) : null;
      if (answer !== null) this.lastList.set(s.asset, answer);
      if (this.desk.out?.check === s.n) this.needList.delete(this.desk.out.act.key);
      event = { e: 'listed', n: s.n, ok, answer };
    } else if (s.t === 'amount') {
      const shares = this.book.at(s.asset, s.day);
      event = { e: 'amount', n: s.n, ok: how !== 'failed', shares, amounts: amt(s.day, shares) };
    } else return;
    this.answered.push({ send: s, event });
    this.apply(event);
  }

  check(): void {
    const d = this.desk;
    const tail = (): string => `\n${this.log.slice(-25).join('\n')}`;
    // An act whose content the book came to hold ends without a write (S5): not lost.
    for (const x of this.expects) if (!x.used && !x.undo && normal(this.book.at(x.asset, x.day)) === x.content) x.ended = true;
    // The same when the view's own last answer holds it (a second writer may have changed the book since).
    for (const x of this.expects) {
      const v = d.views[x.view.replace(/^day:/, '')];
      const book = v?.rows[x.asset]?.book ?? null;
      if (x.used || x.undo || v === undefined || book === null) continue;
      const seen = book.kind === 'list' ? sharesOn(book.answer.sets, x.day, book.answer.own ?? null) : v.day === x.day ? book.shares : null;
      if (seen !== null && normal(seen) === x.content) x.ended = true;
    }
    // A refusal or «nicht gespeichert» that stood on the row is an end the person saw.
    for (const x of this.expects) {
      const row = d.views[x.view.replace(/^day:/, '')]?.rows[x.asset];
      if (!x.used && !x.undo && row !== undefined && (row.refused !== null || row.unsaved !== null)) x.ended = true;
    }
    for (const [id, v] of Object.entries(d.views)) {
      if (v.closed) continue;
      for (const [asset, row] of Object.entries(v.rows)) {
        const isShut = shut(d, id, asset);
        // I3: after a write, no row of that asset opens before it was read again.
        if (this.needsRead.has(`${id}|${asset}`)) expect(isShut, `I3 ${id} ${asset}${tail()}`).toBe(true);
        if (row.book === null) expect(isShut, 'R1 unknown is shut').toBe(true);
        const shares = bookShares(v, asset);
        if (!isShut && row.draft === null && shares !== null) {
          // I4: an open row without a draft shows the last answer read for its day.
          const last = v.kind === 'table' ? this.lastRead.get(`${id}|${asset}|${v.day}`) : (() => {
            const list = this.lastList.get(`view:${id}`);
            return list === undefined ? undefined : normal(sharesOn(list.sets, v.day, list.own ?? null));
          })();
          expect(normal(shares), `I4 ${id} ${asset}${tail()}`).toBe(last);
        }
        // I5: CHF only beside the shares of their own answer, on the day on screen.
        const shown = amountsShown(d, id, asset);
        if (shown !== null) {
          expect(shares, 'I5 book').not.toBeNull();
          expect(shown, `I5 ${id} ${asset}${tail()}`).toBe(amt(v.day, shares!));
        }
      }
    }
  }

  drain(): void {
    for (let guard = 0; this.pending.length > 0; guard += 1) {
      expect(guard, 'the desk never comes to rest').toBeLessThan(500);
      this.answer(0, 'ok');
    }
    const d = this.desk;
    const tail = `\n${this.log.slice(-400).join('\n')}`;
    // I7
    expect(d.out, `I7 out${tail}`).toBeNull();
    expect(d.queue, 'I7 queue').toEqual([]);
    for (const [id, v] of Object.entries(d.views)) {
      expect(v.closed, 'I7 no ghost').toBe(false);
      expect(v.dayAsked, `I7 dayAsked ${id}${tail}`).toBeNull();
      // I7: every row whose book is unknown offers to read it again.
      for (const row of Object.values(v.rows)) if (row.book === null) expect(row.failed || v.failed, `I7 unknown row without a way on ${id}${tail}`).toBe(true);
    }
    for (const x of this.expects.filter((e) => !e.used && e.ended !== true)) {
      const held = normal(this.book.at(x.asset, x.day)) === x.content;
      const row = d.views[x.view.replace(/^day:/, '')]?.rows[x.asset];
      const shownBad = row !== undefined && (row.refused !== null || row.unsaved !== null);
      const told = this.said.some((s) => s.t === 'say' && s.asset === x.asset && s.what !== 'stored');
      const gone = x.undo && this.dones.some((s) => s.t === 'done' && !s.ok);
      expect(held || shownBad || told || gone, `I7: an act was lost ${JSON.stringify(x)}${tail}`).toBe(true);
    }
  }
}

function person(run: Run, r: () => number): void {
  const d = run.desk;
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const views = Object.entries(d.views).filter(([, v]) => !v.closed);
  const roll = r();
  if (views.length === 0 || roll < 0.06) {
    // A screen also opens again while its closed self still has an act waiting.
    if (d.views.table === undefined || d.views.table.closed) run.apply({ e: 'open', view: 'table', kind: 'table', asset: null, day: pick(DAYS) });
    else if (d.views.ed === undefined || d.views.ed.closed) run.apply({ e: 'open', view: 'ed', kind: 'editor', asset: 'A', day: pick(DAYS) });
    else if (roll < 0.03) run.apply({ e: 'close', view: pick(['table', 'ed']) });
    return;
  }
  const [id, v] = pick(views);
  const asset = v.kind === 'editor' ? v.asset! : pick(['A', 'B']);
  if (roll < 0.4) {
    const whole = r() < 0.8;
    const content = pick(CONTENTS);
    run.apply({ e: 'type', view: id, asset, draft: whole ? normal(content) : 'half', content: whole ? content : null });
  } else if (roll < 0.66) run.apply({ e: 'leave', view: id, asset, blocked: r() < 0.05 });
  else if (roll < 0.76) run.apply({ e: 'day', view: id, day: pick(DAYS), ...(v.kind === 'editor' && r() < 0.4 ? { carry: false } : {}) });
  else if (roll < 0.84) run.apply({ e: 'retry', view: id, asset });
  else if (roll < 0.88) run.apply({ e: 'reload', view: id });
  else if (d.records.length > 0) run.apply({ e: 'undo', record: pick(d.records).id });
}

function sequence(seed: number, steps: number): Run {
  const r = rng(seed);
  const run = new Run();
  for (let i = 0; i < steps; i += 1) {
    const roll = r();
    if (run.pending.length > 0 && roll < 0.45) {
      const how = r();
      run.answer(Math.floor(r() * run.pending.length), how < 0.7 ? 'ok' : how < 0.8 ? 'refused' : how < 0.87 ? 'lost' : how < 0.92 ? 'dropped' : 'failed');
    } else if (roll < 0.5 && run.answered.length > 0) {
      // An old answer comes again (R4).
      run.apply(run.answered[Math.floor(r() * run.answered.length)]!.event);
    } else if (roll < 0.55) {
      // A second writer.
      const a = r() < 0.5 ? 'A' : 'B';
      run.book.write(a, DAYS[Math.floor(r() * 3)]!, CONTENTS[Math.floor(r() * CONTENTS.length)]!);
      run.book.writes -= 1;
    } else person(run, r);
  }
  run.drain();
  return run;
}

describe('the desk of the cost centre shares against a model book', () => {
  it('holds I1 to I9 over random sequences of acts and answers', () => {
    let writes = 0;
    for (let seed = 1; seed <= 3000; seed += 1) {
      try {
        writes += sequence(seed, 120).book.writes;
      } catch (error) {
        throw new Error(`seed ${seed}: ${(error as Error).message}`);
      }
    }
    // The sequences do store: a desk that never writes would hold every invariant.
    expect(writes).toBeGreaterThan(6000);
  });
});

/** Named cases, driven by hand: what the random run does not single out (check 1 of the rebuild, surviving mutations). */
describe('the desk, case by case', () => {
  const D = '2027-01-01';
  const row = (shares: Share[]): Record<string, Book> => ({ A: { kind: 'row', shares, row: 'r', own: 'X' }, B: { kind: 'row', shares: sh(['Y', 10000]), row: 'r', own: null } });
  class Hand {
    desk = newDesk('desk');
    sends: Send[] = [];
    go(event: Event): Send[] {
      const res = step(this.desk, event);
      this.desk = res.desk;
      this.sends.push(...res.send);
      return res.send;
    }
    last<T extends Send['t']>(t: T): Extract<Send, { t: T }> {
      return [...this.sends].reverse().find((s) => s.t === t) as Extract<Send, { t: T }>;
    }
    /** A table on day D whose book says `shares` for A. */
    table(shares: Share[]): this {
      this.go({ e: 'open', view: 'table', kind: 'table', asset: null, day: D });
      this.go({ e: 'read', n: this.last('read').n, ok: true, day: D, books: row(shares) });
      return this;
    }
    /** A is typed and left; the read before the store answers `book`. */
    store(content: Share[], book: Share[]): Extract<Send, { t: 'write' }> {
      this.go({ e: 'type', view: 'table', asset: 'A', draft: 'd', content });
      this.go({ e: 'leave', view: 'table', asset: 'A', blocked: false });
      this.go({ e: 'read', n: this.last('read').n, ok: true, day: D, books: row(book) });
      return this.last('write');
    }
  }
  const OLD = sh(['X', 10000]);
  const NEW = sh(['X', 6000], ['Y', 4000]);

  it('reads the book before every store, and records as «before» what that read said, not what the screen showed', () => {
    const h = new Hand().table(OLD);
    const other = sh(['Y', 10000]);
    const write = h.store(NEW, other);
    expect(write.shares).toEqual(NEW);
    h.go({ e: 'wrote', n: write.n, end: 'ok', text: null });
    expect(h.desk.records[0]?.before).toEqual(other);
  });

  it('a store whose read before it fails writes nothing and stands as not stored', () => {
    const h = new Hand().table(OLD);
    h.go({ e: 'type', view: 'table', asset: 'A', draft: 'd', content: NEW });
    h.go({ e: 'leave', view: 'table', asset: 'A', blocked: false });
    h.go({ e: 'read', n: h.last('read').n, ok: false, day: D, books: {} });
    expect(h.sends.filter((s) => s.t === 'write')).toHaveLength(0);
    expect(h.desk.views.table?.rows.A?.unsaved).not.toBeNull();
    expect(h.desk.views.table?.rows.A?.draft).toBe('d');
  });

  it('a write without an answer that the book did not take is shown as not stored, is not said as stored, and goes again with the same key', () => {
    const h = new Hand().table(OLD);
    const write = h.store(NEW, OLD);
    h.go({ e: 'wrote', n: write.n, end: 'lost', text: null });
    h.go({ e: 'read', n: h.last('read').n, ok: true, day: D, books: row(OLD) });
    expect(h.sends.some((s) => s.t === 'say' && s.what === 'stored')).toBe(false);
    expect(h.desk.records).toHaveLength(0);
    expect(h.desk.views.table?.rows.A?.unsaved).not.toBeNull();
    h.go({ e: 'retry', view: 'table', asset: 'A' });
    h.go({ e: 'read', n: h.last('read').n, ok: true, day: D, books: row(OLD) });
    expect(h.last('write').key).toBe(write.key);
    expect(h.last('write').n).not.toBe(write.n);
  });

  it('a write without an answer that the book did take is said as stored, and is not sent again', () => {
    const h = new Hand().table(OLD);
    const write = h.store(NEW, OLD);
    h.go({ e: 'wrote', n: write.n, end: 'lost', text: null });
    h.go({ e: 'read', n: h.last('read').n, ok: true, day: D, books: row(NEW) });
    expect(h.sends.filter((s) => s.t === 'say' && s.what === 'stored')).toHaveLength(1);
    expect(h.desk.views.table?.rows.A?.unsaved).toBeNull();
    expect(h.sends.filter((s) => s.t === 'write')).toHaveLength(1);
  });

  it('an undo drops what was typed in its row meanwhile, whatever its end', () => {
    const h = new Hand().table(OLD);
    const write = h.store(NEW, OLD);
    h.go({ e: 'wrote', n: write.n, end: 'ok', text: null });
    h.go({ e: 'read', n: h.last('read').n, ok: true, day: D, books: row(NEW) });
    h.go({ e: 'type', view: 'table', asset: 'A', draft: 'again', content: sh(['Y', 10000]) });
    h.go({ e: 'undo', record: h.desk.records[0]!.id });
    // The list says somebody else changed the book: nothing is sent, and the draft does not stay behind.
    h.go({ e: 'listed', n: h.last('list').n, ok: true, answer: { used: true, monthRule: 'by_days', own: 'X', sets: [] } });
    expect(h.sends.some((s) => s.t === 'say' && s.what === 'changed')).toBe(true);
    expect(h.desk.views.table?.rows.A?.draft).toBeNull();
    expect(h.sends.filter((s) => s.t === 'write')).toHaveLength(1);
  });

  it('amounts that belong to other shares than the book\'s make one read, never a second (C3)', () => {
    const h = new Hand();
    const list = (shares: Share[]): SharesAnswer => ({ used: true, monthRule: 'by_days', own: 'X', sets: [{ setId: 's', validFrom: D, validUntil: null, replaced: false, inForce: true, shares, setBy: null, setAt: null }] });
    h.go({ e: 'open', view: 'ed', kind: 'editor', asset: 'A', day: D });
    h.go({ e: 'read', n: h.last('read').n, ok: true, day: D, books: { A: { kind: 'list', answer: list(OLD) } } });
    const reads = () => h.sends.filter((s) => s.t === 'read').length;
    const start = reads();
    h.go({ e: 'amount', n: h.last('amount').n, ok: true, shares: NEW, amounts: 'x' });
    expect(reads()).toBe(start + 1);
    h.go({ e: 'read', n: h.last('read').n, ok: true, day: D, books: { A: { kind: 'list', answer: list(OLD) } } });
    h.go({ e: 'amount', n: h.last('amount').n, ok: true, shares: NEW, amounts: 'x' });
    expect(reads()).toBe(start + 1);
    expect(amountsShown(h.desk, 'ed', 'A')).toBeNull();
    expect(shut(h.desk, 'ed', 'A')).toBe(false);
  });

  it('when the company is left, what waited is not sent (C2)', () => {
    const h = new Hand().table(OLD);
    h.go({ e: 'type', view: 'table', asset: 'A', draft: 'd', content: NEW });
    h.go({ e: 'leave', view: 'table', asset: 'A', blocked: false });
    h.go({ e: 'type', view: 'table', asset: 'B', draft: 'd', content: NEW });
    h.go({ e: 'leave', view: 'table', asset: 'B', blocked: false });
    expect(h.desk.queue).toHaveLength(1);
    h.go({ e: 'end' });
    expect(h.desk.queue).toHaveLength(0);
  });

  it('a table opened again is a new view: an answer meant for the closed one does not reach it', () => {
    const h = new Hand().table(OLD);
    h.go({ e: 'type', view: 'table', asset: 'A', draft: 'd', content: NEW });
    h.go({ e: 'leave', view: 'table', asset: 'A', blocked: false });
    const old = h.last('read');
    h.go({ e: 'close', view: 'table' });
    h.go({ e: 'open', view: 'table', kind: 'table', asset: null, day: '2027-03-01' });
    // The read before the closed view's store comes back with ITS day's book.
    h.go({ e: 'read', n: old.n, ok: true, day: D, books: row(OLD) });
    expect(h.desk.views.table?.rows.A?.book ?? null).toBeNull();
    expect(h.desk.views.table?.day).toBe('2027-03-01');
    expect(h.last('write')).toMatchObject({ asset: 'A', day: D, shares: NEW });
  });

  const listed = (shares: Share[], day = D): SharesAnswer => ({ used: true, monthRule: 'by_days', own: 'X', sets: [{ setId: 's', validFrom: day, validUntil: null, replaced: false, inForce: true, shares, setBy: null, setAt: null }] });

  it('a table closed while an EDITOR\'s store reads it again: that late answer does not reach the table opened next (check 2, finding 2)', () => {
    const h = new Hand().table(OLD);
    h.go({ e: 'open', view: 'ed', kind: 'editor', asset: 'A', day: D });
    h.go({ e: 'read', n: h.last('read').n, ok: true, day: D, books: { A: { kind: 'list', answer: listed(OLD) } } });
    h.go({ e: 'type', view: 'ed', asset: 'A', draft: 'd', content: NEW });
    h.go({ e: 'leave', view: 'ed', asset: 'A', blocked: false });
    h.go({ e: 'read', n: h.last('read').n, ok: true, day: D, books: { A: { kind: 'list', answer: listed(OLD) } } });
    const after = h.go({ e: 'wrote', n: h.last('write').n, end: 'ok', text: null }).filter((s) => s.t === 'read');
    const late = after.find((s) => s.t === 'read' && s.view === 'table') as Extract<Send, { t: 'read' }>;
    h.go({ e: 'close', view: 'table' });
    h.go({ e: 'open', view: 'table', kind: 'table', asset: null, day: '2027-03-01' });
    h.go({ e: 'read', n: late.n, ok: true, day: D, books: row(NEW) });
    expect(h.desk.views.table?.rows.A?.book ?? null).toBeNull();
    expect(h.desk.views.table?.day).toBe('2027-03-01');
  });

  it('a store whose screen closed and whose answer was lost is judged by the asset\'s list: said as stored when the book holds it, else as not stored', () => {
    for (const held of [true, false]) {
      const h = new Hand().table(OLD);
      const write = h.store(NEW, OLD);
      h.go({ e: 'close', view: 'table' });
      h.go({ e: 'wrote', n: write.n, end: 'lost', text: null });
      h.go({ e: 'listed', n: h.last('list').n, ok: true, answer: listed(held ? NEW : OLD) });
      expect(h.sends.filter((s) => s.t === 'say').map((s) => s.t === 'say' && s.what)).toEqual([held ? 'stored' : 'unsaved']);
      expect(h.desk.out).toBeNull();
    }
  });

  it('an undo that finds the book changed reads it again for the screens (check 2, finding 5)', () => {
    const h = new Hand().table(OLD);
    h.go({ e: 'wrote', n: h.store(NEW, OLD).n, end: 'ok', text: null });
    h.go({ e: 'read', n: h.last('read').n, ok: true, day: D, books: row(NEW) });
    h.go({ e: 'undo', record: h.desk.records[0]!.id });
    const other = sh(['Y', 10000]);
    const sent = h.go({ e: 'listed', n: h.last('list').n, ok: true, answer: listed(other) });
    expect(sent.some((s) => s.t === 'read')).toBe(true);
    expect(h.go({ e: 'read', n: h.last('read').n, ok: true, day: D, books: row(other) }).some((s) => s.t === 'done' && !s.ok)).toBe(true);
    expect(bookShares(h.desk.views.table!, 'A')).toEqual(other);
  });

  it('an undo drops the drafts of its asset in every view that shows it (the leave paper, F2)', () => {
    const h = new Hand().table(OLD);
    h.go({ e: 'wrote', n: h.store(NEW, OLD).n, end: 'ok', text: null });
    h.go({ e: 'read', n: h.last('read').n, ok: true, day: D, books: row(NEW) });
    h.go({ e: 'open', view: 'ed', kind: 'editor', asset: 'A', day: D });
    h.go({ e: 'read', n: h.last('read').n, ok: true, day: D, books: { A: { kind: 'list', answer: listed(NEW) } } });
    h.go({ e: 'type', view: 'ed', asset: 'A', draft: 'x', content: sh(['Y', 10000]) });
    h.go({ e: 'undo', record: h.desk.records[0]!.id });
    h.go({ e: 'listed', n: h.last('list').n, ok: false, answer: null });
    expect(h.desk.views.ed?.rows.A?.draft).toBeNull();
  });

  it('a month opened while a store waits for «Ab» leaves that store on its own day and takes nothing along', () => {
    const h = new Hand().table(OLD);
    h.go({ e: 'open', view: 'ed', kind: 'editor', asset: 'A', day: D });
    h.go({ e: 'read', n: h.last('read').n, ok: true, day: D, books: { A: { kind: 'list', answer: listed(OLD) } } });
    // Another asset's store is out.
    h.go({ e: 'type', view: 'table', asset: 'B', draft: 'd', content: NEW });
    h.go({ e: 'leave', view: 'table', asset: 'B', blocked: false });
    h.go({ e: 'type', view: 'ed', asset: 'A', draft: 'd', content: NEW });
    h.go({ e: 'day', view: 'ed', day: '2027-02-01' });
    h.go({ e: 'day', view: 'ed', day: '2027-03-01', carry: false });
    h.go({ e: 'day', view: 'ed', day: '2027-04-01' });
    expect(h.desk.queue.map((a) => [a.kind, a.day])).toEqual([['day+store', '2027-02-01'], ['day', '2027-04-01']]);
  });

  it('an undo that waits when the company is left is answered', () => {
    const h = new Hand().table(OLD);
    h.go({ e: 'wrote', n: h.store(NEW, OLD).n, end: 'ok', text: null });
    h.go({ e: 'undo', record: h.desk.records[0]!.id });
    expect(h.desk.queue).toHaveLength(1);
    expect(h.go({ e: 'end' })).toMatchObject([{ t: 'done', ok: false }]);
  });

  it('a refused «Ab» store keeps its draft on the new day, and «Erneut versuchen» sends it (R2)', () => {
    const h = new Hand();
    h.go({ e: 'open', view: 'ed', kind: 'editor', asset: 'A', day: D });
    h.go({ e: 'read', n: h.last('read').n, ok: true, day: D, books: { A: { kind: 'list', answer: listed(OLD) } } });
    h.go({ e: 'type', view: 'ed', asset: 'A', draft: 'd', content: NEW });
    h.go({ e: 'day', view: 'ed', day: '2027-02-01' });
    const answer = () => h.go({ e: 'read', n: h.last('read').n, ok: true, day: D, books: { A: { kind: 'list', answer: listed(OLD) } } });
    answer();
    h.go({ e: 'wrote', n: h.last('write').n, end: 'refused', text: 'nein' });
    answer();
    expect(h.desk.views.ed).toMatchObject({ day: '2027-02-01', rows: { A: { draft: 'd', refused: 'nein' } } });
    h.go({ e: 'retry', view: 'ed', asset: 'A' });
    answer();
    expect(h.sends.filter((s) => s.t === 'write')).toHaveLength(2);
    expect(h.last('write')).toMatchObject({ day: '2027-02-01', shares: NEW });
  });
});
