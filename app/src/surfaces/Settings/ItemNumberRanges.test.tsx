/**
 * D00 US-D00.71: the ranges of automatic item numbers in the settings. Every change goes out as one text the engine reads,
 * a line names what the range is for and the number it gives next, and the last range stays. Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { parseItemNumberRanges } from '../../../../src/core/sales/itemNumberRanges.js';
import { ItemNumberRanges, itemNumberRangeWords } from './ItemNumberRanges';

function show(start: string, disabled = false, engine: { next?: number; gone?: string; saveMs?: number; readMs?: number; refuse?: boolean; bare?: boolean } = {}) {
  const sent: string[] = [];
  let stored = start;
  const transport: Transport = async (action): Promise<RestResponse> => {
    if (action === 'item_categories_list') return { status: 200, body: { ok: true, categories: [{ id: 'c1', name: 'Ersatzteile' }] } } as RestResponse;
    if (action !== 'item_number_ranges') return { status: 404, body: { ok: false, error: 'unknown_action' } } as RestResponse;
    if (engine.readMs !== undefined) await new Promise((r) => setTimeout(r, engine.readMs));
    if (engine.bare === true) return { status: 200, body: { ok: true } } as RestResponse;
    const ranges = parseItemNumberRanges(stored);
    if (!Array.isArray(ranges)) throw new Error('the control sent a text the engine cannot read');
    return { status: 200, body: { ok: true, auto: true, nextNumber: null, ranges: ranges.map((r) => ({ ...r, ...(r.for === 'category' ? { categoryName: r.categoryId === engine.gone ? null : 'Ersatzteile' } : {}), nextNumber: `${r.prefix}${String(engine.next ?? r.start ?? 13).padStart(r.digits, '0')}` })) } } as unknown as RestResponse;
  };
  function Host() {
    const [value, setValue] = useState(start);
    const [held, setHeld] = useState(start);
    const done = (v: string) => {
      if (engine.refuse === true) return setValue(stored);
      stored = v;
      setHeld(v);
    };
    const change = (v: string) => {
      sent.push(v);
      setValue(v);
      if (engine.saveMs === undefined) done(v);
      else setTimeout(() => done(v), engine.saveMs);
    };
    return <ItemNumberRanges value={value} stored={held} version={null} label="Nummernkreise" disabled={disabled} onChange={change} />;
  }
  render(
    <MemoryRouter>
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <Host />
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>,
  );
  return sent;
}

describe('ItemNumberRanges', () => {
  it('names each range by its items and its next number, a category by its name', async () => {
    show('category:c1=E-####@200,service=D-###,*=####');
    expect(await screen.findByRole('button', { name: /Ersatzteile\s*Kategorie\s*E-0200/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Dienstleistungen\s*Art\s*D-013/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Übrige Artikel\s*0013/ })).toBeInTheDocument();
    expect(screen.queryByText(/c1|#/)).toBeNull();
  });

  it('an answer that carries no ranges leaves the stored ranges on the page instead of taking the page down', async () => {
    show('*=A-####', false, { bare: true });
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(screen.getByRole('button', { name: /Alle Artikel/ })).toBeInTheDocument();
  });

  it('saves the prefix, the digits and the next number, each on Enter or on leaving it', async () => {
    const sent = show('*=####');
    await userEvent.click(await screen.findByRole('button', { name: /Alle Artikel\s*0013/ }));
    await userEvent.type(screen.getByLabelText('Präfix'), 'A-{Enter}');
    expect(sent).toEqual(['*=A-####']);
    await userEvent.clear(screen.getByLabelText('Stellen'));
    await userEvent.type(screen.getByLabelText('Stellen'), '5');
    await userEvent.tab();
    expect(sent.at(-1)).toBe('*=A-#####');
    await waitFor(() => expect(screen.getByLabelText('Nächste Nummer')).toHaveValue('13'));
    await userEvent.clear(screen.getByLabelText('Nächste Nummer'));
    await userEvent.type(screen.getByLabelText('Nächste Nummer'), '500{Enter}');
    expect(sent.at(-1)).toBe('*=A-#####@500');
    expect(sent).toHaveLength(3);
  });

  it('a next number that was given already goes back to the one that comes, and leaving the field sends nothing again', async () => {
    const sent = show('*=A-####', false, { next: 14 });
    await userEvent.click(await screen.findByRole('button', { name: /Alle Artikel\s*A-0014/ }));
    const next = screen.getByLabelText('Nächste Nummer');
    await userEvent.clear(next);
    await userEvent.type(next, '5{Enter}');
    await waitFor(() => expect(next).toHaveValue('14'));
    await userEvent.tab();
    expect(sent).toEqual(['*=A-####@5']);
    await userEvent.clear(next);
    await userEvent.type(next, '5{Enter}');
    expect(next, 'the same start again changes nothing').toHaveValue('14');
    expect(sent).toHaveLength(1);
  });

  it('leaving the field while the save is on its way sends nothing twice, and what is typed since stays', async () => {
    const sent = show('*=A-####', false, { saveMs: 60, readMs: 20 });
    await userEvent.click(await screen.findByRole('button', { name: /Alle Artikel\s*A-0013/ }));
    const next = screen.getByLabelText('Nächste Nummer');
    await userEvent.clear(next);
    await userEvent.type(next, '20{Enter}');
    fireEvent.blur(next);
    expect(sent).toEqual(['*=A-####@20']);
    fireEvent.change(next, { target: { value: '200' } });
    await screen.findByRole('button', { name: /Alle Artikel\s*A-0020/ });
    expect(next).toHaveValue('200');
    fireEvent.blur(next);
    expect(sent).toEqual(['*=A-####@20', '*=A-####@200']);
  });

  it('shows the sent number until the engine answers', async () => {
    show('*=A-####', false, { saveMs: 60, readMs: 20 });
    await userEvent.click(await screen.findByRole('button', { name: /A-0013/ }));
    const next = screen.getByLabelText('Nächste Nummer');
    const seen = new Set<string>();
    fireEvent.change(next, { target: { value: '20' } });
    fireEvent.blur(next);
    fireEvent.blur(next);
    const watch = setInterval(() => seen.add((next as HTMLInputElement).value), 5);
    await screen.findByRole('button', { name: /A-0020/ });
    clearInterval(watch);
    expect([...seen]).toEqual(['20']);
  });

  it('goes back when the save is refused', async () => {
    show('*=A-####', false, { saveMs: 30, readMs: 5, refuse: true });
    await userEvent.click(await screen.findByRole('button', { name: /A-0013/ }));
    const next = screen.getByLabelText('Nächste Nummer');
    fireEvent.change(next, { target: { value: '20' } });
    fireEvent.blur(next);
    await waitFor(() => expect(next).toHaveValue('13'));
  });

  it('a range whose category was deleted says so', async () => {
    show('category:c9=E-####,*=####', false, { gone: 'c9' });
    expect(await screen.findByRole('button', { name: /Gelöschte Kategorie/ })).toBeInTheDocument();
  });

  it('sends nothing for a value that does not fit, and shows the one that holds again', async () => {
    const sent = show('*=A-####');
    await userEvent.click(await screen.findByRole('button', { name: /Alle Artikel/ }));
    const prefix = screen.getByLabelText('Präfix');
    await userEvent.clear(prefix);
    await userEvent.type(prefix, 'A#{Enter}');
    expect(prefix).toHaveValue('A-');
    const digits = screen.getByLabelText('Stellen');
    await userEvent.clear(digits);
    await userEvent.type(digits, '0{Enter}');
    expect(digits).toHaveValue('4');
    expect(sent).toEqual([]);
  });

  it('adds a range for what has none yet, before the one for every item, and takes one away; the last one stays', async () => {
    const sent = show('*=####');
    await userEvent.click(await screen.findByRole('button', { name: /Alle Artikel/ }));
    expect(screen.queryByRole('button', { name: /entfernen/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /hinzufügen/ }));
    await userEvent.click(screen.getByRole('combobox', { name: 'Gilt für' }));
    expect(screen.queryByRole('option', { name: 'Alle Artikel' })).toBeNull();
    await userEvent.click(screen.getByRole('option', { name: 'Ersatzteile' }));
    expect(sent).toEqual(['category:c1=####,*=####']);
    await userEvent.click(await screen.findByRole('button', { name: /entfernen/ }));
    expect(sent.at(-1)).toBe('*=####');
  });

  it('without the right to change it: the ranges read, no field takes a value and nothing can be added', async () => {
    show('*=####,service=D-###', true);
    const lines = await screen.findAllByRole('button', { name: /Artikel|Dienstleistungen/ });
    expect(lines.map((b) => b.querySelector('.settings-range-for')?.textContent), 'in the order an item asks').toEqual(['DienstleistungenArt', 'Übrige Artikel']);
    await userEvent.click(await screen.findByRole('button', { name: /Übrige Artikel/ }));
    expect(screen.getByLabelText('Präfix')).toBeDisabled();
    expect(screen.queryByRole('button', { name: /hinzufügen|entfernen/ })).toBeNull();
  });

  it('reads as words in the history', () => {
    const t = (key: string) => ({ all: 'Alle Artikel', service: 'Dienstleistungen', category: 'Kategorie', rest: 'Übrige Artikel' })[key.split('.').at(-1) as 'all'] ?? key;
    expect(itemNumberRangeWords('*=A-####,service=D-###@100,category:c1=E##', t)).toBe('Kategorie E01, Dienstleistungen D-100, Übrige Artikel A-0001');
  });
});
