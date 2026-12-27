/**
 * A choice made before the preferences were read. `tables.columns`, `tables.column_widths` and `tables.open_view` hold
 * every table in one map, so a write made on the default would drop the choices of all the others.
 * SYNTHETIC BY CONSTRUCTION: invented tables, columns and widths.
 */
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';

import { WorkspaceProvider } from '../app/workspace';
import { TillClient } from './client';
import { TillClientProvider } from './client-context';
import { COLUMNS_PREF, useColumnLayout, type ColumnChoice, type LayoutColumn } from './columnLayout';
import { COLUMN_WIDTHS_PREF, useColumnWidths } from './columnWidths';
import { PrefsProvider, PrefsStore, type PrefValue } from './prefs';

const COLUMNS: LayoutColumn[] = [
  { key: 'nr', label: 'Nummer', fixed: true },
  { key: 'date', label: 'Datum' },
  { key: 'note', label: 'Notiz', hidden: true },
  { key: 'amount', label: 'Betrag' },
];
const OTHER = { on: ['x', 'y'], off: ['z'] };

/** An engine whose first answer waits until `answer()`; a read can be refused. */
function engine(stored: Record<string, PrefValue>, { useCache = false } = {}) {
  const sets: { key: string; value: unknown }[] = [];
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const at = { refuse: 0, reads: 0 };
  const client = new TillClient(async (name: string, input: unknown) => {
    if (name === 'prefs_list') {
      at.reads += 1;
      await gate;
      if (at.refuse > 0) {
        at.refuse -= 1;
        return { status: 500, body: { ok: false, error: 'internal' } };
      }
      const prefs = Object.entries(stored).map(([key, value]) => ({ key, value, isDefault: false, scope: 'person', area: { id: 'tables' } }));
      return { status: 200, body: { ok: true, prefs } };
    }
    const { key, value } = input as { key: string; value: PrefValue };
    sets.push({ key, value });
    stored[key] = value;
    return { status: 200, body: { ok: true, key, value, isDefault: false } };
  });
  const store = new PrefsStore(client, 'ws_test', { useCache });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <TillClientProvider client={client}>
      <WorkspaceProvider initialId="ws_test">
        <PrefsProvider store={store}>{children}</PrefsProvider>
      </WorkspaceProvider>
    </TillClientProvider>
  );
  const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 5))));
  return { sets, at, store, wrapper, settle, answer: async () => (open(), settle()) };
}

describe('a choice made before the preferences were read', () => {
  it('a column: nothing is written until then, and the other tables keep theirs', async () => {
    const e = engine({ [COLUMNS_PREF]: { other: OTHER, mine: { on: ['amount', 'nr', 'date'], off: ['note'] } } });
    const { result } = renderHook(() => useColumnLayout('mine', COLUMNS), { wrapper: e.wrapper });
    await e.settle();
    act(() => result.current.toggle('note'));
    await e.settle();
    expect(e.sets).toEqual([]);
    await e.answer();
    // Laid on this table's own stored order too, not on the default one that was on screen.
    expect(e.sets).toEqual([{ key: COLUMNS_PREF, value: { other: OTHER, mine: { on: ['amount', 'nr', 'date', 'note'], off: [] } } }]);
    expect(result.current.shown).toEqual(['amount', 'nr', 'date', 'note']);
  });

  it('two changes, each builds on the one before', async () => {
    const e = engine({ [COLUMNS_PREF]: { other: OTHER } });
    const { result } = renderHook(() => useColumnLayout('mine', COLUMNS), { wrapper: e.wrapper });
    await e.settle();
    act(() => {
      result.current.toggle('note');
      result.current.move('amount', 'nr');
    });
    await e.answer();
    expect(result.current.shown).toEqual(['amount', 'nr', 'date', 'note']);
    expect(e.sets.at(-1)?.value).toMatchObject({ other: OTHER });
  });

  it('does what was asked: a column that is hidden in the stored choice already stays hidden', async () => {
    const e = engine({ [COLUMNS_PREF]: { other: OTHER, mine: { on: ['nr', 'amount'], off: ['date', 'note'] } } });
    const { result } = renderHook(() => useColumnLayout('mine', COLUMNS), { wrapper: e.wrapper });
    await e.settle();
    act(() => result.current.toggle('date'));
    await e.answer();
    expect(result.current.shown).toEqual(['nr', 'amount']);
  });

  it('left in the meantime, the choice is still written', async () => {
    const e = engine({ [COLUMNS_PREF]: { other: OTHER } });
    const { result, unmount } = renderHook(() => useColumnLayout('mine', COLUMNS), { wrapper: e.wrapper });
    await e.settle();
    act(() => result.current.toggle('note'));
    unmount();
    await e.answer();
    expect(e.sets).toHaveLength(1);
    expect(e.sets[0]?.value).toMatchObject({ other: OTHER, mine: { on: ['nr', 'date', 'note', 'amount'] } });
  });

  it('a list with a preference of its own keeps the columns stored there', async () => {
    const choice: ColumnChoice = { pref: 'items.list_columns', of: ['cost', 'supplier'] };
    const columns: LayoutColumn[] = [{ key: 'name', label: 'Name', fixed: true }, { key: 'supplier', label: 'Lieferant' }, { key: 'cost', label: 'Kosten' }];
    const e = engine({ 'items.list_columns': ['cost'], [COLUMNS_PREF]: { other: OTHER } });
    const { result } = renderHook(() => useColumnLayout('items', columns, { choice }), { wrapper: e.wrapper });
    await e.settle();
    act(() => result.current.toggle('supplier'));
    await e.answer();
    expect([...(e.sets.find((s) => s.key === choice.pref)?.value as string[])].sort()).toEqual(['cost', 'supplier']);
    expect(e.sets.find((s) => s.key === COLUMNS_PREF)?.value).toMatchObject({ other: OTHER });
  });

  it('a width: the other tables and the other columns keep theirs', async () => {
    const e = engine({ [COLUMN_WIDTHS_PREF]: { other: { x: 90 }, mine: { a: 120, b: 200 } } });
    const { result } = renderHook(() => useColumnWidths('mine', ['a', 'b']), { wrapper: e.wrapper });
    await e.settle();
    act(() => {
      result.current.setWidth('a', 180);
      result.current.flush();
    });
    await e.settle();
    expect(e.sets).toEqual([]);
    await e.answer();
    expect(e.sets).toEqual([{ key: COLUMN_WIDTHS_PREF, value: { other: { x: 90 }, mine: { a: 180, b: 200 } } }]);
  });

  it('a reset forgets this table only', async () => {
    const e = engine({ [COLUMN_WIDTHS_PREF]: { other: { x: 90 }, mine: { a: 120 } } });
    const { result } = renderHook(() => useColumnWidths('mine', ['a']), { wrapper: e.wrapper });
    await e.settle();
    act(() => result.current.reset());
    await e.answer();
    expect(e.sets.at(-1)?.value).toEqual({ other: { x: 90 } });
  });
});

describe('any map, set whole by a page before it was read (the store holds it back)', () => {
  const KEY = 'forms.hidden_groups';
  const early = async (stored: Record<string, PrefValue>) => {
    const e = engine(stored);
    void e.store.load();
    await e.settle();
    return e;
  };

  it('shows it at once, stores it with the first answer, and only the entries changed here', async () => {
    const e = await early({ [KEY]: { asset: ['notes'], contact: ['bank'] } });
    const done = e.store.set(KEY, { item: ['stock'] });
    expect(e.store.value(KEY)).toEqual({ item: ['stock'] });
    await e.settle();
    expect(e.sets).toEqual([]);
    await e.answer();
    expect(await done).toBe(true);
    expect(e.sets).toEqual([{ key: KEY, value: { asset: ['notes'], contact: ['bank'], item: ['stock'] } }]);
    expect(e.store.value(KEY)).toEqual({ asset: ['notes'], contact: ['bank'], item: ['stock'] });
  });

  it('two in a row, the second takes an entry away again', async () => {
    const e = await early({ [KEY]: { contact: ['bank'] } });
    void e.store.set(KEY, { item: ['stock'], asset: ['notes'] });
    void e.store.set(KEY, { asset: ['notes'] });
    await e.answer();
    expect(e.store.value(KEY)).toEqual({ contact: ['bank'], asset: ['notes'] });
  });

  it('a reset takes back what still waits', async () => {
    const e = await early({ [KEY]: { contact: ['bank'] } });
    void e.store.set(KEY, { item: ['stock'] });
    void e.store.reset(KEY);
    await e.answer();
    expect(e.sets.filter((s) => s.value !== undefined)).toEqual([]);
  });

  it('refused twice: the drawn value goes back, and the refusal is told', async () => {
    const e = await early({ [KEY]: { contact: ['bank'] } });
    e.at.refuse = 2;
    await e.answer();
    const done = e.store.set(KEY, { item: ['stock'] });
    expect(await done).toBe(false);
    expect(e.store.error(KEY)?.error).toBe('internal');
    expect(e.store.value(KEY)).toEqual({});
    expect(e.sets).toEqual([]);
  });

  it('a value that is no map is stored at once, as before', async () => {
    const e = await early({});
    void e.store.set('tables.name_lines', 'one');
    await e.settle();
    expect(e.sets).toHaveLength(1);
  });
});

describe('the read was refused', () => {
  it('asks again before it writes', async () => {
    const e = engine({ [COLUMNS_PREF]: { other: OTHER } });
    e.at.refuse = 1;
    const { result } = renderHook(() => useColumnLayout('mine', COLUMNS), { wrapper: e.wrapper });
    await e.answer();
    expect(e.store.status).toBe('error');
    act(() => result.current.toggle('note'));
    await e.settle();
    expect(e.at.reads).toBe(2);
    expect(e.sets).toHaveLength(1);
    expect(e.sets[0]?.value).toMatchObject({ other: OTHER });
  });

  it('refused once more: nothing is written, not later either', async () => {
    const e = engine({ [COLUMNS_PREF]: { other: OTHER } });
    e.at.refuse = 2;
    const { result } = renderHook(() => useColumnLayout('mine', COLUMNS), { wrapper: e.wrapper });
    await e.answer();
    act(() => result.current.toggle('note'));
    await e.settle();
    await act(async () => void (await e.store.load()));
    expect(e.store.status).toBe('ready');
    expect(e.sets).toEqual([]);
  });
});
