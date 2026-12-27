import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { DataTable, type DataTableColumn } from '../DataTable';
import { I18nProvider } from '../../i18n';
import { ListAsks, ListForm } from './listForm';

afterEach(cleanup);

type Row = { id: string; name: string; stock: number | null; unit: string | null; rate: string | null };
const ROWS: Row[] = [
  { id: 'a', name: 'Kabel', stock: 90, unit: 'Stück', rate: '8.1%' },
  { id: 'b', name: 'Anfahrt', stock: null, unit: 'Pauschal', rate: null },
];
const COLUMNS: DataTableColumn<Row>[] = [
  { key: 'name', header: 'Bezeichnung', render: (r) => r.name },
  { key: 'unit', header: 'Einheit', line: 'end', render: (r) => r.unit },
  { key: 'stock', header: 'Bestand', line: 'end', numeric: true, render: (r) => r.stock },
  { key: 'rate', header: 'MWST', line: 'named', render: (r) => r.rate },
];

const cells = (form: 'lines' | null) => {
  const { container } = render(
    <I18nProvider>
      <ListAsks.Provider value={() => ({ room: 0, lines: true })}>
        <ListForm.Provider value={form}>
          <DataTable<Row> caption="Artikel" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} />
        </ListForm.Provider>
      </ListAsks.Provider>
    </I18nProvider>,
  );
  return [...container.querySelectorAll('tbody tr')].map((tr) => Object.fromEntries([...tr.querySelectorAll('[data-col]')].map((c) => [c.getAttribute('data-col'), c.textContent])));
};

it('on two lines a count and its unit are one value, the figure first, whatever order the columns have', () => {
  const [cable, trip] = cells('lines');
  expect(cable).toMatchObject({ unit: '90 Stück', stock: '' });
  expect(trip).toMatchObject({ unit: 'Pauschal', stock: '' });
});

it('on two lines a rate says what it is, and an empty one says nothing', () => {
  const [cable, trip] = cells('lines');
  expect(cable?.['rate']).toBe('MWST 8.1%');
  expect(trip?.['rate']).toBe('');
});

it('in the table every value stands in its own column', () => {
  expect(cells(null)[0]).toMatchObject({ unit: 'Stück', stock: '90', rate: '8.1%' });
});
