/**
 * Twentieth look of the independent critic, 25.12.2026: a period is a mount (docs/planning/vat-late-answers-design.md). Every act on `/mwst`
 * that ends after another period, another period and back, or another year and back. Invented data. The findings stand in
 * docs/specs/critic/A05-vat-method-change-critic.md, «Twentieth look»: L1 to L5 are repaired and stand as plain tests.
 */
import { StrictMode } from 'react';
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
import { companyProfile, filedPeriod, stepsLine } from './steps.testkit';

import periodsFixture from './vat-periods.fixture.json';
import returnFixture from './vat-return.fixture.json';
import settlementFixture from './vat-settlement.fixture.json';
import postedFixture from './vat-settlement.posted.fixture.json';

type Input = Record<string, unknown>;
const at = (body: unknown, status = 200): RestResponse => ({ status, body: body as RestResponse['body'] });
const REFUSED = { ok: false, error: 'unexpected_error' };
const LOST = { ok: false, error: 'transport_error', detail: 'x' };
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
async function show({ answer, hold, period, strict = false }: { strict?: boolean; answer?: (action: string, input: Input) => unknown; hold?: (action: string, input: Input) => Promise<void> | undefined; period?: (label: string) => object } = {}) {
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
  const page = (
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
    </TillClientProvider>
  );
  render(strict ? <StrictMode>{page}</StrictMode> : page);
  await screen.findByRole('rowheader', { name: '303' });
  await settle();
  return seen;
}
const picker = () => screen.getByRole('button', { name: /^Zeitraum/ }).getAttribute('aria-label') ?? '';
const openMenu = async () => userEvent.click(await screen.findByRole('button', { name: 'Weitere Aktionen zur Abrechnung' }));
const text = () => document.body.textContent ?? '';


const EXPORT_NAME = 'eCH-0217-Datei exportieren';
const count = (seen: { action: string }[], action: string) => seen.filter((s) => s.action === action).length;
const headAmount = () => document.querySelector('.vr-card .vr-head-amount')?.textContent ?? '';
const openFiling = async () => {
  await openMenu();
  await userEvent.click(screen.getByRole('menuitem', { name: MARK }));
  return within(screen.getByRole('alertdialog'));
};
const chooseWay = async () => {
  await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('combobox'));
  await userEvent.click(screen.getByRole('option', { name: /235/ }));
};
const enterFigure = async () => {
  await openMenu();
  await userEvent.click(screen.getByRole('menuitem', { name: 'Betrag eintragen' }));
  const dialog = within(screen.getByRole('dialog'));
  await userEvent.click(dialog.getByRole('combobox'));
  await userEvent.click(screen.getByRole('option', { name: /^900/ }));
  const [amount, note] = dialog.getAllByRole('textbox');
  await userEvent.type(amount!, '1500');
  await userEvent.type(note!, 'Kanton');
  await userEvent.click(dialog.getByRole('button', { name: 'Eintragen' }));
};
const ASKS = { asks: true, canMark: true, marked: false, statement: null, olderUnmarked: [], saidFor: [], restMinor: null };

// --- filing ------------------------------------------------------------------------------------------------------
const WAYS: [string, string[]][] = [
  ['another period', ['2026-Q1']],
  ['another period and back', ['2026-Q1', '2026-Q2']],
  ['another year', ['2025-Q3']],
  ['another year and back', ['2025-Q3', '2026-Q2']],
  ['the same period again', ['2026-Q2']],
];
for (const [name, path] of WAYS) {
  for (const [end, reply] of [['filed', { ok: true, period: '2026-Q2', reductionsLine: 'own_line' }], ['refused', REFUSED], ['no connection', LOST]] as const) {
    it.each([false, true])(`filing, then ${name}, ${end} (StrictMode %s): sent once, nothing under another name, usable after`, async (strict) => {
      const file = gate();
      let filed = false;
      const seen = await show({
        strict,
        period: (label) => (label === '2026-Q2' ? { filed } : {}),
        answer: (action) => (action === 'vat_mark_filed' ? reply : undefined),
        hold: (action) => (action === 'vat_mark_filed' ? file.until.then(() => void (filed = end === 'filed')) : undefined),
      });
      const dialog = await openFiling();
      await chooseWay();
      await userEvent.click(dialog.getByRole('button', { name: MARK }));
      for (const label of path) await go(label);
      const last = path.at(-1)!;
      if (last === '2026-Q2' && path.length > 1) {
        // Back before the answer: the act is still on its way and cannot be sent again.
        await openFiling();
        const waiting = within(screen.getByRole('alertdialog'));
        expect(waiting.queryByRole('button', { name: MARK })).toBeNull();
        expect(waiting.getByRole('combobox')).toBeDisabled();
      }
      await file.open();
      expect(count(seen, 'vat_mark_filed')).toBe(1);
      expect(picker()).toContain(`${last.slice(5)}/${last.slice(0, 4)}`);
      expect(headAmount()).toContain(last === '2026-Q1' ? '111' : last === '2025-Q3' ? '333' : '222');
      const open = screen.queryByRole('alertdialog');
      if (last !== '2026-Q2' || end === 'filed') expect(open).toBeNull();
      if (end === 'filed') {
        if (last !== '2026-Q2') await go('2026-Q2');
        expect(filedPeriod()).toBe('Q2/2026');
        return;
      }
      if (last === '2026-Q2') {
        expect(within(open!).getByRole('alert')).toBeInTheDocument();
      } else {
        await go('2026-Q2');
        await openFiling();
        expect(screen.queryByRole('alert')).toBeNull();
        await chooseWay();
      }
      const again = within(screen.getByRole('alertdialog'));
      if (again.getByRole('combobox').textContent?.includes('235') !== true) await chooseWay();
      expect(again.getByRole('button', { name: MARK })).toBeEnabled();
      await userEvent.click(again.getByRole('button', { name: MARK }));
      expect(count(seen, 'vat_mark_filed')).toBe(2);
    });
  }
}

it('a filing dialog left open does not wait for the way back', async () => {
  await show();
  await openFiling();
  await go('2026-Q1');
  await go('2026-Q2');
  expect(screen.queryByRole('alertdialog')).toBeNull();
});

it('a receipt that lands late, the period left and opened again: its checks are read again', async () => {
  const link = gate();
  let linked = false;
  await show({
    hold: (action) => (action === 'files_link' ? link.until.then(() => void (linked = true)) : undefined),
    answer: (action, input) => (action === 'vat_period_checks' && linked && input.code === undefined ? { ok: true, periodStart: input.periodStart, periodEnd: input.periodEnd, bookings: 9, withoutReceipt: { count: 6, entryIds: [] }, openBankLines: { count: 0 }, ziffern: {}, difference: null, drill: null } : undefined),
  });
  await userEvent.click(screen.getByRole('rowheader', { name: '303' }).closest('tr')!.querySelector('button')!);
  await userEvent.click(await screen.findByText(/Buchung 2026-Q2/));
  await userEvent.upload(document.querySelector<HTMLInputElement>('.vr-receipt input[type="file"]')!, new File(['%PDF-1.4 synthetic'], 'beleg.pdf', { type: 'application/pdf' }));
  await go('2026-Q1');
  await go('2026-Q2');
  expect(text()).toContain('7 von 9 Buchungen');
  await link.open();
  expect(text()).toContain('6 von 9 Buchungen');
});

it('filing refused because TILL cannot tell, away and back before the answer: the dialog then asks', async () => {
  const file = gate();
  await show({
    answer: (action, input) => (action === 'vat_mark_filed' ? { ok: false, error: 'reductions_line_needed' } : action === 'vat_period_checks' && input.code === undefined ? REFUSED : undefined),
    hold: (action) => (action === 'vat_mark_filed' ? file.until : undefined),
  });
  const dialog = await openFiling();
  expect(dialog.queryByRole('combobox')).toBeNull();
  await userEvent.click(dialog.getByRole('button', { name: MARK }));
  await go('2026-Q1');
  await go('2026-Q2');
  await openFiling();
  await file.open();
  await chooseWay();
  expect(within(screen.getByRole('alertdialog')).getByRole('button', { name: MARK })).toBeEnabled();
  // Another period does not inherit the question.
  await go('2026-Q1');
  expect((await openFiling()).queryByRole('combobox')).toBeNull();
});

it('the list of the year fails behind a filing that ends late: the way back shows the period as the list says', async () => {
  const file = gate();
  let filed = false;
  await show({
    period: (label) => (label === '2026-Q2' ? { filed } : {}),
    answer: (action, input) => (action === 'vat_mark_filed' ? { ok: true } : action === 'vat_periods' && input.year === '2025' ? REFUSED : undefined),
    hold: (action) => (action === 'vat_mark_filed' ? file.until.then(() => void (filed = true)) : undefined),
  });
  const dialog = await openFiling();
  await chooseWay();
  await userEvent.click(dialog.getByRole('button', { name: MARK }));
  await go('2025-Q3');
  await file.open();
  expect(screen.queryByRole('button', { name: EXPORT_NAME })).toBeNull();
  await go('2026-Q2');
  expect(filedPeriod()).toBe('Q2/2026');
});

// --- due date, removed figure, settlement ------------------------------------------------------------------------
it('a due date saved late: the period opened again shows it', async () => {
  const write = gate();
  let until: string | null = null;
  const seen = await show({
    period: (label) => (label === '2026-Q2' && until !== null ? { extension: { extendedUntil: until }, filingDueDate: until } : {}),
    hold: (action) => (action === 'vat_due_extend' ? write.until.then(() => void (until = '2026-09-30')) : undefined),
  });
  await userEvent.click(document.querySelector<HTMLElement>('.vr-due button')!);
  await userEvent.type(document.querySelector<HTMLInputElement>('.vr-due-pop input')!, '30.09.2026{Enter}');
  await go('2025-Q3');
  await go('2026-Q2');
  await write.open();
  expect(document.querySelector('.vr-due-date')).toHaveTextContent('30.09.2026');
  expect(count(seen, 'vat_due_extend')).toBe(1);
});

it.each(['2026-Q1', '2025-Q3'])('a settlement posted late, by way of %s and back: step 6 reads it, and it is posted once', async (via) => {
  const post = gate();
  let posted = false;
  const seen = await show({
    period: (label) => ({ filed: label === '2026-Q2' }),
    answer: (action, input) => (action === 'vat_settlement_preview' ? { ...(posted && input.period === '2026-Q2' ? postedFixture : settlementFixture), period: input.period, filed: true } : action === 'vat_settlement_post' ? { ok: true } : undefined),
    hold: (action) => (action === 'vat_settlement_post' ? post.until.then(() => void (posted = true)) : undefined),
  });
  await userEvent.click(screen.getByRole('button', { name: 'MWST-Konten saldieren' }));
  const dialog = within(screen.getByRole('alertdialog'));
  await userEvent.click(dialog.getAllByRole('button').at(-1)!);
  expect(count(seen, 'vat_settlement_post')).toBe(1);
  await go(via);
  await go('2026-Q2');
  const before = text();
  await post.open();
  expect(text()).not.toBe(before);
  expect(count(seen, 'vat_settlement_post')).toBe(1);
});

// --- «Bezahlt?» --------------------------------------------------------------------------------------------------
it('L1: a «Bezahlt?» on its way cannot be answered a second time after another period and back', async () => {
  const paid = gate();
  let done = 0;
  const seen = await show({
    period: (label) => (label === '2026-Q2' ? { filed: true, payment: done > 0 ? { ...ASKS, asks: false, marked: true } : ASKS } : {}),
    hold: (action) => (action === 'vat_mark_paid' ? paid.until : undefined),
    // As the engine answers (src/core/vat/markPaid.ts): the second statement for a marked period is refused.
    answer: (action) => (action === 'vat_mark_paid' ? ((done += 1) === 1 ? { ok: true, statementId: 'pm_1', older: [] } : { ok: false, error: 'already_marked' }) : undefined),
  });
  await userEvent.click(await screen.findByRole('button', { name: 'Ja' }));
  await go('2026-Q1');
  await go('2026-Q2');
  const yes = screen.getByRole('button', { name: 'Ja' });
  if (!(yes as HTMLButtonElement).disabled) await userEvent.click(yes);
  await paid.open();
  expect(count(seen, 'vat_mark_paid')).toBe(1);
  // Seen at this head: it was saved, and the page says it was not.
  expect(text()).not.toContain('Das wurde nicht gespeichert.');
});

it('L1: «nicht gespeichert» that comes after the person went on waits for them, and is gone once it was seen', async () => {
  const paid = gate();
  await show({
    period: (label) => (label === '2026-Q2' ? { filed: true, payment: ASKS } : {}),
    hold: (action) => (action === 'vat_mark_paid' ? paid.until : undefined),
    answer: (action) => (action === 'vat_mark_paid' ? REFUSED : undefined),
  });
  await userEvent.click(await screen.findByRole('button', { name: 'Ja' }));
  await go('2026-Q1');
  await paid.open();
  expect(text()).not.toContain('Das wurde nicht gespeichert.');
  await go('2026-Q2');
  expect(text()).toContain('Das wurde nicht gespeichert.');
  expect(screen.getByRole('button', { name: 'Ja' })).toBeEnabled();
  await go('2026-Q1');
  await go('2026-Q2');
  expect(text()).not.toContain('Das wurde nicht gespeichert.');
});

// --- the export --------------------------------------------------------------------------------------------------
it('L2: a period exported in this session is still exported after a look at another one', async () => {
  await show();
  await userEvent.click(screen.getByRole('button', { name: EXPORT_NAME }));
  await settle();
  const steps = stepsLine();
  expect(screen.queryByRole('button', { name: MARK })).not.toBeNull();
  await go('2026-Q1');
  expect(screen.queryByRole('button', { name: MARK })).toBeNull();
  await go('2026-Q2');
  expect(stepsLine()).toBe(steps);
  expect(screen.queryByRole('button', { name: MARK })).not.toBeNull();
});

it('L2: and its rounding difference, which lands at the ESTV, is still named', async () => {
  await show({ answer: (action) => (action === 'vat_export_ech0217' ? { ...EXPORT, taxCrossCheck: { recomputedTaxMinor: 105, engineTaxMinor: 100, differenceMinor: 5 } } : undefined) });
  await userEvent.click(screen.getByRole('button', { name: EXPORT_NAME }));
  await settle();
  expect(text()).toContain('Rundung');
  await go('2026-Q1');
  await go('2026-Q2');
  expect(text()).toContain('Rundung');
});

it('L3: an export refused after the person went on says so when they are back', async () => {
  const file = gate();
  await show({ answer: (action) => (action === 'vat_export_ech0217' ? { ok: false, error: 'missing_uid' } : undefined), hold: (action) => (action === 'vat_export_ech0217' ? file.until : undefined) });
  await userEvent.click(screen.getByRole('button', { name: EXPORT_NAME }));
  await go('2026-Q1');
  await file.open();
  expect(document.querySelector('.vr-export-refusal')).toBeNull();
  await go('2026-Q2');
  expect(document.querySelector('.vr-export-refusal')).not.toBeNull();
});

it('L3: an export that ends after the person went on is told to the list', async () => {
  const file = gate();
  const seen = await show({ hold: (action) => (action === 'vat_export_ech0217' ? file.until : undefined) });
  await userEvent.click(screen.getByRole('button', { name: EXPORT_NAME }));
  await go('2026-Q1');
  const before = count(seen, 'vat_periods');
  await file.open();
  expect(count(seen, 'vat_periods')).toBe(before + 1);
});

it('L4: an export on its way cannot be started again after another period and back', async () => {
  const file = gate();
  const seen = await show({ hold: (action) => (action === 'vat_export_ech0217' ? file.until : undefined) });
  await userEvent.click(screen.getByRole('button', { name: EXPORT_NAME }));
  await go('2026-Q1');
  await go('2026-Q2');
  const button = screen.queryByRole('button', { name: EXPORT_NAME });
  if (button !== null) await userEvent.click(button);
  await file.open();
  expect(count(seen, 'vat_export_ech0217')).toBe(1);
});

it('L5: a figure that lands late takes the journey back to the export, also when the file was made in between', async () => {
  const add = gate();
  let entered = false;
  await show({
    period: () => ({ boxes: ['415', '900'] }),
    hold: (action) => (action === 'vat_box_add' ? add.until.then(() => void (entered = true)) : undefined),
    answer: (action, input) => (action === 'vat_return' && entered && input.periodStart === '2026-04-01' ? { ...returnFixture, periodStart: input.periodStart, periodEnd: input.periodEnd, payableMinor: 55500, creditMinor: 0 } : undefined),
  });
  await enterFigure();
  await go('2026-Q1');
  await go('2026-Q2');
  await userEvent.click(screen.getByRole('button', { name: EXPORT_NAME }));
  await settle();
  expect(screen.queryByRole('button', { name: MARK })).not.toBeNull();
  await add.open();
  expect(headAmount()).toContain('555');
  // Seen at this head: 555.00 on screen, the file says 222.00, and the header offers the filing.
  expect(screen.queryByRole('button', { name: MARK })).toBeNull();
});

it('L5: a figure that lands while the export is on its way: that file does not count as exported', async () => {
  const add = gate();
  const file = gate();
  await show({
    period: () => ({ boxes: ['415', '900'] }),
    hold: (action) => (action === 'vat_box_add' ? add.until : action === 'vat_export_ech0217' ? file.until : undefined),
  });
  await enterFigure();
  await go('2026-Q1');
  await go('2026-Q2');
  await userEvent.click(screen.getByRole('button', { name: EXPORT_NAME }));
  await add.open();
  await file.open();
  expect(screen.queryByRole('button', { name: MARK })).toBeNull();
  expect(screen.getByRole('button', { name: EXPORT_NAME })).toBeEnabled();
});

it('L5: a figure that lands late empties the export of its own period only', async () => {
  const add = gate();
  await show({ period: () => ({ boxes: ['415', '900'] }), hold: (action) => (action === 'vat_box_add' ? add.until : undefined) });
  await enterFigure();
  await go('2026-Q1');
  await userEvent.click(screen.getByRole('button', { name: EXPORT_NAME }));
  await settle();
  await add.open();
  expect(screen.queryByRole('button', { name: MARK })).not.toBeNull();
});

it('the same period chosen again closes the open list of bookings', async () => {
  await show();
  await userEvent.click(screen.getByRole('rowheader', { name: '303' }).closest('tr')!.querySelector('button')!);
  expect(await screen.findByText(/Buchung 2026-Q2/)).toBeInTheDocument();
  await go('2026-Q2');
  expect(screen.queryByText(/Buchung 2026-Q2/)).toBeNull();
  expect(screen.getByRole('rowheader', { name: '303' })).toBeInTheDocument();
});
