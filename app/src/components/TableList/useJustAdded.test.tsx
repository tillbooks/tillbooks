/** A row an act just made is seen: a filter that hides it goes, any other stays. */
import { beforeEach, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../../i18n';
import { installMemoryStorage } from '../../lib/test-support';
import { useJustAdded } from './useJustAdded';
import { useTableList, type TableColumn } from './useTableList';

interface Row { id: string; name: string }
const COLUMNS: TableColumn<Row>[] = [{ key: 'name', header: 'Name', name: true }];

function world() {
  return renderHook(
    ({ rows }: { rows: Row[] }) => {
      const list = useTableList<Row>({ id: 'test.added', columns: COLUMNS, rows, rowKey: (r) => r.id, loads: 'all' });
      return { list, added: useJustAdded(list) };
    },
    { initialProps: { rows: [{ id: '1', name: 'Nord' }, { id: '2', name: 'Süd' }] }, wrapper: ({ children }) => <MemoryRouter><I18nProvider initialLocale="de-CH">{children}</I18nProvider></MemoryRouter> },
  );
}
beforeEach(() => installMemoryStorage());

it.each([['Ost', ['Nord', 'Süd', 'Ost']], ['Nordost', ['Nord', 'Nordost']]])('%s is seen once its row is there', (name, seen) => {
  const w = world();
  act(() => w.result.current.list.view.setFilter('name', 'nord'));
  expect(w.result.current.list.rows.map((r) => r.name)).toEqual(['Nord']);
  act(() => w.result.current.added('3'));
  expect(w.result.current.list.rows.map((r) => r.name)).toEqual(['Nord']);
  w.rerender({ rows: [...w.result.current.list.every, { id: '3', name }] });
  expect(w.result.current.list.rows.map((r) => r.name)).toEqual(seen);
});
