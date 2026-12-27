/**
 * «Als eingereicht markieren», the way the return showed its reductions (A07 §15): the row stands there only when TILL cannot
 * tell (the owner's pick 2B, 24.12.2026), and only then a way is sent.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../../i18n';
import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { VatReturn } from './VatReturn';

import returnFixture from './vat-return.fixture.json';
import periodsFixture from './vat-periods.fixture.json';
import settlementFixture from './vat-settlement.fixture.json';
import { companyProfile } from './steps.testkit';

const at = (payload: unknown, status = 200): RestResponse => ({ status, body: payload as RestResponse['body'] });
const TODAY = new Date('2026-08-15T09:00:00.000Z');

const WORDS = {
  'de-CH': { more: 'Weitere Aktionen zur Abrechnung', mark: 'Als eingereicht markieren', row: 'Gutschriften, Skonti und Verluste', in200: 'In Ziffer 200 abgezogen', own: 'Eigene Zeile (Ziffer 235)', pick: 'Wählen', cannot: /^TILL weiss nicht/ },
  en: { more: 'More actions for this return', mark: 'Mark as filed', row: 'Credit notes, cash discounts and losses', in200: 'Deducted in Ziffer 200', own: 'Own line (Ziffer 235)', pick: 'Choose', cannot: /^TILL cannot tell/ },
} as const;
type Lang = keyof typeof WORDS;

const checks = (reductions: unknown) =>
  at({ ok: true, periodStart: '2026-04-01', periodEnd: '2026-06-30', bookings: 1, withoutReceipt: { count: 0, entryIds: [] }, openBankLines: { count: 0 }, ziffern: {}, drill: null, difference: null, reductions });

/** The surface with one answer of the checks; `sent` collects what the filing sends. */
async function openDialog(
  locale: Lang,
  answer: () => RestResponse | Promise<RestResponse>,
  file: (input: Record<string, unknown>) => RestResponse = () => at({ ok: false, error: 'period_locked' }, 409),
) {
  vi.setSystemTime(TODAY);
  const sent: Record<string, unknown>[] = [];
  const table: Record<string, RestResponse> = {
    vat_periods: at(periodsFixture),
    vat_return: at(returnFixture),
    get_company_profile: at(companyProfile()),
    vat_settlement_preview: at(settlementFixture),
  };
  const transport: Transport = async (action, input) => {
    if (action === 'vat_mark_filed') {
      sent.push(input as Record<string, unknown>);
      const answered = file(input as Record<string, unknown>);
      if (answered.body.ok === true) {
        const periods = structuredClone(periodsFixture) as { periods: { label: string; filed: boolean }[] };
        for (const p of periods.periods) if (p.label === '2026-Q2') p.filed = true;
        table.vat_periods = at(periods);
      }
      return answered;
    }
    if (action === 'vat_period_checks') return answer();
    return table[action] ?? at({ ok: false, error: 'unknown_action' }, 404);
  };
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider initialLocale={locale}>
        <WorkspaceProvider initialId="ws_1">
          <MemoryRouter initialEntries={['/mwst']}>
            <VatReturn />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  const w = WORDS[locale];
  await userEvent.click(await screen.findByRole('button', { name: w.more }));
  await userEvent.click(await screen.findByRole('menuitem', { name: w.mark }));
  const dialog = screen.getByRole('alertdialog');
  return { w, sent, dialog, confirm: within(dialog).getByRole('button', { name: w.mark }) };
}

afterEach(() => vi.useRealTimers());

for (const locale of ['de-CH', 'en'] as const) {
  describe(`the filing dialog, ${locale}`, () => {
    it.each(['own_line', 'in_200'])('says nothing and sends nothing while TILL knows the way (%s)', async (reductionsLine) => {
      const { w, sent, dialog, confirm } = await openDialog(locale, () => checks({ baseMinor: 25000, reductionsLine }));
      expect(within(dialog).queryByRole('combobox')).toBeNull();
      expect(within(dialog).queryByText(w.row)).toBeNull();
      expect(await axe(dialog)).toHaveNoViolations();
      await userEvent.click(confirm);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ period: '2026-Q2', idempotencyKey: 'vat_filed:ws_1:2026-Q2' });
      expect(sent[0]).not.toHaveProperty('reductionsLine');
    });

    it('says nothing about it, and sends nothing, for a period without a reduction', async () => {
      const { w, sent, dialog, confirm } = await openDialog(locale, () => checks(null));
      await waitFor(() => expect(confirm).toBeEnabled());
      expect(within(dialog).queryByRole('combobox')).toBeNull();
      expect(within(dialog).queryByText(w.row)).toBeNull();
      await userEvent.click(confirm);
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toHaveProperty('reductionsLine');
    });
  });
}

const filedWith = (reductionsLine: unknown, reductionsBaseMinor: number) =>
  at({ ok: true, period: '2026-Q2', months: ['2026-04', '2026-05', '2026-06'], kind: 'hard', reason: 'vat_filed', reductionsLine, reductionsBaseMinor, locks: [] });

for (const locale of ['de-CH', 'en'] as const) {
  describe(`the filing dialog when TILL cannot tell, ${locale}`, () => {
    it('asks without a preselection and waits for the choice', async () => {
      const { w, sent, dialog, confirm } = await openDialog(locale, () => checks({ baseMinor: 25000, reductionsLine: null, recorded: 'in_200', setting: 'own_line' }));
      const field = await within(dialog).findByRole('combobox', { name: w.row });
      expect(field).toHaveTextContent(w.pick);
      expect(confirm).toBeDisabled();
      expect(await axe(dialog)).toHaveNoViolations();
      await userEvent.click(field);
      expect(screen.getAllByRole('option').every((o) => o.getAttribute('aria-selected') !== 'true')).toBe(true);
      await userEvent.click(screen.getByRole('option', { name: w.own }));
      expect(confirm).toBeEnabled();
      await userEvent.click(confirm);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ reductionsLine: 'own_line', idempotencyKey: 'vat_filed:ws_1:2026-Q2:own_line' });
    });

    it('asks after the refusal too, when the checks could not be read, and then files with the answer', async () => {
      const { w, sent, dialog, confirm } = await openDialog(
        locale,
        () => at({ ok: false, error: 'internal' }, 500),
        (input) => (input.reductionsLine === undefined ? at({ ok: false, error: 'reductions_line_needed' }, 409) : filedWith(input.reductionsLine, 25000)),
      );
      await waitFor(() => expect(confirm).toBeEnabled());
      await userEvent.click(confirm);
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(w.cannot);
      expect(confirm).toBeDisabled();
      await userEvent.click(within(dialog).getByRole('combobox', { name: w.row }));
      await userEvent.click(screen.getByRole('option', { name: w.in200 }));
      await userEvent.click(confirm);
      expect(sent.map((s) => s.reductionsLine)).toEqual([undefined, 'in_200']);
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    });
  });
}
