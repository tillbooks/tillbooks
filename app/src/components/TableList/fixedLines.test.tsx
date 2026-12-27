/** The lines of a statement that are no rows: they stand under their columns wherever these are, and nothing sorts or hides them. */
import { beforeEach, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../../i18n';
import { installMemoryStorage } from '../../lib/test-support';
import { DataTable } from '../DataTable';
import { useTableList, type TableColumn } from './useTableList';

interface Row { id: string; name: string; in: number; out: number }
const ROWS: Row[] = [{ id: 'a', name: 'Lager Nord', in: 3, out: 1 }, { id: 'b', name: 'Lager Süd', in: 5, out: 2 }];
const NAME: TableColumn<Row> = { key: 'name', header: 'Ort', name: true };
const IN: TableColumn<Row> = { key: 'in', header: 'Eingang', kind: 'number', filterable: false };
const OUT: TableColumn<Row> = { key: 'out', header: 'Ausgang', kind: 'number', filterable: false };

function List({ columns, rows = ROWS }: { columns: TableColumn<Row>[]; rows?: Row[] }) {
  const list = useTableList<Row>({
    id: 'test.fixed',
    columns,
    rows,
    rowKey: (r) => r.id,
    loads: 'all',
    fixed: ({ rows: shown, narrowed, sorted }) => ({
      first: [{ key: 'start', words: 'Anfang', figures: { out: 'A7' } }],
      foot: { words: `Schluss ${String(shown.length)} ${String(narrowed)} ${String(sorted)}`, figures: { in: 'S8', out: 'S3' } },
    }),
  });
  return <DataTable list={list} caption="Orte" />;
}
const show = (columns: TableColumn<Row>[], rows?: Row[]) =>
  render(<MemoryRouter><I18nProvider initialLocale="de-CH"><List columns={columns} {...(rows === undefined ? {} : { rows })} /></I18nProvider></MemoryRouter>);

/** The figures of a line by the column they stand under, whatever its words span. */
function byColumn(words: RegExp): Record<string, string> {
  const heads = [...document.querySelectorAll('thead th[data-col-key]')].map((th) => th.getAttribute('data-col-key') ?? '');
  const row = screen.getByText(words).closest('tr') as HTMLTableRowElement;
  const out: Record<string, string> = {};
  let at = 0;
  for (const cell of Array.from(row.cells)) {
    if (cell.matches('td.t-num')) out[heads[at] ?? '?'] = cell.textContent ?? '';
    at += cell.colSpan;
  }
  return out;
}

beforeEach(() => installMemoryStorage());

it('each figure stands under its column, in any order of the columns', () => {
  const { unmount } = show([NAME, IN, OUT]);
  expect(byColumn(/^Schluss/)).toEqual({ in: 'S8', out: 'S3' });
  expect(byColumn(/^Anfang/)).toEqual({ out: 'A7' });
  unmount();
  show([NAME, OUT, IN]);
  expect(byColumn(/^Schluss/)).toEqual({ out: 'S3', in: 'S8' });
});

it('no figure is lost when its column stands first, and one of a column taken away goes with it', () => {
  const { unmount } = show([IN, NAME, OUT]);
  expect(screen.getByText(/^Schluss/).closest('tr')).toHaveTextContent('S8');
  expect(byColumn(/^Schluss/)).toMatchObject({ out: 'S3' });
  unmount();
  show([NAME, OUT]);
  expect(screen.getByText(/^Schluss/).closest('tr')).not.toHaveTextContent('S8');
});

it('a sort moves the rows only, and the foot is told', async () => {
  show([NAME, IN, OUT]);
  const names = () => within(document.querySelector('tbody:not([data-fixed])') as HTMLElement).getAllByRole('rowheader').map((h) => h.textContent);
  await userEvent.click(screen.getByRole('button', { name: 'Eingang' }));
  await userEvent.click(screen.getByRole('button', { name: /^Eingang/ }));
  await waitFor(() => expect(names()).toEqual(['Lager Süd', 'Lager Nord']));
  expect(screen.getByText('Schluss 2 false true')).toBeInTheDocument();
  expect(document.querySelector('tbody')).toHaveAttribute('data-fixed', 'first');
});

it('a list of no rows still shows them', () => {
  show([NAME, IN, OUT], []);
  expect(screen.getByText('Anfang')).toBeInTheDocument();
  expect(screen.getByText('Schluss 0 false false')).toBeInTheDocument();
});
