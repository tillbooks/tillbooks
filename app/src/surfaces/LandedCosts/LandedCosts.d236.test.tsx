/**
 * D236 Einkauf (slice LC): the Studio half of "Bezugskosten that book what they say". Each test asserts
 * the exact input the surface sends to the engine verb (the engine does the money; the surface must send
 * what the person typed and chose, nothing canned and nothing dropped).
 *
 *   ek-lc-picker      the receipt lines come from landed_cost_sources; a held line is not pickable
 *   ek-line-comma     "12,50" is sent as 1250 Rappen
 *   ek-lc-many        two cost lines and two receipt lines in one create
 *   ek-lc-from-bill   a picked bill fills the amount and is linked (sourceBillIds)
 *   ek-lc-fx          a foreign voucher sends its rate
 *   ek-lc-manual      a manual draft sends the typed shares on confirm
 *   ek-lc-reason      the reverse sends the typed reason, or none; never a canned text
 *   ek-lc-draft       a draft is discarded through landed_cost_voucher_cancel
 *   ek-list-errors    a refusal code renders the catalogue's words
 */
import { describe, it, expect } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import LandedCosts from './index';
import de from './messages.de-CH.json';
import accountsFixture from '../Accounts/list-accounts.fixture.json';
import { parseAmountCh, normaliseDecimalCh } from './parseAmount';

type Handler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | Handler>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

interface Recorder extends Transport {
  sent: Array<{ action: string; input: Record<string, unknown> }>;
  inputOf: (action: string) => Record<string, unknown> | undefined;
}
function recorder(canned: Canned): Recorder {
  const sent: Array<{ action: string; input: Record<string, unknown> }> = [];
  const fn = (async (action: string, input: Record<string, unknown>) => {
    sent.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  }) as Recorder;
  fn.sent = sent;
  fn.inputOf = (action: string) => [...sent].reverse().find((s) => s.action === action)?.input;
  return fn;
}

const CAPS = ['read_master_data', 'procurement.landed_cost'];
const LINES = [
  { id: 'grl_a', grId: 'gr_a', grNumber: 'WE-2026-0001', receivedAt: '2026-03-04', supplierName: 'Muster Import AG', lineNo: 1, itemId: 'it_a', itemName: 'Teekanne', qty: 10, unitCostMinor: 10000, valueMinor: 100000, heldBy: null },
  { id: 'grl_b', grId: 'gr_b', grNumber: 'WE-2026-0002', receivedAt: '2026-03-05', supplierName: 'Muster Import AG', lineNo: 1, itemId: 'it_b', itemName: 'Tasse', qty: 5, unitCostMinor: 20000, valueMinor: 100000, heldBy: null },
  { id: 'grl_c', grId: 'gr_c', grNumber: 'WE-2026-0003', receivedAt: '2026-03-06', supplierName: 'Muster Import AG', lineNo: 1, itemId: 'it_c', itemName: 'Unterteller', qty: 5, unitCostMinor: 1000, valueMinor: 5000, heldBy: 'LC-2026-0001' },
];
const BILL = { id: 'vb_1', contactId: 'c_fwd', contactName: 'Spedition Beispiel', vendorReference: 'SP-77', billDate: '2026-03-07', currency: 'EUR', netMinor: 42000, fxRate: '0.9412' };

function draft(method = 'by_value', status = 'draft') {
  return {
    id: 'lcv_1',
    number: 'LC-2026-0002',
    status,
    totalCostMinor: 45000,
    allocationMethod: method,
    effectiveDate: '2026-03-08',
    journalEntryId: status === 'allocated' ? 'je_1' : null,
    reverseJournalEntryId: null,
    lines: [{ id: 'lcl_1', componentType: 'freight', amountBaseMinor: 45000, description: null }],
    targets: [
      { id: 'lct_a', goodsReceiptLineId: 'grl_a', itemId: 'it_a', baseQty: 10, baseValueMinor: 100000, allocatedMinor: 0, unitImpactMinor: 0, movementId: null },
      { id: 'lct_b', goodsReceiptLineId: 'grl_b', itemId: 'it_b', baseQty: 5, baseValueMinor: 100000, allocatedMinor: 0, unitImpactMinor: 0, movementId: null },
    ],
  };
}

function canned(extra: Canned = {}, voucher = draft()): Canned {
  return {
    whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: CAPS }),
    list_items: ok({ items: [] }),
    list_accounts: ok(accountsFixture),
    landed_cost_sources: ok({ receiptLines: LINES, bills: [BILL] }),
    landed_cost_list: ok({ items: [{ id: voucher.id, number: voucher.number, status: voucher.status, totalCostMinor: voucher.totalCostMinor, allocationMethod: voucher.allocationMethod, effectiveDate: voucher.effectiveDate, journalEntryId: voucher.journalEntryId }] }),
    landed_cost_get: ok({ voucher }),
    landed_cost_allocate_preview: ok({ lines: [] }),
    landed_cost_voucher_create: ok({ voucher: { ...voucher, id: 'lcv_new' } }),
    landed_cost_allocate_confirm: ok({ voucher: { ...voucher, status: 'allocated' } }),
    landed_cost_reverse: ok({ voucher: { ...voucher, status: 'reversed' } }),
    landed_cost_voucher_cancel: ok({ voucher: { ...voucher, status: 'cancelled' } }),
    settings_get: ok({ setting: { key: 'audit.ask_reason', value: 'never' } }),
    ...extra,
  };
}

function renderSurface(transport: Transport, path = '/landed-costs') {
  return render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter initialEntries={[path]}>
              <LandedCosts />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const L = de.landedCosts;

async function pick(user: ReturnType<typeof userEvent.setup>, scope: HTMLElement, combobox: string, option: string | RegExp, nth = 0) {
  await user.click(within(scope).getAllByRole('combobox', { name: combobox })[nth] as HTMLElement);
  await user.click(await screen.findByRole('option', { name: option }));
}

/** The open drawer (a dialog by its role) that holds `el`. */
function drawerOf(el: HTMLElement): HTMLElement {
  const drawer = screen.getAllByRole('dialog').find((d) => d.contains(el));
  if (drawer === undefined) throw new Error('no dialog holds the element');
  return drawer;
}

async function openCreate(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  const createBtn = await screen.findByRole('button', { name: L.create });
  await waitFor(() => expect(createBtn).not.toBeDisabled());
  await user.click(createBtn);
  const drawer = drawerOf(await screen.findByRole('button', { name: L.form.submit }));
  await within(drawer).findByText('WE-2026-0001');
  return drawer;
}

async function chooseAccounts(user: ReturnType<typeof userEvent.setup>, drawer: HTMLElement) {
  await pick(user, drawer, L.form.inventoryAccount, /^1200 /);
  await pick(user, drawer, L.form.clearingAccount, /^2300 /);
}

describe('D236 parseAmountCh (ek-line-comma)', () => {
  it('reads a decimal comma, a dot and the Swiss apostrophe exactly', () => {
    expect(parseAmountCh('12,50')).toBe(1250);
    expect(parseAmountCh('12.50')).toBe(1250);
    expect(parseAmountCh("1'234,5")).toBe(123450);
    expect(parseAmountCh('12')).toBe(1200);
    expect(parseAmountCh('12,505')).toBeNull();
    expect(parseAmountCh('abc')).toBeNull();
    expect(normaliseDecimalCh('0,9412')).toBe('0.9412');
  });
});

describe('D236 the create form sends what the person chose', () => {
  it('offers the posted lines from landed_cost_sources, a held line disabled (ek-lc-picker)', async () => {
    const user = userEvent.setup();
    renderSurface(recorder(canned()));
    const drawer = await openCreate(user);
    const boxA = within(drawer).getByRole('checkbox', { name: /WE-2026-0001/ });
    const boxC = within(drawer).getByRole('checkbox', { name: /WE-2026-0003/ });
    expect(boxA).not.toBeDisabled();
    expect(boxC).toBeDisabled();
  });

  it('sends "12,50" as 1250 Rappen, two cost lines and two receipt lines in one voucher (ek-line-comma, ek-lc-many)', async () => {
    const user = userEvent.setup();
    const t = recorder(canned());
    renderSurface(t);
    const drawer = await openCreate(user);
    await user.type(within(drawer).getAllByPlaceholderText('0.00')[0] as HTMLElement, '12,50');
    await user.click(within(drawer).getByRole('button', { name: 'Hinzufügen' }));
    await user.type(within(drawer).getAllByPlaceholderText('0.00')[1] as HTMLElement, "1'000,05");
    await user.click(within(drawer).getByRole('checkbox', { name: /WE-2026-0001/ }));
    await user.click(within(drawer).getByRole('checkbox', { name: /WE-2026-0002/ }));
    await chooseAccounts(user, drawer);
    await user.click(within(drawer).getByRole('button', { name: L.form.submit }));
    await waitFor(() => expect(t.inputOf('landed_cost_voucher_create')).toBeDefined());
    const input = t.inputOf('landed_cost_voucher_create') as Record<string, unknown>;
    expect(input.costLines).toEqual([
      { componentType: 'freight', amountMinor: 1250 },
      { componentType: 'insurance', amountMinor: 100005 },
    ]);
    expect(input.targetGrLineIds).toEqual(['grl_a', 'grl_b']);
    expect(input.currency).toBe('CHF');
    expect('fxRate' in input).toBe(false);
  });

  it('a picked forwarder bill fills the amount, the currency and the rate, and is linked (ek-lc-from-bill, ek-lc-fx)', async () => {
    const user = userEvent.setup();
    const t = recorder(canned());
    renderSurface(t);
    const drawer = await openCreate(user);
    await pick(user, drawer, L.form.fromBill, /Spedition Beispiel/);
    await user.click(within(drawer).getByRole('checkbox', { name: /WE-2026-0001/ }));
    await chooseAccounts(user, drawer);
    await user.click(within(drawer).getByRole('button', { name: L.form.submit }));
    await waitFor(() => expect(t.inputOf('landed_cost_voucher_create')).toBeDefined());
    const input = t.inputOf('landed_cost_voucher_create') as Record<string, unknown>;
    expect(input.sourceBillIds).toEqual(['vb_1']);
    expect(input.currency).toBe('EUR');
    expect(input.fxRate).toBe('0.9412');
    expect(input.costLines).toEqual([{ componentType: 'freight', amountMinor: 42000 }]);
  });

  it('renders the words of a refusal (ek-list-errors)', async () => {
    const user = userEvent.setup();
    const t = recorder(canned({ landed_cost_voucher_create: { status: 422, body: { ok: false, error: 'needs_fx_rate' } } }));
    renderSurface(t);
    const drawer = await openCreate(user);
    await user.type(within(drawer).getAllByPlaceholderText('0.00')[0] as HTMLElement, '10');
    await user.click(within(drawer).getByRole('checkbox', { name: /WE-2026-0001/ }));
    await chooseAccounts(user, drawer);
    await user.click(within(drawer).getByRole('button', { name: L.form.submit }));
    expect(await within(drawer).findByText(L.errors.needs_fx_rate)).toBeInTheDocument();
  });
});

describe('D236 the drawer writes', () => {
  async function openVoucher(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('row', { name: 'LC-2026-0002' }));
    await screen.findByText(/LC-2026-0002 ·/);
  }

  it('a manual draft sends the typed shares on confirm (ek-lc-manual)', async () => {
    const user = userEvent.setup();
    const t = recorder(canned({}, draft('manual')));
    renderSurface(t);
    await openVoucher(user);
    const shares = await screen.findAllByRole('textbox', { name: /Anteil für/ });
    await user.type(shares[0] as HTMLElement, '80');
    await user.type(shares[1] as HTMLElement, '20');
    await user.click(screen.getByRole('button', { name: L.confirm }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: L.confirm }));
    await waitFor(() => expect(t.inputOf('landed_cost_allocate_confirm')).toBeDefined());
    expect(t.inputOf('landed_cost_allocate_confirm')?.manualShares).toEqual({ lct_a: 0.8, lct_b: 0.2 });
  });

  it('the reverse sends no canned reason when none is asked (ek-lc-reason)', async () => {
    const user = userEvent.setup();
    const t = recorder(canned({}, draft('by_value', 'allocated')));
    renderSurface(t);
    await openVoucher(user);
    await user.click(screen.getByRole('button', { name: new RegExp(L.moreActions.replace('{number}', 'LC-2026-0002')) }));
    await user.click(await screen.findByRole('menuitem', { name: L.reverse }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: L.reverse }));
    await waitFor(() => expect(t.inputOf('landed_cost_reverse')).toBeDefined());
    expect('reason' in (t.inputOf('landed_cost_reverse') as Record<string, unknown>)).toBe(false);
  });

  it('the reverse sends the reason the person typed (ek-lc-reason)', async () => {
    const user = userEvent.setup();
    const t = recorder(canned({ settings_get: ok({ setting: { key: 'audit.ask_reason', value: 'optional' } }) }, draft('by_value', 'allocated')));
    renderSurface(t);
    await openVoucher(user);
    await user.click(screen.getByRole('button', { name: new RegExp(L.moreActions.replace('{number}', 'LC-2026-0002')) }));
    await user.click(await screen.findByRole('menuitem', { name: L.reverse }));
    const dialog = await screen.findByRole('alertdialog');
    await user.type(await within(dialog).findByLabelText(L.reverseDialog.reason), 'Fracht doppelt');
    await user.click(within(dialog).getByRole('button', { name: L.reverse }));
    await waitFor(() => expect(t.inputOf('landed_cost_reverse')).toBeDefined());
    expect(t.inputOf('landed_cost_reverse')?.reason).toBe('Fracht doppelt');
  });

  it('a draft is discarded through landed_cost_voucher_cancel (ek-lc-draft)', async () => {
    const user = userEvent.setup();
    const t = recorder(canned());
    renderSurface(t);
    await openVoucher(user);
    await user.click(screen.getByRole('button', { name: new RegExp(L.moreActions.replace('{number}', 'LC-2026-0002')) }));
    await user.click(await screen.findByRole('menuitem', { name: L.discard }));
    const dialog = await screen.findByRole('alertdialog');
    expect(t.inputOf('landed_cost_voucher_cancel')).toBeUndefined();
    await user.click(within(dialog).getByRole('button', { name: L.discard }));
    await waitFor(() => expect(t.inputOf('landed_cost_voucher_cancel')?.voucherId).toBe('lcv_1'));
  });
});

describe('D236 deep links', () => {
  it('?voucher= opens that voucher (the eVV Pendenz) and ?fromBill= opens the form made from the bill (ek-lc-from-bill seam)', async () => {
    renderSurface(recorder(canned()), '/landed-costs?voucher=lcv_1');
    expect(await screen.findByText(/LC-2026-0002 ·/)).toBeInTheDocument();
  });

  it('?fromBill= opens the create form with the bill amount filled', async () => {
    renderSurface(recorder(canned()), '/landed-costs?fromBill=vb_1');
    const submit = await screen.findByRole('button', { name: L.form.submit });
    const drawer = drawerOf(submit);
    expect(await within(drawer).findByDisplayValue('420.00')).toBeInTheDocument();
  });
});

describe('D236 ek-lc-estimate', () => {
  const settingsBy = (estimates: string): Handler => (input) =>
    ok({ setting: { key: input.key, value: input.key === 'landed_costs.estimates' ? estimates : 'never' } });

  it('off: the form offers no estimate choice', async () => {
    const user = userEvent.setup();
    renderSurface(recorder(canned({ settings_get: settingsBy('off') })));
    const drawer = await openCreate(user);
    expect(within(drawer).queryByRole('combobox', { name: L.form.estimate })).not.toBeInTheDocument();
  });

  it('on: a voucher can clear an allocated estimate, sent as trueUpOfVoucherId', async () => {
    const user = userEvent.setup();
    const t = recorder(
      canned({
        settings_get: settingsBy('on'),
        landed_cost_list: ok({
          items: [{ id: 'lcv_est', number: 'LC-2026-0009', status: 'allocated', isEstimated: true, totalCostMinor: 45000, allocationMethod: 'by_value', effectiveDate: '2026-03-08', journalEntryId: 'je_1' }],
        }),
      }),
    );
    renderSurface(t);
    const drawer = await openCreate(user);
    await user.type(within(drawer).getAllByPlaceholderText('0.00')[0] as HTMLElement, '520');
    await user.click(within(drawer).getByRole('checkbox', { name: /WE-2026-0001/ }));
    await chooseAccounts(user, drawer);
    await pick(user, drawer, L.form.estimate, 'Bereinigt LC-2026-0009');
    await user.click(within(drawer).getByRole('button', { name: L.form.submit }));
    await waitFor(() => expect(t.inputOf('landed_cost_voucher_create')).toBeDefined());
    const input = t.inputOf('landed_cost_voucher_create') as Record<string, unknown>;
    expect(input.trueUpOfVoucherId).toBe('lcv_est');
    expect('isEstimated' in input).toBe(false);
  });
});

describe('D236 slice C1: ek-lc-default-method and ek-lc-weight', () => {
  const settingsWith = (defaults: Record<string, string>): Handler => (input) => {
    const key = String(input.key);
    const type = key.startsWith('landed_costs.default_method.') ? key.slice('landed_costs.default_method.'.length) : null;
    return ok({ setting: { key, value: type !== null ? (defaults[type] ?? 'by_value') : 'never' } });
  };

  async function fillMinimal(user: ReturnType<typeof userEvent.setup>, drawer: HTMLElement) {
    await user.type(within(drawer).getAllByPlaceholderText('0.00')[0] as HTMLElement, '300');
    await user.click(within(drawer).getByRole('checkbox', { name: /WE-2026-0001/ }));
    await user.click(within(drawer).getByRole('checkbox', { name: /WE-2026-0002/ }));
    await chooseAccounts(user, drawer);
  }

  it('ek-lc-default-method: the form shows the freight default and sends no method, so the engine default applies', async () => {
    const user = userEvent.setup();
    const t = recorder(canned({ settings_get: settingsWith({ freight: 'by_qty' }) }));
    renderSurface(t);
    const drawer = await openCreate(user);
    await waitFor(() => expect(within(drawer).getByRole('combobox', { name: L.form.method })).toHaveTextContent(L.method.by_qty));
    await fillMinimal(user, drawer);
    await user.click(within(drawer).getByRole('button', { name: L.form.submit }));
    await waitFor(() => expect(t.inputOf('landed_cost_voucher_create')).toBeDefined());
    expect('allocationMethod' in (t.inputOf('landed_cost_voucher_create') as Record<string, unknown>)).toBe(false);
  });

  it('ek-lc-default-method: a method the person picks is sent', async () => {
    const user = userEvent.setup();
    const t = recorder(canned({ settings_get: settingsWith({}) }));
    renderSurface(t);
    const drawer = await openCreate(user);
    await fillMinimal(user, drawer);
    await pick(user, drawer, L.form.method, L.method.equal);
    await user.click(within(drawer).getByRole('button', { name: L.form.submit }));
    await waitFor(() => expect(t.inputOf('landed_cost_voucher_create')).toBeDefined());
    expect(t.inputOf('landed_cost_voucher_create')?.allocationMethod).toBe('equal');
  });

  it('ek-lc-weight: by weight is offered, asks a measure per picked line, and sends it in grams', async () => {
    const user = userEvent.setup();
    const t = recorder(canned({ settings_get: settingsWith({}) }));
    renderSurface(t);
    const drawer = await openCreate(user);
    await fillMinimal(user, drawer);
    await pick(user, drawer, L.form.method, L.method.by_weight);
    await user.type(within(drawer).getByRole('textbox', { name: /Gewicht von WE-2026-0001/ }), '1,5');
    // One line without a measure: refused here with the engine's words, nothing sent.
    await user.click(within(drawer).getByRole('button', { name: L.form.submit }));
    expect(await within(drawer).findByText(L.errors.missing_measure)).toBeInTheDocument();
    expect(t.inputOf('landed_cost_voucher_create')).toBeUndefined();
    await user.type(within(drawer).getByRole('textbox', { name: /Gewicht von WE-2026-0002/ }), '0.5');
    await user.click(within(drawer).getByRole('button', { name: L.form.submit }));
    await waitFor(() => expect(t.inputOf('landed_cost_voucher_create')).toBeDefined());
    const input = t.inputOf('landed_cost_voucher_create') as Record<string, unknown>;
    expect(input.allocationMethod).toBe('by_weight');
    expect(input.targetMeasures).toEqual({ grl_a: { weightMilli: 1500 }, grl_b: { weightMilli: 500 } });
  });

  it('ek-lc-weight: an item that carries its volume needs nothing typed', async () => {
    const user = userEvent.setup();
    const lines = LINES.map((l) => ({ ...l, volumeMilli: l.id === 'grl_a' ? 2_000_000 : 3_000_000 }));
    const t = recorder(canned({ settings_get: settingsWith({}), landed_cost_sources: ok({ receiptLines: lines, bills: [BILL] }) }));
    renderSurface(t);
    const drawer = await openCreate(user);
    await fillMinimal(user, drawer);
    await pick(user, drawer, L.form.method, L.method.by_volume);
    expect(within(drawer).getByRole('textbox', { name: /Volumen von WE-2026-0001/ })).toHaveValue('2');
    await user.click(within(drawer).getByRole('button', { name: L.form.submit }));
    await waitFor(() => expect(t.inputOf('landed_cost_voucher_create')).toBeDefined());
    expect(t.inputOf('landed_cost_voucher_create')?.targetMeasures).toEqual({ grl_a: { volumeMilli: 2_000_000 }, grl_b: { volumeMilli: 3_000_000 } });
  });
});
