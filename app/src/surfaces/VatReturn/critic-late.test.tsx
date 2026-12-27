/**
 * Ninth look of the independent critic, 24.12.2026: every answer on `/mwst` that can come after the person went on. Invented data.
 * The findings stand in docs/specs/critic/A05-vat-method-change-critic.md, «Ninth look». K1 to K9 are repaired: a period is a mount
 * (docs/planning/vat-late-answers-design.md).
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useNavigate } from 'react-router-dom';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient, type RestResponse } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { VatReturn } from './VatReturn';
import { companyProfile, stepsLine } from './steps.testkit';

import periodsFixture from './vat-periods.fixture.json';
import returnFixture from './vat-return.fixture.json';
import settlementFixture from './vat-settlement.fixture.json';
import postedFixture from './vat-settlement.posted.fixture.json';

type Input = Record<string, unknown>;
const at = (body: unknown, status = 200): RestResponse => ({ status, body: body as RestResponse['body'] });
const REFUSED = { ok: false, error: 'unexpected_error' };
const MARK = 'Als eingereicht markieren';
const AMOUNTS: Record<string, number> = { '2026-01-01': 11100, '2026-04-01': 22200, '2025-07-01': 33300 };
const quarter = (start: unknown) => `${String(start).slice(0, 4)}-Q${Math.ceil(Number(String(start).slice(5, 7)) / 3)}`;

beforeEach(() => {
  vi.setSystemTime(new Date('2026-08-15T09:00:00.000Z'));
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:x' });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => {} });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(URL, 'createObjectURL');
  Reflect.deleteProperty(URL, 'revokeObjectURL');
});

let follow = (_: string) => {};
function Links() {
  const navigate = useNavigate();
  follow = (label) => navigate(`/mwst?period=${label}`);
  return null;
}
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 60))));
const go = async (label: string) => {
  await act(async () => follow(label));
  await settle();
};
const gate = () => {
  let open = () => {};
  const until = new Promise<void>((r) => (open = r));
  return { until, open: async () => { await act(async () => open()); await settle(); } };
};

const EXPORT = { ok: true, schema: { standard: 'eCH-0217', version: '2.0.0' }, filename: 'f.xml', contentType: 'application/xml', xml: '<x/>', byteLength: 4, transmits: false, taxCrossCheck: { recomputedTaxMinor: 1, engineTaxMinor: 1, differenceMinor: 0 } };
const row = (start: unknown) => ({ id: `e_${quarter(start)}`, date: String(start), ref: `B-${quarter(start)}`, description: `Buchung ${quarter(start)}`, receiptCount: 0 });

/** `answer` replaces an answer (undefined keeps the default), `hold` holds one back; `period` adds to every period of the list. */
async function show({ answer, hold, period }: { answer?: (action: string, input: Input) => unknown; hold?: (action: string, input: Input) => Promise<void> | undefined; period?: (label: string) => object } = {}) {
  const seen: { action: string; input: Input }[] = [];
  const client = new TillClient(async (action, raw) => {
    const input = raw as Input;
    seen.push({ action, input });
    await hold?.(action, input);
    const own = answer?.(action, input);
    if (own !== undefined) return at(own, (own as { ok?: boolean }).ok === false ? 409 : 200);
    const start = input.periodStart;
    if (action === 'vat_periods') {
      const all = JSON.parse(JSON.stringify(periodsFixture.periods).replaceAll('2026', String(input.year))) as { label: string }[];
      return at({ ...periodsFixture, year: input.year, periods: all.map((p) => ({ ...p, ...period?.(p.label) })) });
    }
    if (action === 'vat_return') return at({ ...returnFixture, periodStart: start, periodEnd: input.periodEnd, payableMinor: AMOUNTS[String(start)] ?? 100, creditMinor: 0 });
    if (action === 'vat_period_checks') {
      const code = input.code;
      return at({ ok: true, periodStart: start, periodEnd: input.periodEnd, bookings: 9, withoutReceipt: { count: start === '2026-04-01' ? 7 : 0, entryIds: [] }, openBankLines: { count: 0 }, ziffern: {}, difference: null, reductions: { baseMinor: 100, reductionsLine: start === '2026-04-01' ? null : 'own_line' }, drill: code === undefined ? null : { code, total: 1, offset: 0, limit: 50, rows: [row(start)] } });
    }
    const reads: Input = { get_company_profile: companyProfile(), vat_settlement_preview: settlementFixture, vat_export_ech0217: EXPORT, files_list_linked: { ok: true, files: [] }, files_upload: { ok: true, file: { id: 'file_1' } }, files_link: { ok: true }, vat_box_add: { ok: true, id: 'vatbox_1' }, vat_due_extend: { ok: true } };
    return action in reads ? at(reads[action]) : at({ ok: false, error: 'unknown_action' }, 404);
  });
  const prefs = new PrefsStore(null, null, { useCache: false });
  prefs.seed('vat.return_form_look', 'list');
  render(
    <TillClientProvider client={client}>
      <I18nProvider initialLocale="de-CH">
        <WorkspaceProvider initialId="ws_1">
          <PrefsProvider store={prefs}>
            <MemoryRouter initialEntries={['/mwst']}>
              <Links />
              <VatReturn />
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  await screen.findByRole('rowheader', { name: '303' });
  await settle();
  return seen;
}
const picker = () => screen.getByRole('button', { name: /^Zeitraum/ }).getAttribute('aria-label');
const openMenu = async () => userEvent.click(await screen.findByRole('button', { name: 'Weitere Aktionen zur Abrechnung' }));
const text = () => document.body.textContent ?? '';

// A period of another year whose list cannot be read: nothing on screen may still be the period before.
const listFails = () => {
  let down = true;
  return { up: () => void (down = false), answer: (action: string, input: Input) => (action === 'vat_periods' && input.year === '2025' && down ? REFUSED : undefined) };
};
it('K1: the list of another year fails: no form of the period before under the new name', async () => {
  await show({ answer: listFails().answer });
  await go('2025-Q3');
  expect(picker()).toContain('Q3/2025');
  expect(screen.queryByRole('rowheader', { name: '303' })).toBeNull();
});
it('K1: and no filing act that opens a dialog with the amount before, later and by itself', async () => {
  const list = listFails();
  const read = gate();
  await show({ answer: list.answer, hold: (action, input) => (action === 'vat_return' && input.periodStart === '2025-07-01' ? read.until : undefined) });
  await go('2025-Q3');
  if (screen.queryByRole('button', { name: 'Weitere Aktionen zur Abrechnung' }) !== null) {
    await openMenu();
    const item = screen.queryByRole('menuitem', { name: MARK });
    if (item !== null) await userEvent.click(item);
  }
  expect(screen.queryByRole('alertdialog')).toBeNull();
  list.up();
  await userEvent.click(screen.getAllByRole('button', { name: /Erneut|Nochmals|wiederholen|versuchen/i })[0]!);
  await settle();
  // Seen at this head: the dialog names Q3/2025 with CHF 222.00, the amount of Q2/2026, and its button is ready.
  expect(screen.queryByRole('alertdialog')?.textContent ?? null).toBeNull();
});

const uploadAndLeave = async () => {
  const link = gate();
  await show({ hold: (action) => (action === 'files_link' ? link.until : undefined) });
  await userEvent.click(screen.getByRole('rowheader', { name: '303' }).closest('tr')!.querySelector('button')!);
  await userEvent.click(await screen.findByText(/Buchung 2026-Q2/));
  await userEvent.upload(document.querySelector<HTMLInputElement>('.vr-receipt input[type="file"]')!, new File(['%PDF-1.4 synthetic'], 'beleg.pdf', { type: 'application/pdf' }));
  await go('2026-Q1');
  await link.open();
  expect(picker()).toBe('Zeitraum: Q1/2026');
};
it('K2: a receipt uploaded for a booking of the period before leaves the checks of the one on screen', async () => {
  await uploadAndLeave();
  expect(text()).not.toContain('7 von 9 Buchungen');
});
it('K2: and its filing dialog asks nothing, because TILL knows the way there', async () => {
  await uploadAndLeave();
  await openMenu();
  await userEvent.click(screen.getByRole('menuitem', { name: MARK }));
  expect(within(screen.getByRole('alertdialog')).queryByRole('combobox')).toBeNull();
});

it('K3: a figure entered for the period before does not close the dialog of the next one', async () => {
  const add = gate();
  await show({ period: () => ({ boxes: ['415', '900'] }), hold: (action) => (action === 'vat_box_add' ? add.until : undefined) });
  const open = async () => {
    await openMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Betrag eintragen' }));
    return within(screen.getByRole('dialog'));
  };
  let dialog = await open();
  await userEvent.click(dialog.getByRole('combobox'));
  await userEvent.click(screen.getByRole('option', { name: /^900/ }));
  const [amount, note] = dialog.getAllByRole('textbox');
  await userEvent.type(amount!, '1500');
  await userEvent.type(note!, 'Kanton');
  await userEvent.click(dialog.getByRole('button', { name: 'Eintragen' }));
  await go('2026-Q1');
  dialog = await open();
  await userEvent.type(dialog.getAllByRole('textbox')[1]!, 'Gemeinde');
  await add.open();
  expect(screen.queryByRole('dialog')).not.toBeNull();
});

const RUNS = { ok: true, runs: [{ runId: 'run_Q1', periodStart: '2026-01-01', status: 'open' }, { runId: 'run_Q2', periodStart: '2026-04-01', status: 'open' }] };
it('K4: an export that ends after a change of period leaves the checklist evidence of the period on screen', async () => {
  const file = gate();
  const checklist = (action: string, input: Input) =>
    action === 'checklist_list' ? RUNS
    : action === 'checklist_get' ? { ok: true, items: [{ itemId: 'ech0217_exported', status: input.runId === 'run_Q1' ? 'done' : 'open', completedAt: '2026-05-02T10:00:00.000Z', signoff: null }] }
    : action === 'checklist_item_complete' ? { ok: true } : undefined;
  const seen = await show({ answer: checklist, hold: (action) => (action === 'vat_export_ech0217' ? file.until : undefined) });
  await userEvent.click(screen.getByRole('button', { name: 'eCH-0217-Datei exportieren' }));
  await go('2026-Q1');
  expect(screen.queryByRole('button', { name: MARK })).not.toBeNull();
  await file.open();
  expect(seen.filter((s) => s.action === 'checklist_item_complete').map((s) => s.input.runId)).toEqual(['run_Q2']);
  expect(screen.queryByRole('button', { name: MARK })).not.toBeNull();
});

it('K5: the settlement of the period before does not stand as the one of the period on screen', async () => {
  const slow = gate();
  await show({ period: (label) => ({ filed: label !== '2026-Q3' }), answer: (action, input) => (action === 'vat_settlement_preview' ? { ...(input.period === '2026-Q2' ? postedFixture : settlementFixture), period: input.period, filed: true } : undefined), hold: (action, input) => (action === 'vat_settlement_preview' && input.period === '2026-Q2' ? slow.until : undefined) });
  await go('2026-Q1');
  const before = stepsLine();
  expect(before).toContain('6');
  await slow.open();
  expect(stepsLine()).toBe(before);
});

it('K6: the word on a new due date does not stand beside the date of another period', async () => {
  const write = gate();
  await show({ hold: (action) => (action === 'vat_due_extend' ? write.until : undefined) });
  await userEvent.click(document.querySelector<HTMLElement>('.vr-due button')!);
  const field = document.querySelector<HTMLInputElement>('.vr-due-pop input')!;
  await userEvent.clear(field);
  await userEvent.type(field, '30.09.2026{Enter}');
  await go('2026-Q1');
  await write.open();
  expect(document.querySelector('.vr-due-toast')?.textContent ?? null).toBeNull();
});

it('K7: a «Bezahlt?» that was not saved is not said over another period', async () => {
  const paid = gate();
  const ASKS = { asks: true, canMark: true, marked: false, statement: null, olderUnmarked: [], saidFor: [], restMinor: null };
  await show({ period: (label) => (label === '2026-Q2' ? { filed: true, payment: ASKS } : {}), answer: (action) => (action === 'vat_mark_paid' ? REFUSED : undefined), hold: (action) => (action === 'vat_mark_paid' ? paid.until : undefined) });
  await userEvent.click(await screen.findByRole('button', { name: 'Ja' }));
  await go('2026-Q1');
  await paid.open();
  expect(text()).not.toContain('Das wurde nicht gespeichert.');
});

it('K8: while the next period is read, its card does not show the amount before', async () => {
  const read = gate();
  await show({ hold: (action, input) => (action === 'vat_return' && input.periodStart === '2026-01-01' ? read.until : undefined) });
  await go('2026-Q1');
  expect(document.querySelector('.vr-card .vr-head-period')).toHaveTextContent('Q1/2026');
  expect(document.querySelector('.vr-card .vr-head-amount')?.textContent ?? '').not.toContain('222');
});

it('a return that cannot be read hides the filing act, and the retry brings it back', async () => {
  let down = true;
  await show({ answer: (action, input) => (action === 'vat_return' && input.periodStart === '2026-01-01' && down ? REFUSED : undefined) });
  await go('2026-Q1');
  expect(screen.queryByRole('button', { name: 'Weitere Aktionen zur Abrechnung' })).toBeNull();
  down = false;
  await userEvent.click(screen.getAllByRole('button', { name: /Erneut|Nochmals|wiederholen|versuchen/i })[0]!);
  await settle();
  await openMenu();
  await userEvent.click(screen.getByRole('menuitem', { name: MARK }));
  expect(screen.getByRole('alertdialog')).toHaveTextContent('111');
});

it('an open filing dialog stays, with its amount, while the list and the return of its period are read again', async () => {
  const write = gate();
  const list = gate();
  let written = false;
  await show({ hold: (action) => (action === 'vat_due_extend' ? write.until.then(() => void (written = true)) : action === 'vat_periods' && written ? list.until : undefined) });
  await userEvent.click(screen.getByRole('button', { name: 'eCH-0217-Datei exportieren' }));
  await settle();
  await userEvent.click(document.querySelector<HTMLElement>('.vr-due button')!);
  await userEvent.type(document.querySelector<HTMLInputElement>('.vr-due-pop input')!, '30.09.2026{Enter}');
  await userEvent.click(screen.getByRole('button', { name: MARK }));
  await write.open();
  expect(screen.getByRole('alertdialog')).toHaveTextContent('222');
  await list.open();
  expect(screen.getByRole('alertdialog')).toHaveAccessibleName(/Q2\/2026/);
  await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Abbrechen' }));
  expect(screen.getByRole('button', { name: MARK })).toBeInTheDocument();
});

it('a figure entered, the period left and opened again before the answer: the page that is there now shows it', async () => {
  const add = gate();
  let entered = false;
  const seen = await show({ period: () => ({ boxes: ['415', '900'] }), hold: (action) => (action === 'vat_box_add' ? add.until.then(() => void (entered = true)) : undefined), answer: (action, input) => (action === 'vat_return' && entered && input.periodStart === '2026-04-01' ? { ...returnFixture, periodStart: input.periodStart, periodEnd: input.periodEnd, payableMinor: 55500, creditMinor: 0 } : undefined) });
  await openMenu();
  await userEvent.click(screen.getByRole('menuitem', { name: 'Betrag eintragen' }));
  const dialog = within(screen.getByRole('dialog'));
  await userEvent.click(dialog.getByRole('combobox'));
  await userEvent.click(screen.getByRole('option', { name: /^900/ }));
  const [amount, note] = dialog.getAllByRole('textbox');
  await userEvent.type(amount!, '1500');
  await userEvent.type(note!, 'Kanton');
  await userEvent.click(dialog.getByRole('button', { name: 'Eintragen' }));
  await go('2026-Q1');
  await go('2026-Q2');
  expect(document.querySelector('.vr-card .vr-head-amount')).toHaveTextContent('222');
  await add.open();
  expect(document.querySelector('.vr-card .vr-head-amount')).toHaveTextContent('555');
  expect(seen.filter((s) => s.action === 'vat_box_add')).toHaveLength(1);
});

it('choosing a period keeps the keyboard where it was', async () => {
  await show();
  const button = screen.getByRole('button', { name: /^Q1\/2026/ });
  await userEvent.click(button);
  await settle();
  expect(picker()).toContain('Q1/2026');
  expect(document.activeElement).toBe(button);
});

it('K9: «Abbrechen» while the list is read again gives the focus back to the button that opened the dialog', async () => {
  const list = gate();
  let written = false;
  await show({ hold: (action) => (action === 'vat_due_extend' ? Promise.resolve().then(() => void (written = true)) : action === 'vat_periods' && written ? list.until : undefined) });
  await userEvent.click(screen.getByRole('button', { name: 'eCH-0217-Datei exportieren' }));
  await settle();
  await userEvent.click(document.querySelector<HTMLElement>('.vr-due button')!);
  await userEvent.type(document.querySelector<HTMLInputElement>('.vr-due-pop input')!, '30.09.2026{Enter}');
  await settle();
  expect(written).toBe(true);
  await userEvent.click(screen.getByRole('button', { name: MARK }));
  await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Abbrechen' }));
  expect(document.activeElement).toBe(screen.getByRole('button', { name: MARK }));
  await list.open();
});
