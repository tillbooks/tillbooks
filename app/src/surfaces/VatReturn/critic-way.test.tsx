/**
 * Fifth look of the independent critic, 24.12.2026 (A07 §15, the pick 2B): asked only when TILL cannot tell, and never with what
 * belongs to another period. Invented data. The findings W1 and W2 stand in
 * docs/specs/critic/A05-vat-method-change-critic.md, «Fifth look».
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useNavigate } from 'react-router-dom';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient, type RestResponse } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { VatReturn } from './VatReturn';
import { companyProfile, filedPeriod } from './steps.testkit';

import periodsFixture from './vat-periods.fixture.json';
import returnFixture from './vat-return.fixture.json';
import settlementFixture from './vat-settlement.fixture.json';

const at = (body: unknown, status = 200): RestResponse => ({ status, body: body as RestResponse['body'] });
const Q2 = '2026-04-01';
const MARK = 'Als eingereicht markieren';
const ROW = 'Gutschriften, Skonti und Verluste';
const EXPORT = { ok: true, schema: { standard: 'eCH-0217', version: '2.0.0' }, filename: 'f.xml', contentType: 'application/xml', xml: '<x/>', byteLength: 4, transmits: false, taxCrossCheck: { recomputedTaxMinor: 1, engineTaxMinor: 1, differenceMinor: 0 } };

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

interface Engine {
  /** The way the engine answers for a period: null is «cannot tell». */
  way: (start: string) => string | null;
  exported?: () => Promise<void> | void;
  /** The period list of a year; the fixture of 2026 without it. */
  periods?: (year: string) => unknown;
  file?: (input: Record<string, unknown>) => RestResponse | Promise<RestResponse>;
  /** Holds the answer of a read back until it resolves. */
  hold?: (action: string, input: Record<string, unknown>) => Promise<void> | void;
  /** The amount to pay of a period; the fixture's without it. */
  payable?: (start: string) => number;
}

/** Follows a link to a period, as a notice, the browser's Back or a link from another page does. */
let follow = (_: string) => {};
function Links() {
  const navigate = useNavigate();
  follow = (label) => navigate(`/mwst?period=${label}`);
  return null;
}

function show({ way, exported, periods, file, hold, payable }: Engine) {
  const sent: Record<string, unknown>[] = [];
  const client = new TillClient(async (action, raw) => {
    const input = raw as Record<string, unknown>;
    const start = input.periodStart as string;
    await hold?.(action, input);
    if (action === 'vat_export_ech0217') {
      await exported?.();
      return at(EXPORT);
    }
    if (action === 'vat_mark_filed') {
      sent.push(input);
      return (await file?.(input)) ?? at({ ok: false, error: 'period_locked' }, 409);
    }
    if (action === 'vat_period_checks')
      return at({ ok: true, periodStart: start, periodEnd: input.periodEnd, bookings: 9, withoutReceipt: { count: start === Q2 ? 7 : 0, entryIds: [] }, openBankLines: { count: 0 }, ziffern: {}, drill: null, difference: null, reductions: { baseMinor: 25000, reductionsLine: way(start) } });
    const reads: Record<string, unknown> = { vat_periods: periods?.(String(input.year)) ?? periodsFixture, vat_return: { ...returnFixture, periodStart: start, periodEnd: input.periodEnd, ...(payable === undefined ? {} : { payableMinor: payable(start) }) }, get_company_profile: companyProfile(), vat_settlement_preview: settlementFixture };
    return action in reads ? at(reads[action]) : at({ ok: false, error: 'unknown_action' }, 404);
  });
  render(
    <TillClientProvider client={client}>
      <I18nProvider initialLocale="de-CH">
        <WorkspaceProvider initialId="ws_1">
          <MemoryRouter initialEntries={['/mwst']}>
            <Links />
            <VatReturn />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return sent;
}
const settle = (ms = 60) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
const toQ1 = async () => {
  await userEvent.click(screen.getByRole('button', { name: 'Zeitraum: Q2/2026' }));
  await userEvent.click(screen.getByRole('menuitemradio', { name: /Q1\/2026/ }));
  await screen.findByRole('button', { name: 'Zeitraum: Q1/2026' });
  await settle();
};
const openDialog = async () => {
  await userEvent.click(await screen.findByRole('button', { name: 'Weitere Aktionen zur Abrechnung' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: MARK }));
  return within(screen.getByRole('alertdialog'));
};
const choose = async (dialog: ReturnType<typeof within>, option: string) => {
  await userEvent.click(dialog.getByRole('combobox', { name: ROW }));
  await userEvent.click(screen.getByRole('option', { name: option }));
};

it('a choice left with «Abbrechen» is gone, and the next period asks nothing where TILL knows', async () => {
  const sent = show({ way: (start) => (start === Q2 ? null : 'own_line') });
  let dialog = await openDialog();
  await choose(dialog, 'In Ziffer 200 abgezogen');
  await userEvent.click(dialog.getByRole('button', { name: 'Abbrechen' }));
  dialog = await openDialog();
  expect(dialog.getByRole('combobox', { name: ROW })).toHaveTextContent('Wählen');
  expect(dialog.getByRole('button', { name: MARK })).toBeDisabled();
  await userEvent.click(dialog.getByRole('button', { name: 'Abbrechen' }));
  await toQ1();
  dialog = await openDialog();
  expect(dialog.queryByRole('combobox')).toBeNull();
  await userEvent.click(dialog.getByRole('button', { name: MARK }));
  expect(sent).toEqual([{ workspaceId: 'ws_1', period: '2026-Q1', idempotencyKey: 'vat_filed:ws_1:2026-Q1' }]);
});

it('a refusal that asked in one period does not ask in the next', async () => {
  const sent = show({ way: () => 'own_line', file: () => at({ ok: false, error: 'reductions_line_needed' }, 409) });
  let dialog = await openDialog();
  await userEvent.click(dialog.getByRole('button', { name: MARK }));
  await dialog.findByRole('combobox', { name: ROW });
  await userEvent.click(dialog.getByRole('button', { name: 'Abbrechen' }));
  await toQ1();
  dialog = await openDialog();
  expect(dialog.queryByRole('combobox')).toBeNull();
  expect(dialog.queryByRole('alert')).toBeNull();
  expect(sent).toHaveLength(1);
});

it('an export settles the question: the dialog reads the way again behind it', async () => {
  let way: string | null = null;
  show({ way: () => way, exported: () => void (way = 'own_line') });
  const first = await openDialog();
  await first.findByRole('combobox', { name: ROW });
  await userEvent.click(first.getByRole('button', { name: 'Abbrechen' }));
  await userEvent.click(screen.getByRole('button', { name: 'eCH-0217-Datei exportieren' }));
  await settle();
  // After the export the button stands in the header.
  await userEvent.click(screen.getByRole('button', { name: MARK }));
  const dialog = within(screen.getByRole('alertdialog'));
  expect(dialog.queryByRole('combobox')).toBeNull();
});

// W1, MEDIUM: `afterExport` reads the checks of the period the export began in, whatever period is on screen when it ends.
it('W1: an export that ends after a change of period leaves the checks of the period on screen', async () => {
  let release = () => {};
  show({ way: (start) => (start === Q2 ? null : 'own_line'), exported: () => new Promise<void>((r) => (release = r)) });
  await userEvent.click(await screen.findByRole('button', { name: 'eCH-0217-Datei exportieren' }));
  await toQ1();
  expect(document.body.textContent).not.toContain('7 von 9 Buchungen');
  await act(async () => release());
  await settle();
  const dialog = await openDialog();
  expect([document.body.textContent!.includes('7 von 9 Buchungen'), dialog.queryByRole('combobox') !== null]).toEqual([false, false]);
});

it('W2: another window filed it with the other way: the dialog says which way stands', async () => {
  show({ way: () => null, file: () => at({ ok: true, period: '2026-Q2', reductionsLine: 'in_200', reductionsBaseMinor: 25000 }) });
  const dialog = await openDialog();
  await choose(dialog, 'Eigene Zeile (Ziffer 235)');
  await userEvent.click(dialog.getByRole('button', { name: MARK }));
  expect(await dialog.findByRole('alert')).toHaveTextContent('schon eingereicht, mit «In Ziffer 200 abgezogen»');
});

// Sixth look, 24.12.2026 (same critic file, «Sixth look»).
const KEPT = { ok: true, period: '2026-Q2', reductionsLine: 'in_200', reductionsBaseMinor: 25000 };

it('W2: pressed again it says the same; the way that stands closes it; the message never reaches the next period', async () => {
  const sent = show({ way: () => null, file: () => at(KEPT) });
  let dialog = await openDialog();
  await choose(dialog, 'Eigene Zeile (Ziffer 235)');
  await userEvent.click(dialog.getByRole('button', { name: MARK }));
  await dialog.findByRole('alert');
  await settle();
  await userEvent.click(dialog.getByRole('button', { name: MARK }));
  await settle();
  expect(dialog.getByRole('alert')).toHaveTextContent('deine Wahl wurde nicht übernommen');
  await userEvent.click(dialog.getByRole('button', { name: 'Abbrechen' }));
  await toQ1();
  dialog = await openDialog();
  expect(dialog.queryByRole('alert')).toBeNull();
  await choose(dialog, 'In Ziffer 200 abgezogen');
  await userEvent.click(dialog.getByRole('button', { name: MARK }));
  await settle();
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(sent.map((s) => [s.period, s.reductionsLine])).toEqual([['2026-Q2', 'own_line'], ['2026-Q2', 'own_line'], ['2026-Q1', 'in_200']]);
});

it('W2: the way that was chosen and kept closes the dialog without a word', async () => {
  show({ way: () => null, file: (input) => at({ ...KEPT, reductionsLine: input.reductionsLine }) });
  const dialog = await openDialog();
  await choose(dialog, 'Eigene Zeile (Ziffer 235)');
  await userEvent.click(dialog.getByRole('button', { name: MARK }));
  await settle();
  expect(screen.queryByRole('alertdialog')).toBeNull();
});

// F1, LOW: «Abbrechen» is open while the answer is on its way, and the answer does not ask which period is on screen by then.
it('F1: an answer that comes after a change of period says nothing in the dialog of the next one', async () => {
  let answer = (_: RestResponse) => {};
  show({ way: () => null, file: () => new Promise<RestResponse>((r) => (answer = r)) });
  let dialog = await openDialog();
  await choose(dialog, 'Eigene Zeile (Ziffer 235)');
  await userEvent.click(dialog.getByRole('button', { name: MARK }));
  await userEvent.click(dialog.getByRole('button', { name: 'Abbrechen' }));
  await toQ1();
  dialog = await openDialog();
  await act(async () => answer(at(KEPT)));
  await settle();
  expect(dialog.queryByRole('alert')).toBeNull();
});

// Seventh look, 24.12.2026 (same critic file, «Seventh look»).
const REFUSED = { ok: false, error: 'period_locked' };
const later = () => {
  let answer = (_: RestResponse) => {};
  return { file: () => new Promise<RestResponse>((r) => (answer = r)), answer: async (body: unknown, status = 200) => { await act(async () => answer(at(body, status))); await settle(); } };
};
const fileAndLeave = async () => {
  const dialog = await openDialog();
  await userEvent.click(dialog.getByRole('button', { name: MARK }));
  await userEvent.click(dialog.getByRole('button', { name: 'Abbrechen' }));
};

it.each([['filed', { ok: true, period: '2026-Q2', reductionsLine: 'own_line' }, 200], ['refused', REFUSED, 409]] as const)('F1: an answer after a change of period leaves the dialog of the next one open and usable: %s', async (_, body, status) => {
  const { file, answer } = later();
  const sent = show({ way: () => 'own_line', file });
  await fileAndLeave();
  await toQ1();
  const dialog = await openDialog();
  await answer(body, status);
  expect(screen.getByRole('alertdialog')).toHaveAccessibleName(/Q1\/2026/);
  expect(dialog.queryByRole('alert')).toBeNull();
  await userEvent.click(dialog.getByRole('button', { name: MARK }));
  expect(sent.map((s) => s.period)).toEqual(['2026-Q2', '2026-Q1']);
});

it('F1: the period that was filed reads filed in the list, also when the person went on', async () => {
  let filed = false;
  const { file, answer } = later();
  show({ way: () => 'own_line', file, periods: () => ({ ...periodsFixture, periods: periodsFixture.periods.map((p) => (p.label === '2026-Q2' ? { ...p, filed } : p)) }) });
  await fileAndLeave();
  await toQ1();
  filed = true;
  await answer({ ok: true, period: '2026-Q2', reductionsLine: 'own_line' });
  await userEvent.click(screen.getByRole('button', { name: 'Zeitraum: Q1/2026' }));
  expect(screen.getByRole('menuitemradio', { name: /Q2\/2026/ })).toHaveTextContent(/eingereicht/i);
});

// G1 and G2, repaired: an answer that comes late never moves the person or fills the dialog of another period.
const byYear = (year: string) => ({ ...periodsFixture, year, periods: JSON.parse(JSON.stringify(periodsFixture.periods).replaceAll('2026', year)) });
it.each([['filed', { ok: true, period: '2026-Q2', reductionsLine: 'own_line' }, 200], ['refused', REFUSED, 409]] as const)('G1: an answer after a link into another year leaves that period on screen: %s', async (_, body, status) => {
  const { file, answer } = later();
  show({ way: () => 'own_line', file, periods: byYear });
  await fileAndLeave();
  await act(async () => follow('2025-Q3'));
  await settle();
  await screen.findByRole('button', { name: 'Zeitraum: Q3/2025' });
  await answer(body, status);
  expect(screen.getByRole('button', { name: /^Zeitraum/ })).toHaveTextContent('Q3/2025');
});

it('G2: a link to another period while the filing is on its way leaves no dialog with the answers of the first', async () => {
  const { file, answer } = later();
  show({ way: () => null, file });
  const dialog = await openDialog();
  await choose(dialog, 'Eigene Zeile (Ziffer 235)');
  await userEvent.click(dialog.getByRole('button', { name: MARK }));
  await act(async () => follow('2026-Q1'));
  await settle();
  await answer({ ok: true, period: '2026-Q2', reductionsLine: 'own_line' });
  const left = screen.queryByRole('alertdialog');
  expect(left === null ? null : [left.querySelector('h2')!.textContent, within(left).getByRole('combobox', { name: ROW }).textContent]).toBeNull();
});

it.each([['filed', { ok: true, period: '2026-Q2', reductionsLine: 'own_line' }, 200], ['refused', REFUSED, 409]] as const)('G1: the open dialog of a period in another year never turns into the one of the first: %s', async (_, body, status) => {
  const { file, answer } = later();
  show({ way: () => 'own_line', file, periods: byYear });
  await fileAndLeave();
  await act(async () => follow('2025-Q3'));
  await settle();
  await openDialog();
  await answer(body, status);
  expect(screen.getByRole('alertdialog')).toHaveAccessibleName(/Q3\/2025/);
});

// Eighth look, 24.12.2026 (same critic file, «Eighth look»): H1 to H3, repaired.
const FILED = { ok: true, period: '2026-Q2', reductionsLine: 'own_line' };
const amountOf = (start: string) => ({ '2026-01-01': 11100, [Q2]: 22200, '2025-07-01': 33300 })[start] ?? 100;
const headAmount = () => document.querySelector('.vr-card .vr-head-amount')?.textContent;
const gate = () => {
  let open = () => {};
  const until = new Promise<void>((r) => (open = r));
  return { until, open: async () => { await act(async () => open()); await settle(); } };
};

it.each([['refused', at(REFUSED, 409), 1, true], ['no connection', at({ ok: false, error: 'network_error' }, 0), 1, true], ['another way kept', at(KEPT), 1, true], ['filed', at(FILED), 0, false]] as const)('back on the first period before the answer, its dialog open again: %s', async (_, answered, alerts, open) => {
  const { file, answer } = later();
  show({ way: () => null, file });
  let dialog = await openDialog();
  await choose(dialog, 'Eigene Zeile (Ziffer 235)');
  await userEvent.click(dialog.getByRole('button', { name: MARK }));
  await act(async () => follow('2026-Q1'));
  await settle();
  await act(async () => follow('2026-Q2'));
  await settle();
  dialog = await openDialog();
  expect(dialog.getByRole('button', { name: /gesperrt|eingereicht|…/i })).toBeDisabled();
  await answer(answered.body, answered.status);
  const left = screen.queryByRole('alertdialog');
  expect([left !== null, left === null ? 0 : within(left).queryAllByRole('alert').length]).toEqual([open, alerts]);
  if (left !== null) expect(left).toHaveAccessibleName(/Q2\/2026/);
});

it('back in the first year after the answer, the period filed reads filed', async () => {
  let filed = false;
  const { file, answer } = later();
  show({ way: () => 'own_line', file, periods: (y) => ({ ...byYear(y), periods: byYear(y).periods.map((p: { label: string }) => (p.label === '2026-Q2' ? { ...p, filed } : p)) }) });
  await fileAndLeave();
  await act(async () => follow('2025-Q3'));
  await settle();
  filed = true;
  await answer(FILED);
  expect(filedPeriod()).toBeNull();
  await act(async () => follow('2026-Q2'));
  await settle();
  expect(filedPeriod()).toBe('Q2/2026');
});

it('H1: the person goes to another year while the list is read again behind the filing: the figures stay those of the period on screen', async () => {
  const list = gate();
  let filed = false;
  show({ way: () => 'own_line', file: () => { filed = true; return at(FILED); }, periods: byYear, payable: amountOf, hold: (action, input) => (filed && action === 'vat_periods' && input.year === '2026' ? list.until : undefined) });
  const dialog = await openDialog();
  await userEvent.click(dialog.getByRole('button', { name: MARK }));
  await act(async () => follow('2025-Q3'));
  await settle();
  expect(headAmount()).toContain('333');
  await list.open();
  expect([screen.getByRole('button', { name: /^Zeitraum/ }).getAttribute('aria-label'), headAmount()]).toEqual(['Zeitraum: Q3/2025', expect.stringContaining('333')]);
  expect(await openDialog().then(() => screen.getByRole('alertdialog').textContent)).toContain('333');
});

it('H1: the same within one year, the list arrives', async () => {
  const list = gate();
  let filed = false;
  show({ way: () => 'own_line', file: () => { filed = true; return at(FILED); }, payable: amountOf, hold: (action) => (filed && action === 'vat_periods' ? list.until : undefined) });
  const dialog = await openDialog();
  await userEvent.click(dialog.getByRole('button', { name: MARK }));
  await act(async () => follow('2026-Q1'));
  await settle();
  await list.open();
  expect(headAmount()).toContain('111');
});

it('H1: the same within one year, the list cannot be read', async () => {
  const list = gate();
  let filed = false;
  show({ way: () => 'own_line', file: () => { filed = true; return at(FILED); }, periods: () => (filed ? { ok: false, error: 'unexpected_error' } : periodsFixture), payable: amountOf, hold: (action) => (filed && action === 'vat_periods' ? list.until : undefined) });
  const dialog = await openDialog();
  await userEvent.click(dialog.getByRole('button', { name: MARK }));
  await act(async () => follow('2026-Q1'));
  await settle();
  expect(headAmount()).toContain('111');
  await list.open();
  expect(headAmount()).toContain('111');
});

it('H2: the dialog opened while the return of the next period is read never shows the amount of the one before', async () => {
  const read = gate();
  show({ way: () => 'own_line', payable: amountOf, hold: (action, input) => (action === 'vat_return' && input.periodStart === '2026-01-01' ? read.until : undefined) });
  await screen.findByRole('button', { name: 'Weitere Aktionen zur Abrechnung' });
  await act(async () => follow('2026-Q1'));
  await settle();
  // No menu at all while nothing is read is right too (ninth look, K8).
  const more = screen.queryByRole('button', { name: 'Weitere Aktionen zur Abrechnung' });
  if (more !== null) await userEvent.click(more);
  const item = screen.queryByRole('menuitem', { name: MARK });
  if (item !== null) await userEvent.click(item);
  expect(screen.queryByRole('alertdialog')?.textContent ?? '').not.toContain('222');
});

const ASKS = { asks: true, canMark: true, marked: false, statement: null, olderUnmarked: [], saidFor: [], restMinor: null };
it('H3: an answer on «Bezahlt?» after a link into another year leaves that period on screen', async () => {
  const paid = gate();
  show({ way: () => 'own_line', periods: (y) => ({ ...byYear(y), periods: byYear(y).periods.map((p: { label: string }) => (p.label === '2026-Q2' ? { ...p, filed: true, payment: ASKS } : p)) }), hold: (action) => (action === 'vat_mark_paid' ? paid.until : undefined) });
  await userEvent.click(await screen.findByRole('button', { name: 'Ja' }));
  await act(async () => follow('2025-Q3'));
  await settle();
  await paid.open();
  expect(screen.getByRole('button', { name: /^Zeitraum/ })).toHaveTextContent('Q3/2025');
});
