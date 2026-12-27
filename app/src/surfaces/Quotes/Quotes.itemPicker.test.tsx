/**
 * D00 S1 (US-D00.7): the shared item picker on a quote line. A picked line is sent with its item and
 * `fillFromItem: true`, so the ENGINE prices it once (the contact list, the line date, the item code); a
 * price the person types over it is sent and wins; a typed line is sent as before. Synthetic data only.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import Quotes from './index';
import { quoteLinePayload } from './Quotes';
import de from './messages.de-CH.json';

// The form of the old editor lies over the list; the page has its own tests (`Quotes.page.engine.test.tsx`).
vi.mock('../Documents/editorLayout', async (original) => ({ ...(await original<typeof import('../Documents/editorLayout')>()), useEditorLayout: () => 'classic' as const }));

type CannedHandler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | CannedHandler>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function fakeTransport(canned: Canned): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const ITEMS = [{ id: 'item_plan', name: 'Gartenplanung', sku: 'GP-100', defaultTaxCode: 'UST81', defaultUnitPriceMinor: 12000 }];

function renderQuotes(canned: Canned) {
  return render(
    <TillClientProvider client={new TillClient(fakeTransport(canned))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter>
            <Quotes />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('the quote line on the wire', () => {
  it('a picked line goes with its item and the flag; typed text and price win; a typed line is unchanged', () => {
    expect(quoteLinePayload({ itemId: 'i', description: 'Gartenplanung', pickedText: 'Gartenplanung', price: '' })).toEqual({ itemId: 'i', fillFromItem: true });
    expect(quoteLinePayload({ itemId: 'i', description: 'Gartenplanung', pickedText: 'Gartenplanung', price: '', lineId: 'l' })).toEqual({ id: 'l', itemId: 'i', fillFromItem: true });
    expect(quoteLinePayload({ itemId: 'i', description: 'Planung Terrasse', pickedText: 'Gartenplanung', price: '80' })).toEqual({
      itemId: 'i',
      fillFromItem: true,
      description: 'Planung Terrasse',
      unitPriceMinor: 8000,
    });
    expect(quoteLinePayload({ description: 'frei', price: '15' })).toEqual({ description: 'frei', unitPriceMinor: 1500 });
  });
});

describe('Quotes, the shared item picker (D00 S1)', () => {
  it('picking an item sends fillFromItem on quotes_create', async () => {
    const create = vi.fn<CannedHandler>(() => ok({ document: { id: 'q_new' } }));
    renderQuotes({
      quotes_list: ok({ documents: [], truncated: false, total: 0 }),
      list_saved_views: ok({ savedViews: [] }),
      list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Gärtnerei Lindenhof' }] }),
      list_items: ok({ items: ITEMS }),
      quotes_create: create,
    });
    const [open] = await screen.findAllByRole('button', { name: de.quotes.action.create });
    await userEvent.click(open);
    const field = await screen.findByRole('combobox', { name: de.quotes.field.lineDesc });
    await userEvent.type(field, 'garten');
    await userEvent.click(await screen.findByRole('option', { name: /Gartenplanung/ }));
    expect(field).toHaveValue('Gartenplanung');
    await userEvent.click(screen.getByRole('button', { name: de.quotes.editor.save }));
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    expect((create.mock.calls[0][0] as { lines: unknown[] }).lines).toEqual([{ itemId: 'item_plan', fillFromItem: true }]);
  });
});
