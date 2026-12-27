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
import { personIs } from '../../lib/person';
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

const CAPS = ['read_master_data', 'procurement.landed_cost', 'cancel_bookings'];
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
    expect('inventoryAccountId' in input, 'the engine takes the stock account of the setting').toBe(false);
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

  it.each([[0, 'setting_names_other_account'], [1, 'setting_names_other_account_closed']] as const)('names both accounts when stock stands on another account than the setting says (%i in a closed year)', async (closed, words) => {
    const user = userEvent.setup();
    const refusal = { ok: false, error: 'setting_names_other_account', setting: 'inventory.control_account', stockAccountNumber: '1200', settingShouldName: { accountId: 'acc_1300', accountNumber: '1300' }, closed };
    renderSurface(recorder(canned({ landed_cost_voucher_create: { status: 422, body: refusal } })));
    const drawer = await openCreate(user);
    await user.type(within(drawer).getAllByPlaceholderText('0.00')[0] as HTMLElement, '10');
    await user.click(within(drawer).getByRole('checkbox', { name: /WE-2026-0001/ }));
    await chooseAccounts(user, drawer);
    await user.click(within(drawer).getByRole('button', { name: L.form.submit }));
    const said = L.errors[words].replaceAll('{account}', '1300').replaceAll('{stockAccount}', '1200');
    expect(await within(drawer).findByText(said)).toBeInTheDocument();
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

describe('LandedCosts, a half-typed new voucher (D315)', () => {
  it('is there again after the page changed, and the form opens empty once saved', async () => {
    personIs('studio');
    const user = userEvent.setup();
    const t = recorder(canned());
    const open = async () => {
      const page = renderSurface(t);
      const drawer = await openCreate(user);
      const amount = () => within(drawer).getAllByPlaceholderText('0.00')[0] as HTMLElement;
      const line = () => within(drawer).getByRole('checkbox', { name: /WE-2026-0001/ });
      return { page, drawer, amount, line };
    };
    let form = await open();
    await user.type(form.amount(), '12.50');
    await user.click(form.line());
    form.page.unmount();
    form = await open();
    expect(form.amount()).toHaveValue('12.50');
    expect(form.line()).toBeChecked();
    await chooseAccounts(user, form.drawer);
    await user.click(within(form.drawer).getByRole('button', { name: L.form.submit }));
    await waitFor(() => expect(t.inputOf('landed_cost_voucher_create')).toBeDefined());
    form.page.unmount();
    form = await open();
    expect(form.amount()).toHaveValue('');
    expect(form.line()).not.toBeChecked();
  });

  it('a link from a bill never overwrites what was begun by hand, and its own entry stays as typed', async () => {
    personIs('studio');
    const user = userEvent.setup();
    const amountOf = async (drawer: HTMLElement | null) => {
      const place = drawer ?? drawerOf(await screen.findByRole('button', { name: L.form.submit }));
      return within(place).getAllByPlaceholderText('0.00')[0] as HTMLElement;
    };
    const linked = '/landed-costs?fromBill=vb_1';
    let page = renderSurface(recorder(canned()));
    await user.type(await amountOf(await openCreate(user)), '12.50');
    page.unmount();
    page = renderSurface(recorder(canned()), linked);
    const amount = await amountOf(null);
    await waitFor(() => expect(amount).not.toHaveValue(''));
    expect(amount).not.toHaveValue('12.50');
    await user.clear(amount);
    await user.type(amount, '77.00');
    page.unmount();
    page = renderSurface(recorder(canned()), linked);
    expect(await amountOf(null)).toHaveValue('77.00');
    page.unmount();
    renderSurface(recorder(canned()));
    expect(await amountOf(await openCreate(user))).toHaveValue('12.50');
  });

  it('a link stays with its bill, and a voucher begun with the button is not the bill\'s', async () => {
    personIs('studio');
    const user = userEvent.setup();
    const page = renderSurface(recorder(canned()), '/landed-costs?fromBill=vb_1');
    let drawer = drawerOf(await screen.findByRole('button', { name: L.form.submit }));
    const bill = () => within(drawer).getByLabelText(L.form.fromBill);
    expect(bill()).toHaveTextContent(/Spedition Beispiel/);
    expect(bill()).toBeDisabled();
    await user.click(within(drawer).getByRole('button', { name: L.close }));
    drawer = await openCreate(user);
    expect(bill()).toBeEnabled();
    expect(bill()).not.toHaveTextContent(/Spedition Beispiel/);
    await user.type(within(drawer).getAllByPlaceholderText('0.00')[0] as HTMLElement, '12.50');
    page.unmount();
    renderSurface(recorder(canned()), '/landed-costs?fromBill=vb_1');
    drawer = drawerOf(await screen.findByRole('button', { name: L.form.submit }));
    expect(within(drawer).getAllByPlaceholderText('0.00')[0]).toHaveValue('420.00');
  });

  it('after a voucher from the link, the next one starts empty', async () => {
    personIs('studio');
    const user = userEvent.setup();
    const t = recorder(canned());
    renderSurface(t, '/landed-costs?fromBill=vb_1');
    let drawer = drawerOf(await screen.findByRole('button', { name: L.form.submit }));
    await user.click(await within(drawer).findByRole('checkbox', { name: /WE-2026-0001/ }));
    await chooseAccounts(user, drawer);
    await user.click(within(drawer).getByRole('button', { name: L.form.submit }));
    await waitFor(() => expect(t.inputOf('landed_cost_voucher_create')).toBeDefined());
    expect(t.inputOf('landed_cost_voucher_create')).toMatchObject({ sourceBillIds: ['vb_1'], currency: 'EUR', fxRate: '0.9412', costLines: [{ amountMinor: 42000 }] });
    drawer = await openCreate(user);
    expect(within(drawer).getByLabelText(L.form.fromBill)).not.toHaveTextContent(/Spedition Beispiel/);
    expect(within(drawer).getAllByPlaceholderText('0.00')[0]).toHaveValue('');
    // The clearing account stands for the next voucher.
    expect(within(drawer).getByLabelText(L.form.clearingAccount)).toHaveTextContent(/^2300 /);
  });

  it('a ticked receipt line and a bill that are no longer offered still show, and the line can be unticked', async () => {
    personIs('studio');
    const user = userEvent.setup();
    const page = renderSurface(recorder(canned()));
    let drawer = await openCreate(user);
    await pick(user, drawer, L.form.fromBill, /Spedition Beispiel/);
    await user.click(within(drawer).getByRole('checkbox', { name: /WE-2026-0002/ }));
    page.unmount();
    renderSurface(recorder(canned({ landed_cost_sources: ok({ receiptLines: LINES.slice(0, 1), bills: [] }) })));
    drawer = await openCreate(user);
    expect(within(drawer).getByLabelText(L.form.fromBill)).toHaveTextContent(/Spedition Beispiel/);
    const line = within(drawer).getByRole('checkbox', { name: /WE-2026-0002/ });
    expect(line).toBeChecked();
    await user.click(line);
    expect(within(drawer).queryByRole('checkbox', { name: /WE-2026-0002/ })).toBeNull();
  });

  it('every field comes back: the second save after a lost answer is the first one again, whatever has left its list since', async () => {
    personIs('studio');
    const user = userEvent.setup();
    const estimate = { id: 'lcv_est', number: 'LC-2026-0009', status: 'allocated', isEstimated: true, totalCostMinor: 45000, allocationMethod: 'by_value', effectiveDate: '2026-03-08', journalEntryId: 'je_1' };
    const lost = { landed_cost_voucher_create: { status: 500, body: { ok: false, error: 'transport_error' } } };
    const first = recorder(
      canned({ ...lost, landed_cost_list: ok({ items: [estimate] }), settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'landed_costs.estimates' ? 'on' : 'never' } }) }),
    );
    const save = async (t: Recorder, drawer: HTMLElement) => {
      await user.click(within(drawer).getByRole('button', { name: L.form.submit }));
      await waitFor(() => expect(t.inputOf('landed_cost_voucher_create')).toBeDefined());
      return t.inputOf('landed_cost_voucher_create');
    };
    const page = renderSurface(first);
    let drawer = await openCreate(user);
    await pick(user, drawer, L.form.fromBill, /Spedition Beispiel/);
    await user.click(within(drawer).getByRole('checkbox', { name: /WE-2026-0002/ }));
    await user.click(within(drawer).getByRole('checkbox', { name: /WE-2026-0001/ }));
    await pick(user, drawer, L.form.method, L.method.by_weight);
    await user.type(within(drawer).getByRole('textbox', { name: /Gewicht von WE-2026-0001/ }), '1,5');
    await user.type(within(drawer).getByRole('textbox', { name: /Gewicht von WE-2026-0002/ }), '0.5');
    await chooseAccounts(user, drawer);
    await pick(user, drawer, L.form.varianceAccount, /^4200 /);
    await pick(user, drawer, L.form.estimate, 'Bereinigt LC-2026-0009');
    const sent = await save(first, drawer);
    expect(sent).toMatchObject({ sourceBillIds: ['vb_1'], targetGrLineIds: ['grl_b', 'grl_a'], allocationMethod: 'by_weight', trueUpOfVoucherId: 'lcv_est' });
    expect(sent).toHaveProperty('varianceAccountId');
    page.unmount();

    const second = recorder(canned({ ...lost, list_accounts: ok({ accounts: [] }), landed_cost_sources: ok({ receiptLines: LINES.slice(0, 1), bills: [] }), settings_get: { status: 500, body: { ok: false, error: 'transport_error' } } }));
    renderSurface(second);
    drawer = await openCreate(user);
    expect(within(drawer).getByLabelText(L.form.estimate)).toHaveTextContent('Bereinigt LC-2026-0009');
    expect(await save(second, drawer)).toEqual(sent);
  });
});
