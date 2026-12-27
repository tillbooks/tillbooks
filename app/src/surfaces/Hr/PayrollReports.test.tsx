/**
 * Q05 (D242), the payroll year card on the Lohn tab: the AHV reconciliation (always, glyph + text), the declared
 * figure entered in CHF and sent in Rappen, and the twelve months with run kinds, reversals, wage cost, people and
 * FTE behind `payroll.year_view`, a month opening its postings in a drawer. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import Hr from './index';
import { parseChf } from './PayrollReports';

type Asked = Array<{ action: string; input: Record<string, unknown> }>;
type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function transport(canned: Canned, asked: Asked): Transport {
  return async (action, input) => {
    asked.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const zeroMonth = (m: number) => ({
  month: `2026-${String(m).padStart(2, '0')}`,
  postings: { regular: 0, bonus: 0, thirteenth: 0, correction: 0 },
  reversed: 0,
  wageCostRappen: 0,
  headcount: 0,
  fte: 0,
  entries: [],
});

function yearBody(declared: number | null) {
  const months = Array.from({ length: 12 }, (_, i) => zeroMonth(i + 1));
  months[0] = {
    ...months[0]!,
    postings: { regular: 1, bonus: 1, thirteenth: 0, correction: 0 },
    reversed: 1,
    wageCostRappen: 550000,
    headcount: 2,
    fte: 1.8,
    entries: [
      { wageJournalPostId: 'wjp_1', postedEntryId: 'je_1', entryDate: '2026-01-25', runKind: 'regular', reversed: true, wageCostRappen: 0 },
      { wageJournalPostId: 'wjp_2', postedEntryId: 'je_2', entryDate: '2026-01-28', runKind: 'bonus', reversed: false, wageCostRappen: 550000 },
    ] as never[],
  };
  return ok({
    year: 2026,
    months,
    totals: { postings: 2, reversed: 1, wageCostRappen: 550000 },
    recon: { year: 2026, accounts: '5000-5099', bookedRappen: 500000, declaredRappen: declared, differenceRappen: declared === null ? null : 500000 - declared },
  });
}

function base(caps: string[], over: Canned = {}): Canned {
  return {
    whoami: ok({ actor: 'boss', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: caps }),
    hr_employee_list: ok({ employees: [] }),
    hr_absence_list: ok({ absences: [] }),
    expense_claim_list: ok({ claims: [] }),
    list_payroll_handoffs: ok({ handoffs: [], total: 0 }),
    payroll_year: yearBody(null),
    ...over,
  };
}

function tree(canned: Canned, asked: Asked) {
  return (
    <TillClientProvider client={new TillClient(transport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>
              <Hr />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
}

async function openLohn() {
  await userEvent.click(await screen.findByRole('tab', { name: 'Lohn' }));
  // The payroll year is its own tab on the Lohn page (owner pick 25.11.2026).
  await userEvent.click(await screen.findByRole('tab', { name: 'Lohnjahr' }));
}

describe('Q05 payroll year card', () => {
  it('parses CHF amounts to Rappen', () => {
    expect(parseChf("1'234.50")).toBe(123450);
    expect(parseChf('1234,5')).toBe(123450);
    expect(parseChf('12')).toBe(1200);
    expect(parseChf('1.234')).toBeNull();
    expect(parseChf('-5')).toBeNull();
  });

  it('shows the reconciliation and enters the declared AHV wage in Rappen', async () => {
    const asked: Asked = [];
    let declared: number | null = null;
    render(tree(base(['hr.read', 'hr.manage'], {
      payroll_year: () => yearBody(declared),
      payroll_ahv_declared_set: (input) => { declared = Number(input.amountRappen); return ok({ declarationId: 'pad_1' }); },
    }), asked));
    await openLohn();
    expect(await screen.findByText('Noch nicht erfasst')).toBeInTheDocument();
    const input = screen.getByLabelText(/AHV-Lohnsumme \d{4} \(CHF\)/);
    await userEvent.type(input, "4'900.00");
    await userEvent.click(screen.getByRole('button', { name: 'Erfassen' }));
    await waitFor(() => expect(asked.some((a) => a.action === 'payroll_ahv_declared_set')).toBe(true));
    const call = asked.find((a) => a.action === 'payroll_ahv_declared_set');
    expect(call?.input.amountRappen).toBe(490000);
    expect(typeof call?.input.idempotencyKey).toBe('string');
    expect(await screen.findByText(/Differenz/)).toBeInTheDocument();
  });

  it('hides the declared-figure input without hr.manage, and the months while the year view is off', async () => {
    render(tree(base(['hr.read']), []));
    await openLohn();
    expect(await screen.findByText('Gebuchter Lohn')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Erfassen' })).toBeNull();
    expect(screen.queryByText('Lohnaufwand')).toBeNull();
  });

  it('with the year view on, lists the months and opens a month in a drawer', async () => {
    const asked: Asked = [];
    render(tree(base(['hr.read'], {
      settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'payroll.year_view' ? 'on' : 'never' } }),
    }), asked));
    await openLohn();
    const table = await screen.findByRole('table', { name: 'Jahr' });
    expect(within(table).getByText('Januar 2026')).toBeInTheDocument();
    expect(within(table).getByText(/Regulär 1 · Bonus 1/)).toBeInTheDocument();
    expect(within(table).getByText('1 storniert')).toBeInTheDocument();
    expect(within(table).getByText('1.80')).toBeInTheDocument();
    await userEvent.click(within(table).getByText('Januar 2026'));
    const drawer = await screen.findByRole('dialog', { name: 'Januar 2026' });
    expect(within(drawer).getByText('Storniert')).toBeInTheDocument();
    expect(asked.find((a) => a.action === 'payroll_year')?.input.year).toBe(new Date().getFullYear());
  });

  it('with payroll.check_2270 on, shows the 2270 row: a missing final names the insurer, else balanced (lo-ye-2270)', async () => {
    const asked: Asked = [];
    let check = { balanceMinor: -5000, balanced: false, empty: false, missingFinals: ['ak'] };
    const { unmount } = render(tree(base(['hr.read', 'read_books'], {
      settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'payroll.check_2270' ? 'on' : 'off' } }),
      list_payroll_settlements: () => ok({ settlements: [], total: 0, balances: {}, yearCheck: check }),
    }), asked));
    await openLohn();
    expect(await screen.findByText('Schlussabrechnung fehlt: Ausgleichskasse')).toBeInTheDocument();
    expect(asked.find((a) => a.action === 'list_payroll_settlements' && a.input.year !== undefined)?.input.year).toBe(String(new Date().getFullYear()));
    unmount();
    check = { balanceMinor: 0, balanced: true, empty: false, missingFinals: [] };
    render(tree(base(['hr.read', 'read_books'], {
      settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'payroll.check_2270' ? 'on' : 'off' } }),
      list_payroll_settlements: () => ok({ settlements: [], total: 0, balances: {}, yearCheck: check }),
    }), []));
    await openLohn();
    expect(await screen.findByText('Ausgeglichen')).toBeInTheDocument();
  });

  it('with payroll.check_2270 off (the default), asks for no settlement read', async () => {
    const asked: Asked = [];
    render(tree(base(['hr.read', 'read_books']), asked));
    await openLohn();
    expect(await screen.findByText('Gebuchter Lohn')).toBeInTheDocument();
    expect(asked.some((a) => a.action === 'list_payroll_settlements' && a.input.year !== undefined)).toBe(false);
    expect(screen.queryByText('Konto 2270')).toBeNull();
  });
});

/** Type into the funnel of a head, and close it again. */
async function filterHead(column: string, text: string) {
  await userEvent.click(screen.getByRole('button', { name: `Filter ${column}` }));
  fireEvent.change(within(screen.getByRole('group', { name: `Filter ${column}` })).getByRole('textbox'), { target: { value: text } });
  await userEvent.keyboard('{Escape}');
}

describe('Q05 the bookings of one month on the shared table', () => {
  it('sorts them by the date and filters them by the run kind', async () => {
    render(tree(base(['hr.read'], { settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'payroll.year_view' ? 'on' : 'never' } }) }), []));
    await openLohn();
    await userEvent.click(within(await screen.findByRole('table', { name: 'Jahr' })).getByText('Januar 2026'));
    const drawer = await screen.findByRole('dialog', { name: 'Januar 2026' });
    const days = () => within(drawer).getAllByRole('rowheader').map((x) => x.textContent);
    await userEvent.click(within(drawer).getByRole('button', { name: 'Datum' }));
    await userEvent.click(within(drawer).getByRole('button', { name: 'Datum, aufsteigend sortiert' }));
    expect(days()).toEqual(['28.01.2026', '25.01.2026']);
    await filterHead('Lohnlauf', 'Bonus');
    await waitFor(() => expect(days()).toEqual(['28.01.2026']));
  });
});
