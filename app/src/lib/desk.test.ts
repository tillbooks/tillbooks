import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Err } from './client';
import { deskOf, type App, type Desk, type End } from './desk';

const no = (error = 'period_locked', more: object = {}): Err => ({ ok: false, error, ...more }) as Err;
const why = (e: Err) => e.error;
/** An act that ends when the test says so. */
const slow = () => {
  let end: (e: End) => void = () => undefined;
  let fail: (e: Error) => void = () => undefined;
  const ran = vi.fn((_: { key: string; stands: () => boolean }) => new Promise<End>((r, x) => ((end = r), (fail = x))));
  return { act: ran, end: (e: End) => end(e), fail: () => fail(new Error('broken')) };
};
/** An engine that answers whatever it is asked. */
const app = (): App => ({ call: async () => ({ body: { ok: true } }) });
const tick = () => new Promise((r) => setTimeout(r, 0));
let desk: Desk;
beforeEach(() => (desk = deskOf(app(), { book: 'b', kind: 'item', id: 'it_1' })));
afterEach(() => vi.useRealTimers());

describe('one desk per record', () => {
  it('the same book, kind and id is the same desk; anything else is another', () => {
    const one = app();
    const at = (book: string, kind: string, id: string) => deskOf(one, { book, kind, id });
    expect(at('b', 'item', '1')).toBe(at('b', 'item', '1'));
    expect(at('c', 'item', '1')).not.toBe(at('b', 'item', '1'));
    expect(at('b', 'vat_period', '1')).not.toBe(at('b', 'item', '1'));
    expect(at('b', 'item', '2')).not.toBe(at('b', 'item', '1'));
    expect(deskOf(app(), { book: 'b', kind: 'item', id: '1' })).not.toBe(at('b', 'item', '1'));
  });
});

describe('an act', () => {
  it('rests everything else until it ends, and every end raises the version', async () => {
    const one = slow();
    const two = slow();
    const first = desk.run({ name: 'A', why, act: one.act });
    expect(desk.now().busy).toBe(true);
    expect(await desk.run({ name: 'B', why, act: two.act })).toBeNull();
    expect(two.act).not.toHaveBeenCalled();
    one.end({ done: null });
    await first;
    expect(desk.now()).toMatchObject({ busy: false, version: 1, line: null });
    for (const end of [{ refused: no() }, { stays: true }] as End[]) await desk.run({ name: 'C', why, act: async () => end });
    expect(desk.now().version).toBe(3);
  });
  it('a throw is said as unsure and leaves the desk free', async () => {
    const one = slow();
    const ran = desk.run({ name: 'A', why, act: one.act, stands: () => false });
    one.fail();
    expect(await ran).toMatchObject({ refused: { error: 'unsure' } });
    expect(desk.now()).toMatchObject({ busy: false, version: 1 });
    expect(desk.now().line?.text).toBe('A: read_again');
  });
  it('a refusal is said by name only when its form is gone, asked at the end', async () => {
    let stands = true;
    const one = slow();
    const ran = desk.run({ name: 'A', why, act: one.act, stands: () => stands });
    stands = false;
    one.end({ refused: no() });
    await ran;
    expect(desk.now().line).toMatchObject({ text: 'A: period_locked', bad: true });
    await desk.run({ name: 'B', why, act: async () => ({ refused: no() }), stands: () => true });
    expect(desk.now().line?.text).toBe('A: period_locked');
  });
  it('what stood is said in both cases', async () => {
    await desk.run({ name: 'A', why, act: async () => ({ done: { text: 'Gebucht' } }), stands: () => false });
    expect(desk.now().line).toMatchObject({ text: 'Gebucht' });
  });
});

describe('reading again', () => {
  it('the act ends and is said only when the open page has read its figures', async () => {
    let read: () => void = () => undefined;
    const asked: number[] = [];
    const leave = desk.reads((v) => {
      asked.push(v);
      return new Promise((r) => (read = () => r(true)));
    });
    const ran = desk.run({ name: 'A', why, act: async () => ({ done: { text: 'Gebucht' } }) });
    await tick();
    expect(asked).toEqual([1]);
    expect(desk.now()).toMatchObject({ busy: true, version: 1, line: null });
    read();
    await ran;
    expect(desk.now()).toMatchObject({ busy: false, line: { text: 'Gebucht' } });
    leave();
    await desk.raise();
    expect(asked).toEqual([1]);
  });
  it('a page that is left while it reads holds nothing up, and a read that never comes holds it 10 seconds', async () => {
    const leave = desk.reads(() => new Promise(() => undefined));
    const ran = desk.run({ name: 'A', why, act: async () => ({ done: null }) });
    await tick();
    leave();
    await ran;
    vi.useFakeTimers();
    desk.reads(() => new Promise(() => undefined));
    const again = desk.run({ name: 'B', why, act: async () => ({ done: null }) });
    await vi.advanceTimersByTimeAsync(9_900);
    expect(desk.now().busy).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    await again;
    expect(desk.now().busy).toBe(false);
  });
  it('an answer that was lost is «read again» when the page could read, «unsure» when it could not', async () => {
    let reads = true;
    desk.reads(async () => reads);
    const gone = { name: 'A', why, act: async (): Promise<End> => ({ refused: no('transport_error') }), stands: () => false };
    await desk.run(gone);
    expect(desk.now().line?.text).toBe('A: read_again');
    desk.close(desk.now().line!.id);
    reads = false;
    await desk.run(gone);
    expect(desk.now().line?.text).toBe('A: unsure');
  });
});

describe('the line', () => {
  const say = (text: string, stands = true, refused = false) => desk.run({ name: text, why, act: async () => (refused ? { refused: no() } : { done: { text } }), stands: () => stands });
  const seen = () => desk.seen(desk.now().line!.id);
  it('an act somebody clicked replaces the line that was seen; one nobody saw is said first', async () => {
    await say('A');
    seen();
    await say('B');
    expect(desk.now().line?.text).toBe('B');
    await say('C');
    expect(desk.now().line?.text).toBe('B');
    desk.close(desk.now().line!.id);
    expect(desk.now().line?.text).toBe('C');
  });
  it('a refusal whose form stands is not said on the line as well', async () => {
    await say('A');
    seen();
    desk.close(desk.now().line!.id);
    await say('B', true, true);
    expect(desk.now().line).toBeNull();
  });
  it('what an act said on its way is not taken away by its own end', async () => {
    await say('old');
    seen();
    await desk.run({ name: 'A', why, act: async () => {
      desk.tell({ text: 'on its way', bad: true });
      seen();
      return { done: { text: 'end' } };
    } });
    expect(desk.now().line?.text).toBe('on its way');
    desk.close(desk.now().line!.id);
    expect(desk.now().line?.text).toBe('end');
  });
  it('an act that settled an older one first says what did not happen only when its form is gone', async () => {
    const settled = (stands: boolean) => desk.run({ name: 'A', why, act: async () => ({ done: { text: 'older' }, stays: true, left: 'not booked' }), stands: () => stands });
    await settled(true);
    expect(desk.now().line?.text).toBe('older');
    desk.close(desk.now().line!.id);
    expect(desk.now().line).toBeNull();
    await settled(false);
    desk.close(desk.now().line!.id);
    expect(desk.now().line).toMatchObject({ text: 'A: not booked', bad: true });
  });
  it('an end nobody clicked for waits behind a refusal that was not closed', async () => {
    await say('A', false, true);
    seen();
    desk.queue({ name: 'B', why, act: async () => ({ done: { text: 'B' } }) });
    await tick();
    expect(desk.now().line?.text).toBe('A: period_locked');
    desk.close(desk.now().line!.id);
    expect(desk.now().line?.text).toBe('B');
  });
  it('what the page queues runs behind the running act, never beside it and never lost', async () => {
    const one = slow();
    const two = slow();
    const ran = desk.run({ name: 'A', why, act: one.act });
    desk.queue({ name: 'B', why, act: two.act });
    expect(two.act).not.toHaveBeenCalled();
    one.end({ done: null });
    await ran;
    await tick();
    expect(two.act).toHaveBeenCalledTimes(1);
    expect(desk.now().busy).toBe(true);
    two.end({ done: null });
    await tick();
    expect(desk.now().busy).toBe(false);
  });
});

describe('the way back', () => {
  const did = (undo: () => Promise<Err | null>, text = 'A') => desk.run({ name: text, why, act: async () => ({ done: { text, undo } }) });
  it('is an act: it rests the others, raises the version and takes its line away', async () => {
    let end: (e: Err | null) => void = () => undefined;
    await did(() => new Promise((r) => (end = r)));
    const back = desk.back(desk.now().line!.id);
    expect(desk.now().busy).toBe(true);
    end(null);
    await back;
    expect(desk.now()).toMatchObject({ busy: false, version: 2, line: null });
  });
  it('refused, it says its act and its reason and stays; it can be tried again only when it was not answered', async () => {
    let answer: Err | null = no();
    await did(async () => answer);
    await desk.back(desk.now().line!.id);
    expect(desk.now().line).toMatchObject({ text: 'A', refused: { error: 'period_locked' }, bad: true });
    expect(desk.now().line?.undo).toBeUndefined();
    desk.close(desk.now().line!.id);
    for (const e of [no('transport_error'), no('store_busy', { retryable: true })]) {
      await did(async () => answer);
      answer = e;
      await desk.back(desk.now().line!.id);
      expect(desk.now().line?.undo).toBeDefined();
      answer = null;
      await desk.back(desk.now().line!.id);
      expect(desk.now().line).toBeNull();
    }
  });
  it('takes away only its own line', async () => {
    let end: (e: Err | null) => void = () => undefined;
    await did(() => new Promise((r) => (end = r)));
    const old = desk.now().line!;
    desk.seen(old.id);
    const back = desk.back(old.id);
    void desk.beside({ name: 'Feld', why, act: async () => ({ refused: no() }), stands: () => false });
    await tick();
    end(null);
    await back;
    expect(desk.now().line?.text).toBe('Feld: period_locked');
  });
});

describe('a write beside the desk', () => {
  const field = (refused: Err | null, stands = true) => desk.beside({ name: 'Name', why, act: async () => (refused === null ? { done: null } : { refused }), stands: () => stands });
  it('raises the version on every end and rests nothing; its refusal is said when its form is gone', async () => {
    await Promise.all([field(null, false), field(no())]);
    expect(desk.now()).toMatchObject({ busy: false, version: 2, line: null });
    await field(no(), false);
    expect(desk.now()).toMatchObject({ version: 3, line: { text: 'Name: period_locked' } });
  });
  it('without an answer it says whether the page could be read again', async () => {
    expect(await field(no('transport_error'))).toMatchObject({ refused: { error: 'read_again' } });
    desk.reads(async () => false);
    expect(await field(no('transport_error'))).toMatchObject({ refused: { error: 'unsure' } });
  });
  it('runs beside an act and beside another one, and does not cover a refusal', async () => {
    const long = slow();
    const ran = desk.run({ name: 'A', why, act: long.act });
    expect(await field(null)).toEqual({ done: null });
    expect(desk.now().busy).toBe(true);
    long.end({ refused: no() });
    await ran;
    desk.tell({ text: 'refused', bad: true });
    desk.seen(desk.now().line!.id);
    await desk.beside({ name: 'B', why, act: async () => ({ done: { text: 'B' } }) });
    expect(desk.now().line?.text).toBe('refused');
  });
});

describe('the way to write', () => {
  it('names the book; `send` asks a lost answer once more with the same words, `write` does not', async () => {
    const asked: [string, unknown][] = [];
    const lost: App = { call: async (verb, input) => (asked.push([verb, input]), { body: no('transport_error') }) };
    const at = deskOf(lost, { book: 'b', kind: 'item', id: 'it_1' });
    await at.run({ name: 'A', why, act: async ({ key, send, write }) => {
      await send('one', { idempotencyKey: key });
      await write('two', {});
      return { done: { text: 'A', undo: async ({ write: again }) => ((await again('three', {})) as Err) } };
    } });
    await at.back(at.now().line!.id);
    expect(asked.map(([verb]) => verb)).toEqual(['one', 'one', 'two', 'three']);
    expect(asked[1]).toEqual(asked[0]);
    expect(asked[2]).toEqual(['two', { workspaceId: 'b' }]);
  });
  it('a refusal is not asked again', async () => {
    const call = vi.fn(async () => ({ body: no() }));
    await deskOf({ call }, { book: 'b', kind: 'item', id: 'it_1' }).run({ name: 'A', why, act: async ({ send }) => ({ refused: (await send('one', {})) as Err }) });
    expect(call).toHaveBeenCalledTimes(1);
  });
});

describe('keys', () => {
  const price = async (question: unknown, end: End) => {
    let used = '';
    await desk.run({ name: 'A', why, once: { scope: 'supplier', question }, act: async ({ key }) => ((used = key), end) });
    return used;
  };
  it('every act has a key of its own', async () => {
    const [a, b] = [await price(1, { done: null }), await price(1, { done: null })];
    expect(a).not.toBe(b);
  });
  it('the same question goes out under the same key until an answer settles it', async () => {
    const lost = await price({ p: 340 }, { refused: no('transport_error') });
    expect(await price({ p: 340 }, { refused: no('unsure') })).toBe(lost);
    expect(await price({ p: 340 }, { done: null })).toBe(lost);
    expect(await price({ p: 340 }, { done: null })).not.toBe(lost);
  });
  it('another one that is stored drops the kept key: the old question is a new act again', async () => {
    const lost = await price({ p: 340 }, { refused: no('transport_error') });
    await price({ p: 350 }, { done: null });
    expect(await price({ p: 340 }, { done: null })).not.toBe(lost);
  });
  it('another one that is refused keeps it', async () => {
    const lost = await price({ p: 340 }, { refused: no('transport_error') });
    await price({ p: 350 }, { refused: no() });
    expect(await price({ p: 340 }, { done: null })).toBe(lost);
  });
});

describe('a value typed', () => {
  const PRICE = { price: 150 };
  const shown = () => desk.typed.over('item', PRICE).price;
  /** Types `to` over what stands; answered when the test says so. */
  const type = (to: number) => {
    let answer: (e: Err | null) => void = () => undefined;
    const store = vi.fn((_: { expected: unknown }) => new Promise<Err | null>((r) => (answer = r)));
    const ended = desk.put({ name: 'Preis', why, values: { price: to }, seen: desk.typed.seen('item', { price: shown() }), store });
    return { ended, store, answer: (e: Err | null) => answer(e) };
  };
  it('stands at once, is stored in its order, and stays until the page has read it', async () => {
    const first = type(160);
    const second = type(170);
    expect(shown()).toBe(170);
    await tick();
    expect(second.store).not.toHaveBeenCalled();
    first.answer(null);
    await tick();
    expect(second.store).toHaveBeenCalledWith(expect.objectContaining({ expected: { price: 160 } }));
    let read: (ok: boolean) => void = () => undefined;
    desk.reads(() => new Promise((r) => (read = r)));
    second.answer(null);
    await tick();
    expect(shown()).toBe(170);
    read(true);
    expect(await second.ended).toEqual({ refused: null, stood: { price: 160 } });
    expect(shown()).toBe(150);
  });
  it('stored but not read again it goes on standing, or the older one would come back', async () => {
    const leave = desk.reads(async () => false);
    const one = type(160);
    await tick();
    one.answer(null);
    await one.ended;
    expect(shown()).toBe(160);
    leave();
    await desk.raise();
    expect(shown()).toBe(150);
  });
  it('refused it goes, and the next one rests on what stood before it', async () => {
    const first = type(160);
    const second = type(170);
    await tick();
    first.answer(no());
    expect(await first.ended).toEqual({ refused: no(), stood: { price: 150 } });
    expect(second.store).toHaveBeenCalledWith(expect.objectContaining({ expected: { price: 150 } }));
    second.answer(null);
    await second.ended;
  });
  it('a store that breaks off is without an answer, and holds nothing up', async () => {
    const store = async () => Promise.reject(new Error('broken'));
    const broken = desk.put({ name: 'Preis', why, values: { price: 160 }, seen: desk.typed.seen('item', PRICE), store });
    const next = type(170);
    expect((await broken).refused).toMatchObject({ error: 'unsure' });
    next.answer(null);
    expect((await next.ended).refused).toBeNull();
  });
});
