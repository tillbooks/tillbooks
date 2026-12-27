/** US-A07.18: the row says what is in force and what comes next; the dialog offers only days a rhythm can start on. */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../../i18n';
import { ALLOW_ALL, CapabilitiesContext } from '../../lib/capabilities';
import { TillClient, type RestResponse } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { FilingRhythm } from './FilingRhythm';
import { readConfig } from './model';

vi.mock('../../lib/bookDay', async (real) => ({ ...(await real<object>()), bookToday: () => '2026-10-20' }));

type Config = Record<string, unknown>;
const QUARTERS = ['2026-10-01', '2027-01-01', '2027-04-01', '2027-07-01', '2027-10-01'];
const STARTS = { statutory: QUARTERS, monthly: QUARTERS, annual: ['2027-01-01'] };
const BACK = { rhythm: 'statutory', validFrom: '2027-01-01' };
const QUARTERLY: Config = { method: 'effektiv', filingRhythm: { rhythm: 'statutory', validFrom: null }, comingFilingRhythms: [], filingRhythmStarts: STARTS };

function mount(config: Config, answer: (input: Record<string, unknown>) => RestResponse = () => ({ status: 200, body: { ok: true, dropped: [], undo: BACK } }), can = true) {
  const sent: Record<string, unknown>[] = [];
  let stored = config;
  const client = new TillClient(async (action, input) => {
    if (action === 'vat_config') return { status: 200, body: { ok: true, config: stored } };
    sent.push({ action, ...input });
    const r = answer(input);
    if ((r.body as { ok?: boolean }).ok === true) stored = { ...stored, comingFilingRhythms: [{ rhythm: input.rhythm, validFrom: input.validFrom }] };
    return r;
  });
  const row = (
    <MemoryRouter>
      <I18nProvider initialLocale="de-CH">
        <TillClientProvider client={client}>
          <CapabilitiesContext.Provider value={can ? ALLOW_ALL : { ...ALLOW_ALL, can: () => false }}>
            <FilingRhythm workspaceId="ws_1" method={config.method as 'saldo' | 'effektiv'} initial={readConfig({ config }).filing} info={null} />
          </CapabilitiesContext.Provider>
        </TillClientProvider>
      </I18nProvider>
    </MemoryRouter>
  );
  render(row);
  return sent;
}

async function choose(user: ReturnType<typeof userEvent.setup>, field: RegExp, option: string) {
  await user.click(within(screen.getByRole('dialog')).getByRole('combobox', { name: field }));
  await user.click(await screen.findByRole('option', { name: option }));
}

describe('US-A07.18: the filing rhythm', () => {
  it('offers the days the engine names for a rhythm, and no other', async () => {
    const user = userEvent.setup();
    mount(QUARTERLY);
    await user.click(await screen.findByRole('button', { name: 'Bearbeiten' }));
    await choose(user, /Rhythmus/, 'Jährlich');
    await user.click(screen.getByRole('combobox', { name: /Gültig ab/ }));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['01.01.2027']);
  });

  it('records a yearly filing from the next year on and shows it beside the rhythm in force', async () => {
    const user = userEvent.setup();
    const sent = mount(QUARTERLY);
    expect(await screen.findByText('Vierteljährlich')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Bearbeiten' }));
    await choose(user, /Rhythmus/, 'Jährlich');
    expect(screen.getByRole('combobox', { name: /Gültig ab/ })).toHaveTextContent('01.01.2027');
    await user.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(await screen.findByText('· Jährlich ab 01.01.2027')).toBeInTheDocument();
    expect(sent).toMatchObject([{ action: 'vat_filing_rhythm_set', rhythm: 'annual', validFrom: '2027-01-01' }]);
    expect(screen.getByText('Vierteljährlich')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
    expect(await screen.findByText('Vierteljährlich ab 01.01.2027')).toBeInTheDocument();
    expect(sent[1]).toMatchObject({ rhythm: 'statutory', validFrom: '2027-01-01' });
  });

  it('moves a recorded change instead of adding to it, and saves nothing that already stands', async () => {
    const user = userEvent.setup();
    const undo = { rhythm: 'monthly', validFrom: '2027-01-01', replaces: '2027-04-01' };
    const sent = mount({ ...QUARTERLY, comingFilingRhythms: [{ rhythm: 'monthly', validFrom: '2027-01-01' }] }, () => ({ status: 200, body: { ok: true, dropped: [], undo } }));
    await user.click(await screen.findByRole('button', { name: 'Bearbeiten' }));
    expect(screen.getByRole('combobox', { name: /Rhythmus/ })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(sent).toEqual([]);
    await choose(user, /Gültig ab/, '01.04.2027');
    await user.click(screen.getByRole('button', { name: 'Speichern' }));
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await screen.findByText('Monatlich ab 01.01.2027');
    expect(sent).toMatchObject([
      { rhythm: 'monthly', validFrom: '2027-04-01', replaces: '2027-01-01' },
      { rhythm: 'monthly', validFrom: '2027-01-01', replaces: '2027-04-01' },
    ]);
  });

  it('a «Rückgängig» that is refused says so', async () => {
    const user = userEvent.setup();
    let calls = 0;
    mount(QUARTERLY, () => ((calls += 1) === 1 ? { status: 200, body: { ok: true, dropped: [], undo: BACK } } : { status: 422, body: { ok: false, error: 'period_filed', period: '2027-Q1' } }));
    await user.click(await screen.findByRole('button', { name: 'Bearbeiten' }));
    await choose(user, /Rhythmus/, 'Jährlich');
    await user.click(screen.getByRole('button', { name: 'Speichern' }));
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await screen.findByText('Q1/2027 ist eingereicht. Die Änderung bleibt.');
    expect(screen.queryByText('Vierteljährlich ab 01.01.2027')).toBeNull();
  });

  it('shows every change to come, and offers no «Rückgängig» where one went with it', async () => {
    const user = userEvent.setup();
    mount({ ...QUARTERLY, comingFilingRhythms: [{ rhythm: 'monthly', validFrom: '2026-07-01' }, { rhythm: 'annual', validFrom: '2027-01-01' }] }, () => ({
      status: 200,
      body: { ok: true, dropped: [{ rhythm: 'annual', validFrom: '2027-01-01' }] },
    }));
    expect(await screen.findByText('· Monatlich ab 01.07.2026')).toBeInTheDocument();
    expect(screen.getByText('· Jährlich ab 01.01.2027')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Bearbeiten' }));
    await choose(user, /Gültig ab/, '01.04.2027');
    await user.click(screen.getByRole('button', { name: 'Speichern' }));
    await screen.findByText('Monatlich ab 01.04.2027');
    expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull();
  });

  it('under Saldo the rhythm of the method is half-yearly, and monthly is not offered', async () => {
    const user = userEvent.setup();
    mount({ ...QUARTERLY, method: 'saldo' });
    expect(await screen.findByText('Halbjährlich')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Bearbeiten' }));
    await user.click(screen.getByRole('combobox', { name: /Rhythmus/ }));
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['Halbjährlich', 'Jährlich']);
  });

  it('a day with a filed period is refused at its field, and the dialog stays', async () => {
    const user = userEvent.setup();
    mount(QUARTERLY, () => ({ status: 422, body: { ok: false, error: 'period_filed', period: '2026-Q3' } }));
    await user.click(await screen.findByRole('button', { name: 'Bearbeiten' }));
    await choose(user, /Rhythmus/, 'Monatlich');
    await user.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(await screen.findByText('Q3/2026 ist eingereicht. Wähle einen Tag danach.')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('without the right to the MWST-Einstellungen it reads, and has no pencil', async () => {
    mount(QUARTERLY, undefined, false);
    expect(await screen.findByText('Vierteljährlich')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Bearbeiten' })).toBeNull();
  });
});
