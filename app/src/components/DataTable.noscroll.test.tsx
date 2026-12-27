/**
 * The owner's 20.12.2026 report, pinned: a ONE-ROW table must never scroll.
 *
 * On Bankkonten a single account row scrolled a few px sideways AND down, with two bars. Measured
 * cause: the row's overflow trigger carried a 44px touch halo centred on a 36px (Kompakt: 32px)
 * trigger, which reached past the last row and past the frame's right edge. The frame then measured
 * an overflow, became `overflow-x: scroll` (which computes `overflow-y` to `auto`) and reserved a
 * 15px vertical gutter. vitest stubs CSS, so the layout half is pinned on the stylesheet text, and
 * the measuring half on stubbed widths.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../i18n';
import { DataTable, type DataTableColumn } from './DataTable';

interface Row {
  id: string;
  name: string;
}

const columns: DataTableColumn<Row>[] = [{ key: 'name', header: 'Name', rowHeader: true, render: (r) => r.name }];

function renderOneRow() {
  return render(
    <MemoryRouter>
      <I18nProvider>
        <DataTable
          columns={columns}
          rows={[{ id: 'r1', name: 'Rebhalde Bank' }]}
          rowKey={(r) => r.id}
          caption="Bankkonten"
          rowActions={() => [{ key: 'archive', label: 'Archivieren', onSelect: () => undefined }]}
          rowActionsLabel={(r) => `Aktionen für ${r.name}`}
        />
      </I18nProvider>
    </MemoryRouter>,
  );
}

const saved = {
  scrollWidth: Object.getOwnPropertyDescriptor(Element.prototype, 'scrollWidth'),
  clientWidth: Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth'),
};

function stubWidths(scrollWidth: number, clientWidth: number): void {
  Object.defineProperty(Element.prototype, 'scrollWidth', { configurable: true, get: () => scrollWidth });
  Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => clientWidth });
}

afterEach(() => {
  if (saved.scrollWidth) Object.defineProperty(Element.prototype, 'scrollWidth', saved.scrollWidth);
  if (saved.clientWidth) Object.defineProperty(Element.prototype, 'clientWidth', saved.clientWidth);
});

describe('DataTable, a table that fits never scrolls', () => {
  it('a one-row table whose content fits leaves the frame un-scrolled', () => {
    stubWidths(1185, 1185);
    const { container } = renderOneRow();
    expect(container.querySelector('.data-table-frame')).not.toHaveAttribute('data-overflow');
  });

  it('a 1px rounding overflow is not an overflow (no one-pixel scroller with a bar)', () => {
    stubWidths(774, 773);
    const { container } = renderOneRow();
    expect(container.querySelector('.data-table-frame')).not.toHaveAttribute('data-overflow');
  });

  it('real wide content still scrolls inside its own frame', () => {
    stubWidths(760 + 320, 760);
    const { container } = renderOneRow();
    expect(container.querySelector('.data-table-frame')).toHaveAttribute('data-overflow');
  });
});

describe('DataTable stylesheet, nothing in a row reaches past the frame', () => {
  const css = readFileSync(resolve(process.cwd(), 'src/components/DataTable.css'), 'utf8');

  it('the row overflow trigger keeps its touch halo inside its own box', () => {
    const rule = /\.data-table \.data-table-actions \.overflow-menu-trigger::after\s*\{([^}]*)\}/.exec(css);
    expect(rule).not.toBeNull();
    expect(rule![1]).toMatch(/width:\s*100%/);
    expect(rule![1]).toMatch(/height:\s*100%/);
    expect(rule![1]).toMatch(/transform:\s*none/);
  });

  it('a cell holding an IconButton gives up its block padding, so the icon never grows the row', () => {
    expect(css).toMatch(/:has\([^{]*\.icon-button\)\s*\{\s*padding-block:\s*0/);
  });
});
