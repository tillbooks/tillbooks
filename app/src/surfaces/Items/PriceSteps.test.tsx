/**
 * D04.1 (US-D04.1): the price of a line opens its steps. The fixture is an answer of `price_explain` over a synthetic
 * book (an order line, a customer's list with a price group and a break, a segment list), stored as the engine gave it.
 */
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient } from '../../lib/client';
import { CapabilitiesContext } from '../../lib/capabilities';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PriceSteps } from './PriceSteps';
import answer from './price-explain.fixture.json';

function show({ body = answer as Record<string, unknown>, status = 200, may = true, itemId = 'item_1' as string | null } = {}) {
  const asked: unknown[] = [];
  const client = new TillClient(async (action, input) => {
    asked.push([action, (input as { lineId?: string }).lineId]);
    return { status, body: body as never };
  });
  render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_1">
          <CapabilitiesContext.Provider value={{ can: () => may } as never}>
            <PriceSteps lineId="l1" itemId={itemId} priceMinor={3330} currency="CHF" />
          </CapabilitiesContext.Provider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return asked;
}

describe('PriceSteps', () => {
  it('opens below the price with the steps, the price and what did not count, and asks nothing before', async () => {
    const asked = show();
    expect(asked).toEqual([]);
    const button = screen.getByRole('button', { name: /33\.30/ });
    fireEvent.click(button);
    const card = await screen.findByRole('dialog', { name: 'Erfasste Preise' });
    expect(asked).toEqual([['price_explain', 'l1']]);
    await waitFor(() => expect(card.textContent).toContain('Preisliste Muster Bau, Preisgruppe'));
    expect(card.textContent).toContain('Artikelpreis');
    expect(card.textContent).toContain('−10 %');
    expect(card.textContent).toContain('33.30');
    expect(card.textContent).toContain('Preisliste Gastro');
    expect(card.textContent).toContain('genauerer Preis gilt');
    // The line agrees with the prices: no sentence says so.
    expect(card.textContent).not.toContain('Entspricht');
  });

  it('names the steps kept with the line «Berechnung», with the day they were worked out for', async () => {
    const words = { en: 'Calculated for 16.07.2026 and 3 piece', de: 'Berechnet für den 16.07.2026 und 3 piece' };
    show({ body: { ...answer, from: 'stored', line: { state: 'priced', words } } });
    fireEvent.click(screen.getByRole('button', { name: /33\.30/ }));
    const card = await screen.findByRole('dialog', { name: 'Berechnung' });
    expect(card.textContent).toContain(words.de);
  });

  it('closes on Escape and hands the focus back', async () => {
    show();
    const button = screen.getByRole('button', { name: /33\.30/ });
    fireEvent.click(button);
    await screen.findByRole('dialog');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('says what is known when the line differs from the prices', async () => {
    const words = { en: 'x', de: 'Auf der Zeile stehen 33.30. Die erfassten Preise ergeben für den 23.12.2026 jetzt 40.00' };
    show({ body: { ...answer, line: { ...answer.line, state: 'differs', words } } });
    fireEvent.click(screen.getByRole('button'));
    await screen.findByText(words.de);
    // The steps are what the prices say today, not how this line came about.
    expect(screen.getByRole('dialog', { name: 'Erfasste Preise' })).toBeTruthy();
  });

  it('names a refusal in words', async () => {
    show({ body: { ok: false, error: 'not_found' }, status: 404 });
    fireEvent.click(screen.getByRole('button'));
    await screen.findByRole('alert');
    expect(screen.getByRole('dialog', { name: 'Erfasste Preise' })).toBeTruthy();
  });

  it('is plain text without the right', () => {
    show({ may: false });
    expect(screen.queryByRole('button')).toBeNull();
    expect(document.body.textContent).toContain('33.30');
  });

  it('is plain text on a line without an item', () => {
    show({ itemId: null });
    expect(screen.queryByRole('button')).toBeNull();
  });
});
