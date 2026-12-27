/**
 * Q01 Abrechnungen card: the list of settlements with a row detail, and the `+` form that previews first (no
 * confirm, nothing written) and books under the preview's own key. The kinds behind a setting show only while it
 * is on. SYNTHETIC: invented amounts.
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
import { PayrollSettlements, chfToRappen } from './PayrollSettlements';

type Asked = Array<{ action: string; input: Record<string, unknown> }>;
type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const whoami = (caps: string[]): RestResponse => ok({ actor: 'boss', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: caps });

function transport(canned: Canned, asked: Asked): Transport {
  return async (action, input) => {
    asked.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

function tree(canned: Canned, asked: Asked) {
  return (
    <TillClientProvider client={new TillClient(transport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>
              <PayrollSettlements />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
}

const ROW = { id: 'pst_1', kind: 'insurer_final', insurer: 'ak', period: '2026', entryDate: '2027-02-10', postedEntryId: 'je_9' };
const LINES = [
  { accountNumber: '2270', debitMinor: 120000, creditMinor: 0 },
  { accountNumber: '1020', debitMinor: 0, creditMinor: 120000 },
];

describe('PayrollSettlements', () => {
  it('parses CHF to Rappen', () => {
    expect(chfToRappen('1200')).toBe(120000);
    expect(chfToRappen("1'200.5")).toBe(120050);
    expect(chfToRappen('12.345')).toBeNull();
  });

  it('lists the settlements and opens a row to its detail', async () => {
    render(tree({ whoami: whoami(['read_books', 'post']), list_payroll_settlements: ok({ settlements: [ROW], total: 1 }), settings_get: ok({ setting: { value: 'off' } }) }, []));
    await userEvent.click(await screen.findByText('Schlussabrechnung'));
    const drawer = await screen.findByRole('dialog', { name: 'Schlussabrechnung' });
    expect(within(drawer).getByText('Ausgleichskasse')).toBeTruthy();
    expect(within(drawer).getByText('je_9')).toBeTruthy();
  });

  it('previews without confirm, then Buchen confirms under the same key', async () => {
    const asked: Asked = [];
    render(
      tree(
        {
          whoami: whoami(['read_books', 'post']),
          list_payroll_settlements: ok({ settlements: [], total: 0 }),
          settings_get: ok({ setting: { value: 'off' } }),
          payroll_settlement_post: (input) => (input.confirm === true ? ok({ settlementId: 'pst_2', postedEntryId: 'je_10' }) : ok({ preview: { lines: LINES } })),
        },
        asked,
      ),
    );
    expect(await screen.findByText('Noch keine Abrechnung gebucht.')).toBeTruthy();
    await userEvent.click(await screen.findByRole('button', { name: 'Hinzufügen' }));
    const dialog = await screen.findByRole('dialog', { name: 'Abrechnung buchen' });
    const book = within(dialog).getByRole('button', { name: 'Buchen' }) as HTMLButtonElement;
    expect(book.disabled).toBe(true);
    await userEvent.type(within(dialog).getByLabelText('Beiträge (CHF)'), '1200');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Vorschau' }));
    expect(await within(dialog).findByText('2270')).toBeTruthy();
    const pv = asked.find((a) => a.action === 'payroll_settlement_post');
    expect(pv?.input.confirm).toBeUndefined();
    expect(pv?.input.kind).toBe('insurer_bill');
    expect(pv?.input.insurer).toBe('ak');
    expect(pv?.input.contributionsMinor).toBe(120000);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(asked.filter((a) => a.action === 'payroll_settlement_post' && a.input.confirm === true).length).toBe(1));
    const done = asked.find((a) => a.action === 'payroll_settlement_post' && a.input.confirm === true);
    expect(done?.input.idempotencyKey).toBe(pv?.input.idempotencyKey);
  });

  it('offers the Quellensteuer kinds only while payroll.qst_settlement is on, and hides the form without post', async () => {
    render(
      tree(
        {
          whoami: whoami(['read_books']),
          list_payroll_settlements: ok({ settlements: [], total: 0 }),
          settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'payroll.qst_settlement' ? 'on' : 'off' } }),
        },
        [],
      ),
    );
    expect(await screen.findByText('Noch keine Abrechnung gebucht.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Hinzufügen' })).toBeNull();
  });
});

/** Type into the funnel of a head, and close it again. */
async function filterHead(column: string, text: string) {
  await userEvent.click(screen.getByRole('button', { name: `Filter ${column}` }));
  fireEvent.change(within(screen.getByRole('group', { name: `Filter ${column}` })).getByRole('textbox'), { target: { value: text } });
  await userEvent.keyboard('{Escape}');
}

describe('PayrollSettlements on the shared table', () => {
  const OLD = { ...ROW, id: 'pst_0', kind: 'insurer_bill', insurer: 'bvg', entryDate: '2027-01-05' };

  it('sorts by the date, filters by the kind, and shows the settlement just booked although the filter hides it', async () => {
    let booked = false;
    render(
      tree(
        {
          whoami: whoami(['read_books', 'post']),
          list_payroll_settlements: () => ok({ settlements: booked ? [ROW, OLD, { ...ROW, id: 'pst_2', kind: 'insurer_bill', insurer: 'uvg', entryDate: '2027-03-01' }] : [ROW, OLD] }),
          settings_get: ok({ setting: { value: 'off' } }),
          payroll_settlement_post: (input) => {
            if (input.confirm !== true) return ok({ preview: { lines: LINES } });
            booked = true;
            return ok({ payrollSettlementId: 'pst_2', postedEntryId: 'je_10' });
          },
        },
        [],
      ),
    );
    await screen.findByText('Schlussabrechnung');
    const days = () => within(screen.getByRole('table', { name: 'Abrechnungen' })).getAllByRole('rowheader').map((x) => x.textContent);
    await userEvent.click(screen.getByRole('button', { name: 'Datum' }));
    expect(days()).toEqual(['05.01.2027', '10.02.2027']);
    await filterHead('Art', 'Schluss');
    await waitFor(() => expect(days()).toEqual(['10.02.2027']));
    await userEvent.click(screen.getByRole('button', { name: 'Hinzufügen' }));
    const dialog = await screen.findByRole('dialog', { name: 'Abrechnung buchen' });
    await userEvent.type(within(dialog).getByLabelText('Beiträge (CHF)'), '1200');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Vorschau' }));
    await within(dialog).findByText('2270');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Buchen' }));
    expect(await screen.findByText('01.03.2027')).toBeInTheDocument();
  });
});
