/**
 * US-A07.17 (`vat-box`): entering a figure into a box no booking reaches. The act exists only where the engine names boxes
 * for the period, the amount goes out in Rappen as typed, a refusal keeps the dialog and its words, and a figure can be
 * taken out from the line under its Ziffer. Invented figures only.
 */
import { exportRefusalOf } from './model';
import { describe, it, expect } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../../i18n';
import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type Transport, type RestResponse } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { VatReturn } from './VatReturn';

import returnFixture from './vat-return.fixture.json';
import periodsFixture from './vat-periods.fixture.json';
import settlementFixture from './vat-settlement.fixture.json';
import { companyProfile } from './steps.testkit';

type Body = RestResponse['body'];
type Call = { action: string; input: Record<string, unknown> };
const at = (payload: unknown, status = 200): RestResponse => ({ status, body: payload as Body });
const BOXES = ['205', '225', '280', '410', '415', '420', '900', '910'];
/** The line's own words, not the tooltip of its icon. */
const NOTE = { selector: '.vr-entered-text' };
type Entry = { id: string; code: string; amountMinor: number; note: string };

function mount(look: 'list' | 'estv', { boxes = BOXES as string[] | null, entered = [] as Entry[], refuse = null as null | Record<string, unknown>, stray = false, booked415 = 0, slowRemove = null as null | Promise<void> } = {}) {
  const seen: Call[] = [];
  let standing = [...entered];
  const transport: Transport = async (action, input) => {
    const i = (input ?? {}) as Record<string, unknown>;
    seen.push({ action, input: i });
    if (action === 'vat_periods') return at({ ...periodsFixture, periods: periodsFixture.periods.map((p) => ({ ...p, ...(boxes === null ? {} : { boxes }) })) });
    if (action === 'vat_return') {
      if (stray && standing.length > 0) return at({ ok: false, error: 'box_not_on_form', entries: standing }, 422);
      const lines = standing.map((e) => ({ code: e.code, label: `Amtlich ${e.code}`, baseMinor: e.code === '415' ? 0 : e.amountMinor, taxMinor: e.code === '415' ? -e.amountMinor - booked415 : 0, rateBp: null, kind: null, entryIds: booked415 > 0 ? ['entry_9'] : [] }));
      return at({ ...returnFixture, lines: [...returnFixture.lines, ...lines], ...(standing.length > 0 ? { entered: standing } : {}) });
    }
    if (action === 'get_company_profile') return at(companyProfile());
    if (action === 'vat_settlement_preview') return at(settlementFixture);
    if (action === 'vat_export_ech0217') return at({ ok: true, schema: { standard: 'eCH-0217', version: '2.0.0' }, filename: 'x.xml', contentType: 'application/xml', xml: '<a/>', byteLength: 4, transmits: false, taxCrossCheck: { recomputedTaxMinor: 0, engineTaxMinor: 0, differenceMinor: 0 } });
    if (action === 'vat_box_add') {
      if (refuse !== null) return at({ ok: false, ...refuse }, 422);
      standing.push({ id: 'vatbox_9', code: String(i.code), amountMinor: Number(i.amountMinor), note: String(i.note) });
      return at({ ok: true, id: 'vatbox_9' });
    }
    if (action === 'vat_box_remove') {
      if (slowRemove !== null) await slowRemove;
      standing = standing.filter((e) => e.id !== i.id);
      return at({ ok: true });
    }
    return at({ ok: false, error: 'unknown_action' }, 404);
  };
  const prefs = new PrefsStore(null, null, { useCache: false });
  prefs.seed('vat.return_form_look', look);
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_1">
          <PrefsProvider store={prefs}>
            <MemoryRouter initialEntries={['/mwst']}>
              <VatReturn />
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return seen;
}
const menu = async (user: ReturnType<typeof userEvent.setup>) => {
  await screen.findByRole('rowheader', { name: '303' });
  await user.click(screen.getByRole('button', { name: 'Weitere Aktionen zur Abrechnung' }));
};
async function fill(user: ReturnType<typeof userEvent.setup>, option: RegExp, amount: string, note: string) {
  await menu(user);
  await user.click(await screen.findByRole('menuitem', { name: 'Betrag eintragen' }));
  const dialog = await screen.findByRole('dialog');
  await user.click(within(dialog).getByRole('combobox', { name: /Ziffer/ }));
  await user.click(await screen.findByRole('option', { name: option }));
  await user.type(within(dialog).getByRole('textbox', { name: /Betrag/ }), amount);
  await user.type(within(dialog).getByRole('textbox', { name: /Was ist es/ }), note);
  return dialog;
}

describe('the figures entered by hand (US-A07.17)', () => {
  it('offers no act where the engine names no box', async () => {
    const user = userEvent.setup();
    mount('estv', { boxes: null });
    await menu(user);
    expect(screen.queryByRole('menuitem', { name: 'Betrag eintragen' })).toBeNull();
  });

  it('sends the typed francs in Rappen and shows the figure under its Ziffer', async () => {
    const user = userEvent.setup();
    const seen = mount('estv');
    const dialog = await fill(user, /^415/, "1'976.50", 'Gemischte Verwendung');
    await user.click(within(dialog).getByRole('button', { name: 'Eintragen' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const sent = seen.find((c) => c.action === 'vat_box_add');
    expect(sent?.input).toMatchObject({ code: '415', amountMinor: 197650, note: 'Gemischte Verwendung' });
    expect(await screen.findByText('Gemischte Verwendung', NOTE)).toBeInTheDocument();
    const row = screen.getByRole('rowheader', { name: '415' }).closest('tr') as HTMLElement;
    expect(row.textContent).toMatch(/[-−]\s?1['’]976\.50/);
  });

  it('a figure entered after the export takes the journey back to the export and reads the checks again', async () => {
    const user = userEvent.setup();
    URL.createObjectURL = () => 'blob:x';
    URL.revokeObjectURL = () => undefined;
    const seen = mount('estv');
    await screen.findByRole('rowheader', { name: '303' });
    await user.click(screen.getByRole('button', { name: 'eCH-0217-Datei exportieren' }));
    expect(await screen.findByRole('button', { name: 'Als eingereicht markieren' })).toBeInTheDocument();
    const checksBefore = seen.filter((c) => c.action === 'vat_period_checks').length;
    const dialog = await fill(user, /^900/, '1500', 'Kanton');
    await user.click(within(dialog).getByRole('button', { name: 'Eintragen' }));
    expect(await screen.findByText('Kanton', NOTE)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Als eingereicht markieren' })).toBeNull());
    expect(seen.filter((c) => c.action === 'vat_period_checks').length).toBeGreaterThan(checksBefore);
  });

  it('an answer that comes after another period was chosen loads nothing under its name', async () => {
    const user = userEvent.setup();
    let answer = (): void => undefined;
    const slowRemove = new Promise<void>((resolve) => { answer = resolve; });
    const seen = mount('estv', { entered: [{ id: 'vatbox_1', code: '900', amountMinor: 1000, note: 'Kanton' }], slowRemove });
    await user.click(within((await screen.findByText('Kanton', NOTE)).closest('tr') as HTMLElement).getByRole('button', { name: /Entfernen/ }));
    await user.click(screen.getByRole('button', { name: /Q1\/2026/ }));
    const last = () => seen.filter((c) => c.action === 'vat_return').at(-1)?.input.periodStart;
    await waitFor(() => expect(last()).toBe('2026-01-01'));
    const reads = () => seen.filter((c) => c.action === 'vat_return' && c.input.periodStart === '2026-01-01').length;
    const before = reads();
    answer();
    await waitFor(() => expect(seen.filter((c) => c.action === 'vat_periods').length).toBeGreaterThan(1));
    // The words name a Ziffer and no period: under the name of another one they are not said.
    expect(screen.queryByText(/Ziffer 900, .* entfernt/)).toBeNull();
    // The list reads its amounts again, the period on screen is not in that.
    expect(reads()).toBe(before);
  });

  it('a minus takes a figure back, nothing and zero are no amount', async () => {
    const user = userEvent.setup();
    const seen = mount('estv');
    const dialog = await fill(user, /^900/, '0', 'Kanton');
    const save = within(dialog).getByRole('button', { name: 'Eintragen' });
    const amount = within(dialog).getByRole('textbox', { name: /Betrag/ });
    expect(save).toBeDisabled();
    await user.clear(amount);
    expect(save).toBeDisabled();
    await user.type(amount, '-50');
    await user.click(save);
    await waitFor(() => expect(seen.find((c) => c.action === 'vat_box_add')?.input.amountMinor).toBe(-5000));
  });

  it('a refusal keeps the dialog and what was typed', async () => {
    const user = userEvent.setup();
    mount('estv', { refuse: { error: 'invalid_input', reason: 'box_280_description' } });
    const dialog = await fill(user, /^280/, '100', 'Boden');
    await user.click(within(dialog).getByRole('button', { name: 'Eintragen' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('50 Zeichen');
    expect(within(dialog).getByRole('textbox', { name: /Was ist es/ })).toHaveValue('Boden');
  });

  it.each(['list', 'estv'] as const)('takes a figure out again in the look «%s»', async (look) => {
    const user = userEvent.setup();
    const seen = mount(look, { entered: [{ id: 'vatbox_1', code: '900', amountMinor: 100000, note: 'Kanton' }, { id: 'vatbox_2', code: '900', amountMinor: 50000, note: 'Gemeinde' }] });
    const row = (await screen.findByText('Gemeinde', NOTE)).closest('tr') as HTMLElement;
    expect(row.textContent).toContain('500.00');
    await user.click(within(row).getByRole('button', { name: /Entfernen/ }));
    await waitFor(() => expect(screen.queryByText('Gemeinde', NOTE)).toBeNull());
    expect(seen.find((c) => c.action === 'vat_box_remove')?.input.id).toBe('vatbox_2');
    expect(screen.getByText('Kanton', NOTE)).toBeInTheDocument();
  });

  it.each(['list', 'estv'] as const)('one figure beside a booking says its own amount, one alone does not, in the look «%s»', async (look) => {
    const entered = [{ id: 'vatbox_1', code: '415', amountMinor: 1000, note: 'Privatanteil' }];
    mount(look, { entered, booked415: 5000 });
    const row = (await screen.findByText('Privatanteil', NOTE)).closest('tr') as HTMLElement;
    expect(row.previousElementSibling?.textContent).toContain('60.00');
    expect(row.querySelector('.vr-num')?.textContent).toMatch(/[-−]10\.00$/);
    cleanup();
    mount(look, { entered });
    expect((await screen.findByText('Privatanteil', NOTE)).closest('tr')?.querySelector('.vr-num')).toBeNull();
  });

  it('«Rückgängig» puts a removed figure back as it was entered, whatever sign the form prints', async () => {
    const user = userEvent.setup();
    const seen = mount('estv', { entered: [{ id: 'vatbox_1', code: '415', amountMinor: 197650, note: 'Privatanteil' }] });
    await user.click(within((await screen.findByText('Privatanteil', NOTE)).closest('tr') as HTMLElement).getByRole('button', { name: /Entfernen/ }));
    const toast = await screen.findByText(/Ziffer 415, CHF [-−]1['’]976\.50 entfernt: «Privatanteil»/);
    expect(screen.queryByText('Privatanteil', NOTE)).toBeNull();
    // The pressed icon is gone, so the menu that enters a figure has the focus.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Weitere Aktionen zur Abrechnung' })).toHaveFocus());
    await user.click(within(toast.parentElement as HTMLElement).getByRole('button', { name: 'Rückgängig' }));
    expect(await screen.findByText('Privatanteil', NOTE)).toBeInTheDocument();
    const open = seen.find((c) => c.action === 'vat_return')?.input.periodStart;
    const period = periodsFixture.periods.find((p) => p.periodStart === open)?.label;
    expect(seen.find((c) => c.action === 'vat_box_add')?.input).toMatchObject({ period, code: '415', amountMinor: 197650, note: 'Privatanteil' });
  });

  it('says how an amount is written, takes a pasted apostrophe, and shows the minus of 415 in front of the field', async () => {
    const user = userEvent.setup();
    const seen = mount('estv');
    const dialog = await fill(user, /^415/, '12,50', 'Privatanteil');
    expect(await within(dialog).findByText("Betrag wie 1'976.50 eingeben.")).toBeInTheDocument();
    expect(within(dialog).getByText('−')).toBeInTheDocument();
    const amount = within(dialog).getByRole('textbox', { name: /Betrag/ });
    await user.clear(amount);
    await user.type(amount, '1’976.50');
    await user.click(within(dialog).getByRole('button', { name: 'Eintragen' }));
    await waitFor(() => expect(seen.find((c) => c.action === 'vat_box_add')?.input.amountMinor).toBe(197650));
  });

  it('a figure the method has no box for is shown with its way out', async () => {
    const user = userEvent.setup();
    mount('estv', { stray: true, entered: [{ id: 'vatbox_1', code: '205', amountMinor: 100000, note: 'Option Miete' }] });
    expect(await screen.findByText('Option Miete', NOTE)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Entfernen/ }));
    expect(await screen.findByRole('rowheader', { name: '303' })).toBeInTheDocument();
  });
});

it('an export refused for the words of 280 says so, in a band of its own', () => {
  expect(exportRefusalOf({ error: 'box_280_description' }, 200)).toMatchObject({ band: 'box280', code: 'box_280_description' });
});
