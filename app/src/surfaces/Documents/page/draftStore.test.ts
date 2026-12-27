/** The state layer's promises, against the real engine: two writers, a lost answer, the field in use, undo. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TillClient } from '../../../lib/client';
import { parseMilli, parseMinor } from '../model';
import { DraftStore, TYPING_REST_MS, type ToOps } from './draftStore';
import { engineBook, type EngineBook } from './draftHarness';

let book: EngineBook;
let id: string;
let store: DraftStore;
const L = () => store.get().view!.lines;
const total = () => store.get().view!.document.totalMinor;
const quantity = (lineId: string): ToOps => (text) => (/^\d/.test(text) ? [{ op: 'line_set', lineId, fields: { quantityMilli: parseMilli(text) } }] : null);
const price = (lineId: string): ToOps => (text) => (/^\d/.test(text) ? [{ op: 'line_set', lineId, fields: { unitPriceMinor: parseMinor(text) } }] : null);
const words = (lineId: string): ToOps => (text) => [{ op: 'line_set', lineId, fields: { description: text } }];
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  book = engineBook();
  id = book.draft([
    { description: 'Rohr', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' },
    { description: 'Bogen', quantityMilli: 2000, unitPriceMinor: 500, taxCode: 'UST81' },
  ]);
  store = new DraftStore(new TillClient(book.transport), book.workspaceId, id);
  await store.load();
});
afterEach(() => {
  store.close();
  vi.useRealTimers();
});

describe('a field is stored as soon as it is left', () => {
  it('sends one act that names the line by its id, and every amount on screen is the one the engine answered', async () => {
    const line = L()[0]!.id;
    store.enter('q', '1');
    store.type('q', '3', quantity(line));
    expect(L()[0]!.lineTotalMinor).toBe(10000);
    store.leave('q');
    await store.flush();
    expect(book.asked.filter((a) => a.verb === 'document_edit').map((a) => a.input.ops)).toEqual([[{ op: 'line_set', lineId: line, fields: { quantityMilli: 3000 } }]]);
    expect(L()[0]!.lineTotalMinor).toBe(30000);
    expect(total()).toBe(book.read(id).document.totalMinor);
    expect(store.get().entries).toEqual({});
  });

  it('while typing it waits for a rest, then stores without taking the text out of the field', async () => {
    const line = L()[0]!.id;
    store.enter('t', 'Rohr');
    for (const text of ['Rohr 1', 'Rohr 12', 'Rohr 12 mm']) store.type('t', text, words(line));
    await tick(TYPING_REST_MS - 10);
    expect(book.count('document_edit')).toBe(0);
    await tick(20);
    expect(book.count('document_edit')).toBe(1);
    expect(book.read(id).lines[0]!.description).toBe('Rohr 12 mm');
    expect(store.get().entries.t?.text).toBe('Rohr 12 mm');
    store.leave('t');
    expect(store.get().entries.t).toBeUndefined();
    await tick(TYPING_REST_MS * 3);
    expect(book.count('document_edit')).toBe(1);
  });

  it('an answer that comes while the person types on never touches their text', async () => {
    const line = L()[0]!.id;
    store.enter('t', 'Rohr');
    book.then('document_edit', 'hold');
    store.type('t', 'Kupferrohr', words(line));
    await tick(TYPING_REST_MS);
    store.type('t', 'Kupferrohr 22', words(line));
    book.release();
    await tick(0);
    expect(L()[0]!.description).toBe('Kupferrohr');
    expect(store.get().entries.t?.text).toBe('Kupferrohr 22');
    store.leave('t');
    await store.flush();
    expect(book.read(id).lines[0]!.description).toBe('Kupferrohr 22');
  });

  it('half a number is not sent; the field says so once it is left', async () => {
    store.enter('p', '100.00');
    store.type('p', 'abc', price(L()[0]!.id));
    store.leave('p');
    await tick(TYPING_REST_MS);
    expect(book.count('document_edit')).toBe(0);
    expect(store.get().entries.p).toMatchObject({ text: 'abc', why: 'unread' });
    expect(await store.flush()).toBe(false);
  });

  it('what was typed is still stored when the page closes', async () => {
    store.enter('q', '1');
    store.type('q', '7', quantity(L()[0]!.id));
    store.close();
    await tick(0);
    expect(book.read(id).lines[0]!.quantityMilli).toBe(7000);
  });
});

describe('one act at a time', () => {
  it('acts made while one is out wait, in the order they were made', async () => {
    const [a, b] = L().map((l) => l.id) as [string, string];
    book.then('document_edit', 'hold');
    const first = store.edit([{ op: 'line_set', lineId: a, fields: { quantityMilli: 5000 } }]);
    const second = store.edit([{ op: 'line_move', lineId: b, after: null }]);
    const third = store.edit([{ op: 'line_remove', lineId: a }]);
    await tick(0);
    expect(book.count('document_edit')).toBe(1);
    book.release();
    await Promise.all([first, second, third]);
    expect(L().map((l) => l.id)).toEqual([b]);
    expect(total()).toBe(book.read(id).document.totalMinor);
  });
});

describe('a lost answer', () => {
  it('is asked again with the same key and the same words; the act happened once', async () => {
    book.then('document_edit', 'lose');
    const done = store.edit([{ op: 'line_add', line: { description: 'Neu', unitPriceMinor: 100, taxCode: 'UST81' }, ref: 'n' }]);
    await tick(0);
    expect(store.get().offline).toBe(true);
    await tick(1000);
    const out = await done;
    expect(store.get().offline).toBe(false);
    const sent = book.asked.filter((a) => a.verb === 'document_edit');
    expect(sent).toHaveLength(2);
    expect(sent[1]!.input).toEqual(sent[0]!.input);
    expect(book.read(id).lines).toHaveLength(3);
    expect(out.ok && out.told.refs.n).toBe(L()[2]!.id);
  });

  it('a call that never arrived is made as soon as the network is back', async () => {
    book.then('document_edit', 'cut', 'cut', 'cut');
    const done = store.edit([{ op: 'line_set', lineId: L()[0]!.id, fields: { quantityMilli: 9000 } }]);
    await tick(0);
    store.retryNow();
    await tick(0);
    store.retryNow();
    await tick(0);
    expect(book.read(id).lines[0]!.quantityMilli).toBe(1000);
    store.retryNow();
    await done;
    expect(book.read(id).lines[0]!.quantityMilli).toBe(9000);
  });

  it('the first entry of a new document, its answer lost: one draft, never two and never an empty one', async () => {
    const fresh = new DraftStore(new TillClient(book.transport), book.workspaceId, null, 'invoice');
    const before = book.documents();
    let made = '';
    fresh.onCreated = (x) => (made = x);
    book.then('create_document', 'lose');
    const done = fresh.edit([{ op: 'line_add', line: { description: 'Erste Zeile', taxCode: 'UST81' }, ref: 'n' }]);
    await tick(1000);
    const out = await done;
    expect(book.documents()).toBe(before + 1);
    expect(book.read(made).lines.map((l) => [l.description, l.priceOpen])).toEqual([['Erste Zeile', true]]);
    expect(out.ok && out.told.refs.n).toBe(book.read(made).lines[0]!.id);
    fresh.close();
  });

  it('two entries made before the new document exists land in the same one', async () => {
    const fresh = new DraftStore(new TillClient(book.transport), book.workspaceId, null, 'invoice');
    book.then('create_document', 'hold');
    const a = fresh.edit([{ op: 'set', fields: { contactId: book.contactId } }]);
    const b = fresh.edit([{ op: 'set', fields: { intro: 'Guten Tag' } }]);
    await tick(0);
    book.release();
    await Promise.all([a, b]);
    expect(book.count('create_document')).toBe(1);
    expect(fresh.get().view!.document).toMatchObject({ contactId: book.contactId, intro: 'Guten Tag' });
    fresh.close();
  });
});

describe('two writers', () => {
  it('another writer\'s change is on screen with the next read, its row named, the field in use untouched', async () => {
    const [a, b] = L().map((l) => l.id) as [string, string];
    store.enter('t', 'Rohr');
    store.type('t', 'Rohr verzinkt', words(a));
    book.other(id, [{ op: 'line_set', lineId: b, fields: { quantityMilli: 4000 } }, { op: 'line_set', lineId: a, fields: { description: 'Anders' } }]);
    await store.check();
    expect(L()[1]!.quantityMilli).toBe(4000);
    expect([...store.get().others.rows].sort()).toEqual([a, b].sort());
    expect(store.get().entries.t?.text).toBe('Rohr verzinkt');
    store.leave('t');
    await store.flush();
    expect(book.read(id).lines.map((l) => [l.description, l.quantityMilli])).toEqual([['Rohr verzinkt', 1000], ['Bogen', 4000]]);
  });

  it('an answer that carries the other writer\'s line shows it and names it; the own line is not named', async () => {
    const mine = L()[0]!.id;
    book.other(id, [{ op: 'line_add', line: { description: 'Vom Agenten', unitPriceMinor: 700, taxCode: 'UST81' } }]);
    await store.edit([{ op: 'line_set', lineId: mine, fields: { quantityMilli: 2000 } }]);
    expect(L().map((l) => l.description)).toEqual(['Rohr', 'Bogen', 'Vom Agenten']);
    expect(store.get().others.rows).toEqual([L()[2]!.id]);
  });

  it('one own act moves the version by one, so an own change is never taken for someone else\'s', async () => {
    const lineId = L()[0]!.id;
    await store.edit([{ op: 'line_set', lineId, fields: { quantityMilli: 2000 } }]);
    await store.edit([{ op: 'part_add', part: { kind: 'text', body: 'Vor Ort' }, after: lineId }]);
    await store.edit([{ op: 'set', fields: { notes: 'intern' } }, { op: 'line_move', lineId, after: L()[1]!.id }]);
    expect(store.get().others.at).toBe(0);
  });

  it('a line the other writer removed: the page says so, drops its text and keeps every other act of the step', async () => {
    const [a, b] = L().map((l) => l.id) as [string, string];
    book.other(id, [{ op: 'line_remove', lineId: a }]);
    const out = await store.edit([{ op: 'line_set', lineId: a, fields: { quantityMilli: 2000 } }, { op: 'line_set', lineId: b, fields: { quantityMilli: 6000 } }]);
    expect(out.ok).toBe(true);
    expect(store.get().refused.gone?.error).toBe('row_not_found');
    expect(L().map((l) => [l.id, l.quantityMilli])).toEqual([[b, 6000]]);
  });

  it('issued by someone else: the page is told', async () => {
    let left = 0;
    store.onLeft = () => (left += 1);
    book.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
    book.must('issue_invoice', { invoiceId: id });
    await store.check();
    expect(left).toBe(1);
  });
});

describe('undo', () => {
  it('goes back step by step through the engine, and forward again', async () => {
    const lineId = L()[0]!.id;
    await store.edit([{ op: 'line_set', lineId, fields: { quantityMilli: 2000 } }]);
    await store.edit([{ op: 'line_remove', lineId }]);
    await store.undo();
    expect(L().map((l) => l.id)).toContain(lineId);
    await store.undo();
    expect(L()[0]!.quantityMilli).toBe(1000);
    await store.redo();
    expect(L()[0]!.quantityMilli).toBe(2000);
    await store.redo();
    expect(L()).toHaveLength(1);
    expect(total()).toBe(book.read(id).document.totalMinor);
  });

  it('after a reload the engine still knows the step on top', async () => {
    await store.edit([{ op: 'line_set', lineId: L()[0]!.id, fields: { quantityMilli: 2000 } }]);
    const again = new DraftStore(new TillClient(book.transport), book.workspaceId, id);
    await again.load();
    await again.undo();
    expect(again.get().view!.lines[0]!.quantityMilli).toBe(1000);
    again.close();
  });

  it('never takes back what someone else did since: refused, shown, nothing lost', async () => {
    const [a, b] = L().map((l) => l.id) as [string, string];
    const out = await store.edit([{ op: 'line_set', lineId: a, fields: { quantityMilli: 2000 } }]);
    const step = out.ok ? (out.told.revisionId as string) : '';
    book.other(id, [{ op: 'line_set', lineId: b, fields: { quantityMilli: 8000 } }]);
    const back = await store.undo(step);
    expect(back?.ok).toBe(false);
    expect(store.get().refused.undo?.error).toBe('newer_changes');
    expect(L().map((l) => l.quantityMilli)).toEqual([2000, 8000]);
  });

  it('a whole earlier state comes back by name', async () => {
    const first = await store.edit([{ op: 'line_set', lineId: L()[0]!.id, fields: { quantityMilli: 2000 } }]);
    await store.edit([{ op: 'line_remove', lineId: L()[1]!.id }]);
    await store.restore(first.ok ? (first.told.revisionId as string) : '');
    expect(L().map((l) => l.quantityMilli)).toEqual([2000, 2000]);
  });
});

it('a refusal keeps the typed text in its field and names the reason', async () => {
  store.enter('d', '');
  store.type('d', '2026-99-99', (text) => [{ op: 'set', fields: { dueDate: text } }]);
  store.leave('d');
  await store.flush();
  expect(store.get().entries.d).toMatchObject({ why: 'refused', error: { error: 'invalid_date' } });
  expect(store.get().entries.d?.text).toBe('2026-99-99');
});
