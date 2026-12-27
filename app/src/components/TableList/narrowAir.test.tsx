/** Who says how close the cells of a list stand: a `NarrowList` by its form alone, any other list by the room it lacks. */
import { cleanup, render } from '@testing-library/react';
import { useContext, useRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { ListForm } from './listForm';
import { AIR, useListWidths } from './useListWidths';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const COLUMNS = ['name', 'total'].map((key) => ({ key, numeric: key === 'total', control: false, sized: undefined }));
const ROWS: unknown[] = [];

function List() {
  const table = useRef<HTMLTableElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  useListWidths({ tableRef: table, frameRef: frame, columns: COLUMNS, elastic: 'name', spare: 'end', airy: useContext(ListForm) === null, source: ROWS, layout: COLUMNS });
  return (
    <div ref={frame}>
      <table ref={table}>
        <thead>
          <tr>
            <th data-col-key="name">Name</th>
            <th data-col-key="total">Betrag</th>
          </tr>
        </thead>
      </table>
    </div>
  );
}

/** Two columns of 120 px, 100 of them without their air, in 210 px. */
function airOf(form: 'wide' | null): string {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(210);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return { width: this.closest('table')?.style.getPropertyValue(AIR) === '0' ? 100 : 120 } as DOMRect;
  });
  const { container } = render(
    <ListForm.Provider value={form}>
      <List />
    </ListForm.Provider>,
  );
  return container.querySelector('table')?.style.getPropertyValue(AIR) ?? '';
}

it('a list on its own gives the air it lacks', () => {
  // 30 of 40 px are missing. Each width stays a whole number here, so the rounding asks for none more.
  expect(Number(airOf(null))).toBeCloseTo(0.25);
});

it('a list in a NarrowList keeps the cells its form gives them', () => {
  expect(airOf('wide')).toBe('1');
});
