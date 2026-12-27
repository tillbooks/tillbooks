import { useState } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { KeyboardProvider } from '../app/keyboard';
import { HeadSearch } from '../components/HeadSearch';
import { OverflowMenu } from '../components/OverflowMenu';
import { Select } from '../components/Select';
import { I18nProvider } from '../i18n';

function Page() {
  const [customer, setCustomer] = useState('');
  const [q, setQ] = useState('');
  return (
    <>
      <output>{useLocation().pathname}</output>
      <button type="button">Knopf</button>
      <Select value={customer} onChange={setCustomer} options={[{ value: 'a', label: 'Bergli' }, { value: 'b', label: 'Gasthof Rössli' }]} ariaLabel="Kunde" />
      <OverflowMenu label="Mehr" items={[{ key: 'g', label: 'Gutschrift', onSelect: () => {} }, { key: 'a', label: 'Ablegen', onSelect: () => {} }]} />
      <HeadSearch value={q} onChange={setQ} label="Suche" />
      <input aria-label="Feld" />
      <textarea aria-label="Notiz" />
      <select aria-label="Liste"><option>Gasthof</option></select>
      <div role="textbox" aria-label="Zelle" contentEditable suppressContentEditableWarning tabIndex={0} />
      <div aria-label="Zelle ohne Rolle" contentEditable suppressContentEditableWarning tabIndex={0} data-testid="cell"><b tabIndex={0}>Betrag</b></div>
      <div role="combobox" aria-label="Suche mit Liste" aria-expanded="false" aria-controls="x" tabIndex={0} />
      <div role="searchbox" aria-label="Suchzeile" tabIndex={0} />
      <div role="spinbutton" aria-label="Menge" aria-valuenow={1} tabIndex={0} />
    </>
  );
}

const show = (extra?: React.ReactNode) =>
  render(
    <I18nProvider>
      <MemoryRouter initialEntries={['/quotes']}>
        <KeyboardProvider><Page />{extra}</KeyboardProvider>
      </MemoryRouter>
    </I18nProvider>,
  );
const path = () => screen.getByRole('status').textContent;

describe('a key typed into a part of the page is that part\'s, never a shortcut', () => {
  it('finds «Gasthof» in the shared dropdown, closed or open, without leaving the page', async () => {
    show();
    const customer = screen.getByRole('combobox', { name: 'Kunde' });
    customer.focus();
    await userEvent.keyboard('gasthof');
    expect(path()).toBe('/quotes');
    await userEvent.keyboard('{Enter}');
    expect(customer).toHaveTextContent('Gasthof Rössli');
    await userEvent.keyboard('gb?/');
    expect(path()).toBe('/quotes');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Suche' })).toBeNull();
  });

  it('keeps the letters of an open menu', async () => {
    show();
    await userEvent.click(screen.getByRole('button', { name: 'Mehr' }));
    screen.getByRole('menuitem', { name: 'Gutschrift' }).focus();
    await userEvent.keyboard('ga');
    expect(path()).toBe('/quotes');
  });

  it.each([['textbox', 'Feld'], ['textbox', 'Notiz'], ['combobox', 'Liste'], ['textbox', 'Zelle'], ['combobox', 'Suche mit Liste'], ['searchbox', 'Suchzeile'], ['spinbutton', 'Menge']] as const)('%s «%s»', async (role, name) => {
    show();
    screen.getByRole(role, { name }).focus();
    await userEvent.keyboard('ga');
    expect(path()).toBe('/quotes');
  });

  it('an editable cell without a role, and what stands in it', async () => {
    show();
    screen.getByText('Betrag').focus();
    await userEvent.keyboard('ga');
    expect(path()).toBe('/quotes');
  });

  it('a drawer over the page keeps its keys, also on a button in it', async () => {
    show(<div role="dialog" aria-modal="true"><button type="button">Im Dialog</button></div>);
    screen.getByRole('button', { name: 'Im Dialog' }).focus();
    await userEvent.keyboard('ga?');
    expect(path()).toBe('/quotes');
  });

  it('still answers on the page itself, and a chord begun there does not end in a field', async () => {
    show();
    screen.getByRole('button', { name: 'Knopf' }).focus();
    await userEvent.keyboard('g');
    screen.getByRole('textbox', { name: 'Feld' }).focus();
    await userEvent.keyboard('x');
    screen.getByRole('button', { name: 'Knopf' }).focus();
    await userEvent.keyboard('a');
    expect(path()).toBe('/quotes');
    await userEvent.keyboard('ga');
    expect(path()).toBe('/attention');
  });
});
