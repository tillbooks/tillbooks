/**
 * D00 US-D00.25: the item page's Verlauf. The rows read as words (field, before, after, who), the undo icon stands
 * only where it does something and only for a person who may edit, a later change asks first, a reason is asked where
 * the company wants one, and an older book still shows its creation day. Synthetic data only.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { ItemHistory } from './ItemHistory';
import type { Item } from './model';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const refuse = (error: string, more: Record<string, unknown> = {}): RestResponse => ({ status: 400, body: { ok: false, error, ...more } });

const BENCH: Item = { id: 'it_bench', name: 'Hobelbank Buche', defaultUnitPriceMinor: 39000, currency: 'CHF', createdAt: '2026-03-02T09:00:00.000Z' };

const base = { itemId: 'it_bench', kind: 'changed', actor: 'user_1', verb: 'update_item', origin: 'seat', originRef: 'rest', proposedBy: null, changeSet: 's', reason: null, restores: null, restorable: true, group: 'prices' };
const PRICE = { ...base, id: 'e3', field: 'defaultUnitPriceMinor', oldValue: 39000, newValue: 3900, oldCurrency: 'CHF', newCurrency: 'CHF', currencyNow: 'CHF', at: '2026-07-16T09:00:00.000Z' };
const KIND = { ...base, id: 'e2', field: 'stockType', oldValue: 'not_stocked', newValue: 'stocked', at: '2026-07-10T09:00:00.000Z', actor: 'user_2', origin: 'release', proposedBy: 'agent', restorable: false };
const CREATED = { ...base, id: 'e1', kind: 'created', field: null, oldValue: null, newValue: null, at: '2026-03-02T09:00:00.000Z', restorable: false };

function renderHistory(handlers: Record<string, (input: Record<string, unknown>) => RestResponse>, canManage = true, unsaved: string[] = []) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const onRestored = vi.fn();
  const onError = vi.fn();
  const client = new TillClient(async (action, input) => {
    calls.push({ action, input });
    return handlers[action]?.(input) ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
  });
  render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_beispiel">
          <ItemHistory workspaceId="ws_beispiel" item={BENCH} items={[BENCH]} accounts={[]} categories={[]} canManage={canManage} unsaved={unsaved} onRestored={onRestored} onError={onError} />
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { restores: () => calls.filter((c) => c.action === 'item_history_restore').map((c) => c.input), calls, onRestored, onError };
}

const page = (entries: unknown[], nextBefore: string | null = null) => () => ok({ entries, nextBefore, withheld: [] });
const undo = () => screen.findByRole('button', { name: 'Zurücksetzen' });

describe('the Verlauf of an item', () => {
  it('reads as words, names who, and offers the undo only where it does something', async () => {
    const h = renderHistory({ item_history: page([PRICE, KIND, CREATED]), item_history_restore: () => ok({ changed: true }) });
    const rows = within(await screen.findByTestId('item-history'));
    const line = (el: HTMLElement) => el.closest('.item-timeline__row');
    expect(line(await rows.findByText(/Verkaufspreis: CHF 390\.00 → CHF 39\.00/))).toHaveTextContent(/16\.07\.2026, \d\d:\d\d · Person 1/);
    expect(line(rows.getByText(/Lagerart: Nicht am Lager → Am Lager/))).toHaveTextContent('Vorschlag des Agenten, freigegeben von Person 2');
    expect(rows.getAllByText(/angelegt/)).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Zurücksetzen' })).toHaveLength(1);
    await userEvent.click(await undo());
    await waitFor(() => expect(h.onRestored).toHaveBeenCalledTimes(1));
    expect(h.restores()).toEqual([{ workspaceId: 'ws_beispiel', itemId: 'it_bench', entryId: 'e3', idempotencyKey: expect.any(String) }]);
  });

  it('says beside the button what the amount would stand in, and names no creation while the list is on its way', async () => {
    let answer: (r: RestResponse) => void = () => undefined;
    const wait = new Promise<RestResponse>((done) => (answer = done));
    renderHistory({ item_history: () => wait as unknown as RestResponse });
    expect(screen.getByTestId('item-history')).toBeEmptyDOMElement();
    answer(ok({ entries: [{ ...PRICE, currencyNow: 'EUR' }], nextBefore: null, withheld: [] }));
    await userEvent.hover(await undo());
    expect(await screen.findByText(/Verkaufspreis: EUR\s390\.00/)).toBeInTheDocument();
    expect(screen.getByText(/CHF\s390\.00 → CHF\s39\.00/)).toBeInTheDocument();
  });

  it('cuts a long text at a word and opens it on a click', async () => {
    const long = `${'Muster '.repeat(12)}Ende`;
    renderHistory({ item_history: page([{ ...PRICE, field: 'description', oldValue: 'kurz', newValue: long }]) });
    const line = await screen.findByRole('button', { name: /Beschreibung: kurz → Muster .*Muster…$/ });
    expect(line).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(line);
    expect(line).toHaveTextContent(`Beschreibung: kurz → ${long}`);
  });

  it('says day, time and person on every line, also for changes that share them (S21)', async () => {
    renderHistory({ item_history: page([PRICE, { ...PRICE, id: 'e2b', field: 'name', oldValue: 'Bank', newValue: 'Hobelbank Buche' }, KIND]) });
    const list = await screen.findByTestId('item-history');
    await within(list).findByText(/Bezeichnung: Bank → Hobelbank Buche/);
    expect(within(list).getAllByText(/^16\.07\.2026, \d\d:\d\d · Person 1$/)).toHaveLength(2);
  });

  it('every amount reads in the currency the engine names for it: the cost in the company\'s, the price in the item\'s of that day', async () => {
    const list = [{ ...PRICE, field: 'costPriceMinor', oldValue: 9600, newValue: 5000 }, { ...KIND, field: 'currency', oldValue: 'EUR', newValue: 'CHF' }, { ...PRICE, id: 'e0', changeSet: 'old', field: 'costPriceMinor', oldValue: 9000, newValue: 9600 }, { ...PRICE, id: 'e-1', changeSet: 'older', oldCurrency: 'EUR', newCurrency: 'EUR' }];
    renderHistory({ item_history: page(list) });
    const rows = within(await screen.findByTestId('item-history'));
    expect(await rows.findByText(/Einstandspreis: CHF 90\.00 → CHF 96\.00/)).toBeInTheDocument();
    expect(rows.getByText(/Einstandspreis: CHF 96\.00 → CHF 50\.00/)).toBeInTheDocument();
    // The price goes by the item: before the change of its currency it was in EUR.
    expect(rows.getByText(/Verkaufspreis: EUR 390\.00 → EUR 39\.00/)).toBeInTheDocument();
  });

  it('asks before it overwrites a later change; no leaves it alone, yes confirms', async () => {
    const h = renderHistory({
      item_history: page([PRICE]),
      item_history_restore: (i) => (i.confirmChanged === 'e9' ? ok({ changed: true }) : refuse('history_field_changed', { currency: 'CHF', current: 41000, alsoChanged: [], confirm: 'confirmChanged', latestEntryId: 'e9' })),
    });
    await userEvent.click(await undo());
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Verkaufspreis wurde seither geändert, jetzt CHF 410.00. Auf CHF 390.00 zurücksetzen?');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    expect(h.restores()).toHaveLength(1);
    await userEvent.click(await undo());
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Zurücksetzen' }));
    await waitFor(() => expect(h.onRestored).toHaveBeenCalledTimes(1));
    expect(h.restores().at(-1)).toMatchObject({ confirmChanged: 'e9' });
    expect(h.onError).not.toHaveBeenCalledWith(expect.objectContaining({ ok: false }));
  });

  it('asks for a reason where the company wants one, and sends it', async () => {
    const h = renderHistory({
      item_history: page([PRICE]),
      item_history_restore: (i) =>
        i.confirmChanged !== 'e9' ? refuse('history_field_changed', { currency: 'CHF', current: 41000, alsoChanged: ['currency'], confirm: 'confirmChanged', latestEntryId: 'e9' }) : i.reason === undefined ? refuse('reason_required') : ok({ changed: true }),
    });
    await userEvent.click(await undo());
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Seither anders: Währung. Verkaufspreis von CHF 410.00 trotzdem auf CHF 390.00 zurücksetzen?');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Zurücksetzen' }));
    await userEvent.type(await screen.findByRole('textbox', { name: 'Grund' }), 'Tippfehler{Enter}');
    await waitFor(() => expect(h.onRestored).toHaveBeenCalledTimes(1));
    expect(h.restores().at(-1)).toMatchObject({ confirmChanged: 'e9', reason: 'Tippfehler' });
  });

  it('hands any other refusal to the page', async () => {
    const h = renderHistory({ item_history: page([PRICE]), item_history_restore: () => refuse('sku_taken') });
    await userEvent.click(await undo());
    await waitFor(() => expect(h.onError).toHaveBeenLastCalledWith(expect.objectContaining({ error: 'sku_taken' })));
    expect(h.onRestored).not.toHaveBeenCalled();
  });

  it('a change between the question and the yes is asked again, with the value then', async () => {
    let now = { current: 41000, latestEntryId: 'e9' };
    const h = renderHistory({
      item_history: page([PRICE]),
      item_history_restore: (i) => (i.confirmChanged === now.latestEntryId ? ok({ changed: true }) : refuse('history_field_changed', { currency: 'CHF', ...now, alsoChanged: [], confirm: 'confirmChanged' })),
    });
    await userEvent.click(await undo());
    const dialog = await screen.findByRole('alertdialog');
    now = { current: 42000, latestEntryId: 'e10' };
    await userEvent.click(within(dialog).getByRole('button', { name: 'Zurücksetzen' }));
    await waitFor(() => expect(screen.getByRole('alertdialog')).toHaveTextContent('jetzt CHF 420.00'));
    expect(h.onRestored).not.toHaveBeenCalled();
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Zurücksetzen' }));
    await waitFor(() => expect(h.onRestored).toHaveBeenCalledWith(null));
    expect(h.restores().map((r) => r.confirmChanged)).toEqual([undefined, 'e9', 'e10']);
  });

  it('a field with unsaved typing asks first, names both values, and no leaves everything alone', async () => {
    const h = renderHistory({ item_history: page([PRICE]), item_history_restore: () => ok({ changed: true }) }, true, ['defaultUnitPriceMinor']);
    await userEvent.click(await undo());
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Verkaufspreis hat eine ungespeicherte Eingabe, sie geht verloren. Verkaufspreis von CHF 39.00 auf CHF 390.00 zurücksetzen?');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    expect(h.restores()).toHaveLength(0);
    await userEvent.click(await undo());
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Zurücksetzen' }));
    await waitFor(() => expect(h.onRestored.mock.calls).toEqual([['defaultUnitPriceMinor']]));
    expect(h.restores()[0]).not.toHaveProperty('confirmChanged');
  });

  it('a history that could not be read says so and is read again on request', async () => {
    let up = false;
    renderHistory({ item_history: () => (up ? page([PRICE])() : { status: 503, body: { ok: false, error: 'store_busy' } }) });
    const alert = await screen.findByRole('alert');
    expect(screen.queryByText(/angelegt/)).toBeNull();
    up = true;
    await userEvent.click(within(alert).getByRole('button'));
    expect(await screen.findByText(/390\.00 → CHF 39\.00/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a person who may only read sees the rows and no undo', async () => {
    renderHistory({ item_history: page([PRICE]) }, false);
    expect(await screen.findByText(/Verkaufspreis: CHF 390\.00/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Zurücksetzen' })).toBeNull();
  });

  it('pages back, and an older book ends with the creation day of the record', async () => {
    const h = renderHistory({ item_history: (i) => (i.before === 'e3' ? ok({ entries: [KIND], nextBefore: null }) : ok({ entries: [PRICE], nextBefore: 'e3' })) });
    const more = await screen.findByRole('button', { name: 'Ältere anzeigen' });
    expect(screen.queryByText(/angelegt/)).toBeNull();
    await userEvent.click(more);
    expect(await screen.findByText(/Lagerart/)).toBeInTheDocument();
    expect(screen.getByText(/angelegt/)).toHaveTextContent('02.03.2026');
    expect(h.calls.filter((c) => c.action === 'item_history').map((c) => c.input.limit)).toEqual([10, 10]);
    expect(screen.queryByRole('button', { name: 'Ältere anzeigen' })).toBeNull();
  });
});
