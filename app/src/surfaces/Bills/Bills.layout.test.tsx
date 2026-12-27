/**
 * UI pass 25.11.2026, area 7 (Kreditoren und Zahlungen): the owner's pick A "Liste mit Zeile" and the layout C
 * behind `payables.page_layout`. The page gear's three person keys, the aging tiles with their counts, the row
 * that opens below with the bill's panel, the panel's acts as the engine's verbs (Buchen the one brass click), the
 * side-by-side layout with the original, and the Kreditoren strip across the three routes.
 *
 * Every supplier and figure is the synthetic recording beside this file (`list-vendor-bills.fixture.json`).
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../../i18n';
import { KreditorenNav, activeKreditorenTab } from '../../components/KreditorenNav';
import { BASE, billWith, findBillRow, listFixture, ok, openBillRow, reject, renderBills, writesOf } from './testKit';

const FILES = { files_list_linked: ok({ files: [] }) };

describe('layout A: the page gear and the aging tiles', () => {
  it('the gear offers "Seite zeigen als", the columns and the aging tiles, each with its default chosen', async () => {
    renderBills(BASE);
    await findBillRow('LG-2026-0093');
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    const layout = await screen.findByRole('radiogroup', { name: 'Seite zeigen als' });
    expect(within(layout).getByRole('radio', { name: 'Liste' })).toHaveAttribute('aria-checked', 'true');
    expect(within(layout).getByRole('radio', { name: 'Nebeneinander' })).toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: 'Spalten' })).toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: 'Altersgruppen' })).toBeInTheDocument();
  });

  it('each tile carries the engine figure and how many bills it holds', async () => {
    renderBills(BASE);
    await findBillRow('LG-2026-0093');
    const tiles = [...document.querySelectorAll('.bills-aging-band')].map((band) => [
      band.querySelector('dt')?.textContent,
      band.querySelector('.bills-aging-count')?.textContent,
    ]);
    expect(tiles).toEqual([
      ['Nicht fällig', '1 Rechnung'],
      ['1 bis 30 Tage', '2 Rechnungen'],
      ['31 bis 60 Tage', '0 Rechnungen'],
      ['61 bis 90 Tage', '0 Rechnungen'],
      ['Über 90 Tage', '1 Rechnung'],
    ]);
  });

  it('payables.aging = hide drops the tiles; payables.columns = all adds account, reference and gross', async () => {
    renderBills(BASE, '/bills', undefined, { 'payables.aging': 'hide', 'payables.columns': 'all' });
    const row = await findBillRow('LG-2026-0093');
    expect(document.querySelector('.bills-aging')).toBeNull();
    expect(screen.getByRole('columnheader', { name: 'Konto' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: /^Referenz/ })).toBeInTheDocument();
    expect(within(row).getByText('LG-2026-0093')).toBeInTheDocument();
  });
});

describe('layout A: the panel acts are the engine verbs', () => {
  it('Buchen on a draft is the one brass button and posts it once', async () => {
    const calls = renderBills({ ...BASE, post_vendor_bill: ok({ vendorBillId: 'vbill_1', entryId: 'je_1' }) });
    const panel = await openBillRow('LG-2026-0107');
    const post = within(panel).getByRole('button', { name: 'Buchen' });
    expect(post).toHaveClass('btn--primary');
    expect(panel.querySelectorAll('.btn--primary')).toHaveLength(1);
    await userEvent.click(post);
    await waitFor(() => expect(writesOf(calls, 'post_vendor_bill')).toHaveLength(1));
    expect(writesOf(calls, 'post_vendor_bill')[0]).toMatchObject({ workspaceId: 'ws_test', vendorBillId: 'vbill_1' });
    expect(typeof writesOf(calls, 'post_vendor_bill')[0]?.idempotencyKey).toBe('string');
  });

  it('a draft the engine wants approved opens the editor, where the second person approves', async () => {
    renderBills({ ...BASE, post_vendor_bill: reject({ error: 'needs_approval' }) });
    const panel = await openBillRow('LG-2026-0107');
    await userEvent.click(within(panel).getByRole('button', { name: 'Buchen' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('a posted bill has no brass: the run, the hold and the hand payment are quiet', async () => {
    renderBills(BASE);
    const panel = await openBillRow('LG-2026-0093');
    expect(panel.querySelector('.btn--primary')).toBeNull();
    expect(within(panel).getByRole('button', { name: 'In den Zahlungslauf' })).toBeInTheDocument();
    // The booking in Soll and Haben is the engine's net, tax and gross.
    const booking = within(panel).getByRole('table', { name: 'Buchung' });
    expect(booking).toHaveTextContent('Vorsteuer VST-M');
    expect(booking).toHaveTextContent('Kreditoren');
  });

  it('Sperren asks its reason in place and sends it', async () => {
    const calls = renderBills({ ...BASE, settings_get: (input: Record<string, unknown>) => ok({ setting: input.key === 'bills.hold_reason' ? { key: 'bills.hold_reason', value: 'typed' } : { key: 'audit.ask_reason', value: 'never' } }), set_vendor_bill_hold: ok({ vendorBillId: 'vbill_2' }) });
    const panel = await openBillRow('LG-2026-0093');
    await userEvent.click(within(panel).getByRole('button', { name: 'Sperren' }));
    await userEvent.type(within(panel).getByRole('textbox', { name: 'Grund der Sperre' }), 'Mängel an der Lieferung');
    await userEvent.click(within(panel).getByRole('button', { name: 'Sperren' }));
    await waitFor(() => expect(writesOf(calls, 'set_vendor_bill_hold')).toHaveLength(1));
    expect(writesOf(calls, 'set_vendor_bill_hold')[0]).toMatchObject({ vendorBillId: 'vbill_2', hold: true, reason: 'Mängel an der Lieferung' });
  });

  it('a held bill shows its reason, and Sperre aufheben frees it', async () => {
    const calls = renderBills({
      ...BASE,
      list_vendor_bills: ok(billWith('vbill_2', { holdReason: 'Lieferant zahlt zurück' })),
      set_vendor_bill_hold: ok({ vendorBillId: 'vbill_2' }),
    });
    const panel = await openBillRow('LG-2026-0093');
    expect(within(panel).getByRole('note')).toHaveTextContent('Gesperrt: Lieferant zahlt zurück');
    expect(within(panel).queryByRole('button', { name: 'In den Zahlungslauf' })).not.toBeInTheDocument();
    await userEvent.click(within(panel).getByRole('button', { name: 'Sperre aufheben' }));
    await waitFor(() => expect(writesOf(calls, 'set_vendor_bill_hold')[0]).toMatchObject({ vendorBillId: 'vbill_2', hold: false }));
  });

  it('the Original icon reads the bill’s linked files', async () => {
    const calls = renderBills({ ...BASE, ...FILES });
    const panel = await openBillRow('LG-2026-0093');
    await userEvent.click(within(panel).getByRole('button', { name: 'Original' }));
    await waitFor(() => expect(writesOf(calls, 'files_list_linked')[0]).toMatchObject({ entityKind: 'vendor_bill', entityId: 'vbill_2' }));
  });
});

describe('layout C: the list beside the bill (payables.page_layout = side)', () => {
  it('lists every answered bill as one button, and shows the aging until one is chosen', async () => {
    renderBills({ ...BASE, ...FILES }, '/bills', undefined, { 'payables.page_layout': 'side' });
    const row = await screen.findByRole('button', { name: 'Rechnung LG-2026-0093 öffnen' });
    expect(row).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('table', { name: 'Liste der Kreditorenrechnungen' })).not.toBeInTheDocument();
    expect(document.querySelector('.bills-side-idle .bills-aging')).not.toBeNull();
  });

  it('a chosen bill opens beside the list with its original, facts, booking and acts', async () => {
    const calls = renderBills({ ...BASE, ...FILES }, '/bills', undefined, { 'payables.page_layout': 'side' });
    await userEvent.click(await screen.findByRole('button', { name: 'Rechnung LG-2026-0093 öffnen' }));
    const pane = await screen.findByRole('region', { name: 'Rechnung LG-2026-0093' });
    expect(within(pane).getByRole('table', { name: 'Buchung' })).toBeInTheDocument();
    expect(within(pane).getByRole('button', { name: 'In den Zahlungslauf' })).toBeInTheDocument();
    // The original is drawn beside the fields, so the panel carries no Original toggle of its own.
    expect(within(pane).queryByRole('button', { name: 'Original' })).not.toBeInTheDocument();
    await waitFor(() => expect(writesOf(calls, 'files_list_linked')[0]).toMatchObject({ entityKind: 'vendor_bill', entityId: 'vbill_2' }));
    expect(screen.getByRole('button', { name: 'Rechnung LG-2026-0093 öffnen' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('an empty answer still offers its way forward', async () => {
    renderBills({ ...BASE, list_vendor_bills: ok({ ...listFixture, bills: [], total: 0 }) }, '/bills', undefined, { 'payables.page_layout': 'side' });
    expect(await screen.findByText('Noch keine Lieferantenrechnungen.')).toBeInTheDocument();
  });
});

describe('the Kreditoren strip across the three routes', () => {
  const strip = (route: string) =>
    render(
      <MemoryRouter initialEntries={[route]}>
        <I18nProvider>
          <KreditorenNav />
        </I18nProvider>
      </MemoryRouter>,
    );

  it('names the four places and marks the current one', () => {
    strip('/capture-inbox');
    const nav = screen.getByRole('navigation', { name: 'Kreditoren' });
    expect(within(nav).getAllByRole('link').map((a) => a.textContent)).toEqual(['Rechnungen', 'Belegeingang', 'Zahlungen', 'Gutschriften und Anzahlungen']);
    expect(within(nav).getByRole('link', { name: 'Belegeingang' })).toHaveAttribute('aria-current', 'page');
  });

  it('the credit notes and the Anzahlungen are one place of /bills', () => {
    expect(activeKreditorenTab('/bills', '?tab=credits')).toBe('credits');
    expect(activeKreditorenTab('/bills', '?tab=prepayments')).toBe('credits');
    expect(activeKreditorenTab('/bills', '?tab=overdue')).toBe('bills');
    expect(activeKreditorenTab('/creditor-payments', '')).toBe('payments');
    expect(activeKreditorenTab('/journal', '')).toBeNull();
  });
});
