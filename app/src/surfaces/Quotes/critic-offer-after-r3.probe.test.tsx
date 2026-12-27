/** Critic r3 on offers slice 2 (after the draft): what the repairs of round 2 opened, real engine and real components. Invented data only. */
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import { engineBook, type EngineBook, type Row } from '../Documents/page/draftHarness';
import { underTotal } from '../Documents/page/offer';
import { MainAct } from '../Documents/page/PageHead';
import { salesOrderHref } from '../../lib/addresses';
import SalesOrders from '../SalesOrders';

const LINE = { description: 'Konzept', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' };
const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

/** Two orders made of offers. */
function orders(b: EngineBook): Row[] {
  return [1, 2].map(() => {
    const quoteId = (b.must('quotes_create', { contactId: b.contactId, validUntil: '2099-12-31', lines: [LINE] }).document as Row).id as string;
    b.must('quotes_send', { quoteId });
    b.must('quotes_accept', { quoteId });
    return b.must('sales_order_from_quote', { quoteId }).salesOrder as Row;
  });
}

function show(b: EngineBook, at: string, listTakes = 0) {
  render(
    <TillClientProvider
      client={
        new TillClient(async (v, i) => {
          if (v === 'sales_order_list') await new Promise((r) => setTimeout(r, listTakes));
          return b.transport(v, i);
        })
      }
    >
      <I18nProvider>
        <MemoryRouter initialEntries={[at]}>
          <WorkspaceProvider initialId={b.workspaceId}>
            <PrefsProvider>
              <CapabilitiesProvider>
                <SalesOrders />
              </CapabilitiesProvider>
            </PrefsProvider>
          </WorkspaceProvider>
        </MemoryRouter>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const real = Element.prototype.scrollIntoView;
afterEach(() => {
  cleanup();
  Element.prototype.scrollIntoView = real;
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});

const opened = () => [...document.querySelectorAll('.so .data-table-row[data-open]')].map((r) => /AU-\d+-\d+/.exec(r.textContent ?? '')?.[0]);

/** What a finger does on the main act: down, and up again on it unless the finger moved away. */
function finger(at: number, lifts = true) {
  const button = screen.getByRole('button');
  const down = createEvent.pointerDown(button);
  for (const [k, v] of Object.entries({ pointerType: 'touch', timeStamp: at, clientX: 40, clientY: 20 })) Object.defineProperty(down, k, { value: v });
  fireEvent(button, down);
  if (lifts) fireEvent.click(button, { detail: 1 });
}

describe('LOW, repaired in the next slice', () => {
  it('L1: the list takes longer than the moment before its placeholder: the order asked for is still brought into view', async () => {
    const b = engineBook();
    const seen = vi.fn();
    Element.prototype.scrollIntoView = function (this: Element) {
      if (this.matches('.data-table-row[data-open]')) seen();
    };
    const [, second] = orders(b);
    show(b, salesOrderHref(second?.id as string), 400);
    await waitFor(() => expect(opened()).toEqual([second?.number]), { timeout: 4000 });
    await wait(500);
    expect(seen).toHaveBeenCalled();
  }, 20000);

  it('L2: a finger that only began to scroll on «Ausstellen» does not take the next tap away', () => {
    const go = vi.fn();
    render(<MainAct label="Ausstellen" posts why={null} busy={false} onPress={go} />);
    finger(50_000, false);
    finger(50_300);
    expect(go).toHaveBeenCalledTimes(1);
  });

  it('L2: after a second tap was held back, a click that comes without a finger is taken', () => {
    const go = vi.fn();
    render(<MainAct label="Ausstellen" posts why={null} busy={false} onPress={go} />);
    finger(60_000);
    finger(60_200);
    fireEvent.click(screen.getByRole('button'), { detail: 1 });
    expect(go).toHaveBeenCalledTimes(2);
  });
});

describe('held', () => {
  it('read at once, the order asked for is brought into view', async () => {
    const b = engineBook();
    const seen = vi.fn();
    Element.prototype.scrollIntoView = function (this: Element) {
      if (this.matches('.data-table-row[data-open]')) seen();
    };
    const [first] = orders(b);
    show(b, salesOrderHref(first?.id as string));
    await waitFor(() => expect(opened()).toEqual([first?.number]), { timeout: 4000 });
    await waitFor(() => expect(seen).toHaveBeenCalled());
  }, 20000);

  it('closed, it stays closed; another one opens alone; an act on it does not lead back to the one asked for', async () => {
    const b = engineBook();
    const [first, second] = orders(b);
    show(b, salesOrderHref(first?.id as string));
    await waitFor(() => expect(opened()).toEqual([first?.number]), { timeout: 4000 });
    await userEvent.click(screen.getByRole('button', { name: `Auftrag ${first?.number as string} öffnen: Zuklappen` }));
    await wait(200);
    expect(opened()).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: `Auftrag ${second?.number as string} öffnen: Aufklappen` }));
    await waitFor(() => expect(opened()).toEqual([second?.number]));
    await userEvent.click(await screen.findByRole('button', { name: 'Auftrag bestätigen' }));
    await waitFor(() => expect((b.must('sales_order_get', { salesOrderId: second?.id }).salesOrder as Row).status).not.toBe('draft'));
    await wait(400);
    expect(opened()).toEqual([second?.number]);
    expect((b.must('sales_order_get', { salesOrderId: first?.id }).salesOrder as Row).status).toBe('draft');
  }, 20000);

  it('an id that is not in the list opens nothing, and the list goes on working', async () => {
    const b = engineBook();
    const [first] = orders(b);
    show(b, salesOrderHref('so_nirgends'));
    await userEvent.click(await screen.findByRole('button', { name: `Auftrag ${first?.number as string} öffnen: Aufklappen` }));
    await waitFor(() => expect(opened()).toEqual([first?.number]));
  }, 20000);

  it('the rows under the total: all where they lead there, else the sum accepted alone, none where it is the total', () => {
    const rows = [{ minor: 500 }, { minor: 40 }, { minor: 1540 }];
    expect(underTotal(rows, 1000)).toBe(rows);
    expect(underTotal(rows, 1001)).toEqual([{ minor: 1540 }]);
    expect(underTotal(rows, null)).toEqual([{ minor: 1540 }]);
    expect(underTotal([{ minor: 1000 }], 1000)).toEqual([]);
    expect(underTotal([{ minor: 1010 }], 1000)).toEqual([{ minor: 1010 }]);
  });
});
