/**
 * A55 Einkauf -> Rücksendungen: the list with the return opening in place, the figures verbatim from the read verb,
 * the send fired once from its icon button, and the A24 pre-disable gate. A fake transport answers canned verbs and
 * records every call, so an accidental or missing write bites. Copy is read off the de-CH catalogue.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { personIs } from '../../lib/person';
import SupplierReturns from './index';
import de from './messages.de-CH.json';

type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

interface Recording extends Transport {
  calls: string[];
}
function recording(canned: Canned): Recording {
  const calls: string[] = [];
  const fn = (async (action: string, input: Record<string, unknown>) => {
    calls.push(action);
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  }) as Recording;
  fn.calls = calls;
  return fn;
}

const whoami = (capabilities: string[]): RestResponse =>
  ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities });

const ROW = {
  id: 'srtn_1',
  number: 'RS-2026-0001',
  kind: 'goods',
  status: 'draft',
  returnDate: '2026-08-11',
  supplierName: 'Beispiel Lieferant AG',
  grNumber: 'GR-2026-0001',
  currency: 'CHF',
  expectedGrossMinor: 811_05, // -> 811.05, a figure no recomputation lands on by chance
  creditedGrossMinor: 0,
};

function canned(capabilities: string[]): Canned {
  return {
    whoami: whoami(capabilities),
    supplier_return_list: ok({ supplierReturns: [ROW] }),
    supplier_return_get: ok({
      supplierReturn: { ...ROW, reopenMode: null },
      lines: [{ id: 'rsl_1', description: 'Winkel 40 mm', qty: 3, taxCode: 'VST-M', reasonCode: 'defective', expectedNetMinor: 750_25, expectedTaxMinor: 60_80, reopenedQty: 0 }],
      credits: [],
      events: [],
    }),
    supplier_return_send: ok({ supplierReturn: { ...ROW, status: 'sent' }, lines: [], credits: [], events: [], sentReturnId: ROW.id }),
  };
}

function mount(transport: Transport) {
  return render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>
              <SupplierReturns />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('SupplierReturns', () => {
  it('lists the returns with the expected credit verbatim and opens one in place with its lines', async () => {
    const user = userEvent.setup();
    mount(recording(canned(['manage_master_data', 'read_master_data'])));
    // One currency in every row stands once, in the head (`tables.currency_place`).
    expect(await screen.findByText('811.05')).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: `${de.supplierReturns.col.expected} CHF` })).toBeInTheDocument();
    expect(screen.getByText(de.supplierReturns.status.draft)).toBeInTheDocument();
    await user.click(screen.getByRole('row', { name: new RegExp(ROW.number) }));
    expect(await screen.findByText('CHF 750.25')).toBeInTheDocument();
    expect(screen.getByText('CHF 60.80')).toBeInTheDocument();
    expect(screen.getByText(de.supplierReturns.reason.defective)).toBeInTheDocument();
  });

  it('sorts by the date', async () => {
    const c = canned(['read_master_data']);
    c.supplier_return_list = ok({ supplierReturns: [ROW, { ...ROW, id: 'srtn_2', number: 'RS-2026-0002', returnDate: '2026-07-01' }] });
    mount(recording(c));
    await screen.findByText(ROW.number);
    const order = () => screen.getAllByRole('rowheader').map((h) => (h.textContent ?? '').match(/RS-2026-\d+/)?.[0]);
    expect(order()).toEqual(['RS-2026-0001', 'RS-2026-0002']);
    await userEvent.setup().click(within(screen.getByRole('columnheader', { name: (n) => n.includes(de.supplierReturns.col.date) })).getAllByRole('button')[0]!);
    expect(order()).toEqual(['RS-2026-0002', 'RS-2026-0001']);
  });

  it('sends the draft once from its icon button', async () => {
    const user = userEvent.setup();
    const t = recording(canned(['manage_master_data', 'read_master_data']));
    mount(t);
    await user.click(await screen.findByRole('row', { name: new RegExp(ROW.number) }));
    await screen.findByText('CHF 750.25');
    await user.click(screen.getByRole('button', { name: new RegExp(de.supplierReturns.action.send) }));
    await waitFor(() => expect(t.calls.filter((c) => c === 'supplier_return_send')).toHaveLength(1));
  });

  it('pre-disables every write without manage_master_data', async () => {
    const user = userEvent.setup();
    const t = recording(canned(['read_master_data']));
    mount(t);
    await user.click(await screen.findByRole('row', { name: new RegExp(ROW.number) }));
    await screen.findByText('CHF 750.25');
    expect(screen.getByRole('button', { name: new RegExp(de.supplierReturns.action.send) })).toBeDisabled();
    expect(screen.getByRole('button', { name: new RegExp(de.supplierReturns.new) })).toBeDisabled();
    expect(t.calls.filter((c) => c.startsWith('supplier_return_') && c !== 'supplier_return_list' && c !== 'supplier_return_get')).toHaveLength(0);
  });

  // D236 slice E: the return paper, a read every reader may fetch (no write right needed), handed over as a download.
  it('downloads the return PDF through supplier_return_render, also for a reader', async () => {
    const user = userEvent.setup();
    const c = canned(['read_master_data']);
    c.supplier_return_render = ok({ returnId: ROW.id, filename: 'RS-2026-0001.pdf', mime: 'application/pdf', contentBase64: btoa('%PDF-1.4') });
    const t = recording(c);
    const made: string[] = [];
    const created = URL.createObjectURL;
    const revoked = URL.revokeObjectURL;
    URL.createObjectURL = () => {
      made.push('blob');
      return 'blob:rs';
    };
    URL.revokeObjectURL = () => undefined;
    try {
      mount(t);
      await user.click(await screen.findByRole('row', { name: new RegExp(ROW.number) }));
      await screen.findByText('CHF 750.25');
      const button = screen.getByRole('button', { name: new RegExp(de.supplierReturns.action.download) });
      expect(button).not.toBeDisabled();
      await user.click(button);
      await waitFor(() => expect(t.calls.filter((x) => x === 'supplier_return_render')).toHaveLength(1));
      await waitFor(() => expect(made).toHaveLength(1));
    } finally {
      URL.createObjectURL = created;
      URL.revokeObjectURL = revoked;
    }
  });
});

describe('SupplierReturns, a half-typed new return (D315)', () => {
  it('is there again after the page changed, and the form opens empty once saved', async () => {
    personIs('studio');
    const user = userEvent.setup();
    const c = canned(['read_master_data', 'manage_master_data']);
    c.goods_receipt_list = ok({ goodsReceipts: [{ id: 'gr_1', number: 'GR-2026-0001', supplierName: 'Beispiel Lieferant AG' }] });
    c.supplier_return_returnable = ok({ lines: [{ grLineId: 'grl_1', description: 'Winkel 40 mm', returnableQty: 3 }], reasons: [] });
    c.supplier_return_create = ok({ supplierReturn: ROW });
    const open = async () => {
      const page = mount(recording(c));
      await screen.findByRole('row', { name: new RegExp(ROW.number) });
      const add = screen.getByRole('button', { name: new RegExp(de.supplierReturns.new) });
      await waitFor(() => expect(add).toBeEnabled());
      await user.click(add);
      return { page, qty: await screen.findByLabelText(de.supplierReturns.form.qtyOf.replace('{line}', 'Winkel 40 mm')) };
    };
    let form = await open();
    await user.type(form.qty, '2');
    form.page.unmount();
    form = await open();
    expect(form.qty).toHaveValue('2');
    await user.click(screen.getByRole('button', { name: de.supplierReturns.save }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    form.page.unmount();
    expect((await open()).qty).toHaveValue('');
  });

  it.each([
    ['can no longer be returned', () => ok({ lines: [{ grLineId: 'grl_2', description: 'Schraube', returnableQty: 9 }], reasons: [] }), 0],
    ['could not be read', () => ({ status: 0, body: { ok: false, error: 'transport_error' } }), 1],
  ])('a quantity whose line %s stays in sight and goes out', async (_, later, told) => {
    personIs('studio');
    const user = userEvent.setup();
    const sent: Array<Record<string, unknown>> = [];
    let first = true;
    const c = canned(['read_master_data', 'manage_master_data']);
    c.goods_receipt_list = ok({ goodsReceipts: [{ id: 'gr_1', number: 'GR-2026-0001', supplierName: 'Beispiel Lieferant AG' }] });
    c.supplier_return_returnable = () => (first ? ok({ lines: [{ grLineId: 'grl_1', description: 'Winkel 40 mm', returnableQty: 3 }], reasons: [] }) : later());
    c.supplier_return_create = (input: Record<string, unknown>) => (sent.push(input), { status: 422, body: { ok: false, error: 'nothing_returnable' } });
    const open = async () => {
      const page = mount(recording(c));
      await screen.findByRole('row', { name: new RegExp(ROW.number) });
      const add = screen.getByRole('button', { name: new RegExp(de.supplierReturns.new) });
      await waitFor(() => expect(add).toBeEnabled());
      await user.click(add);
      return page;
    };
    const page = await open();
    await user.type(await screen.findByLabelText(de.supplierReturns.form.qtyOf.replace('{line}', 'Winkel 40 mm')), '2');
    page.unmount();
    first = false;
    await open();
    const left = await screen.findByLabelText(de.supplierReturns.form.qtyOf.replace('{line}', 'Nicht in der Liste'));
    expect(left).toHaveValue('2');
    expect(screen.queryByText(de.supplierReturns.nothingReturnable)).toBeNull();
    expect(screen.queryAllByRole('alert')).toHaveLength(told);
    // Emptied to be typed again it stays.
    await user.clear(left);
    await user.type(left, '2');
    await user.click(screen.getByRole('button', { name: de.supplierReturns.save }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ grId: 'gr_1', lines: [{ grLineId: 'grl_1', qty: 2 }] });
  });

  it('stays with the receipt it was typed for, and keeps its day', async () => {
    personIs('studio');
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-07-14T10:00:00Z') });
    try {
      const user = userEvent.setup();
      const asked: Array<Record<string, unknown>> = [];
      const WE = (n: number) => ({ id: `gr_${n}`, number: `GR-2026-000${n}`, supplierName: 'Beispiel Lieferant AG' });
      const FIRST = WE(1);
      const open = async (receipts: unknown[]) => {
        const c = canned(['read_master_data', 'manage_master_data']);
        c.goods_receipt_list = ok({ goodsReceipts: receipts });
        c.supplier_return_returnable = (input: Record<string, unknown>) => ok({ lines: [{ grLineId: `line_${String(input.grId)}`, description: 'Winkel 40 mm', returnableQty: 3 }], reasons: receipts.includes(FIRST) ? ['Bruch'] : [] });
        c.supplier_return_create = (input: Record<string, unknown>) => {
          asked.push(input);
          return { status: 500, body: { ok: false, error: 'transport_error' } };
        };
        const page = mount(recording(c));
        await screen.findByRole('row', { name: new RegExp(ROW.number) });
        const add = screen.getByRole('button', { name: new RegExp(de.supplierReturns.new) });
        await waitFor(() => expect(add).toBeEnabled());
        await user.click(add);
        return { page, qty: await screen.findByLabelText(de.supplierReturns.form.qtyOf.replace('{line}', 'Winkel 40 mm')) };
      };
      const save = async (times: number) => {
        await user.click(screen.getByRole('button', { name: de.supplierReturns.save }));
        await waitFor(() => expect(asked).toHaveLength(times));
      };
      let form = await open([FIRST]);
      await user.type(form.qty, '2');
      await user.click(await screen.findByRole('combobox', { name: de.supplierReturns.form.reason }));
      await user.click(await screen.findByRole('option', { name: 'Bruch' }));
      await save(1);
      expect(asked[0]).toMatchObject({ grId: 'gr_1', returnDate: '2026-07-14', lines: [{ grLineId: 'line_gr_1', qty: 2 }] });
      form.page.unmount();
      vi.setSystemTime(new Date('2026-07-15T10:00:00Z'));
      form = await open([WE(2)]);
      expect(document.getElementById('srt-gr')).toHaveTextContent('GR-2026-0001 Beispiel Lieferant AG');
      expect(form.qty).toHaveValue('2');
      expect(screen.getByRole('combobox', { name: de.supplierReturns.form.reason })).toHaveTextContent('Bruch');
      await save(2);
      expect(asked[1]).toEqual(asked[0]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('D353: a return agreed with the supplier first', () => {
  const line = { id: 'rsl_1', grLineId: 'grl_1', description: 'Winkel 40 mm', qty: 3, taxCode: 'VST-M', reasonCode: null, expectedNetMinor: 750_25, expectedTaxMinor: 60_80, reopenedQty: 0, askedQty: null, agreedUnitPriceMicro: null };
  const withMode = (agreement: unknown, extra: Canned = {}): Canned => ({
    ...canned(['read_master_data', 'manage_master_data']),
    settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'supplier_returns.agreement' ? 'required' : 'off' } }),
    supplier_return_get: ok({ supplierReturn: { ...ROW, reopenMode: null, agreement }, lines: [line], credits: [], events: [] }),
    ...extra,
  });
  const open = async () => userEvent.click(await screen.findByRole('row', { name: new RegExp(ROW.number) }));

  it('the agreement carries their number, the smaller quantity and the price in millionths', async () => {
    let sent: Record<string, unknown> | undefined;
    mount(recording(withMode(null, { supplier_return_agree: (input) => ((sent = input), ok({})) })));
    await open();
    await userEvent.click(await screen.findByRole('button', { name: new RegExp(de.supplierReturns.agreement.record) }));
    await userEvent.click(await screen.findByRole('menuitem', { name: de.supplierReturns.agreement.agree }));
    await userEvent.type(await screen.findByLabelText(de.supplierReturns.agreement.ref), 'RMA-77');
    const qty = screen.getByRole('textbox', { name: de.supplierReturns.agreement.qty });
    await userEvent.clear(qty);
    await userEvent.type(qty, '2');
    await userEvent.type(screen.getByPlaceholderText(de.supplierReturns.agreement.asOrdered), '1.50');
    await userEvent.click(screen.getByRole('button', { name: de.supplierReturns.agreement.agree }));
    await waitFor(() => expect(sent).toMatchObject({ supplierRef: 'RMA-77', lines: [{ grLineId: 'grl_1', qty: 2, unitPriceMicro: 1_500_000 }] }));
  });

  it('a refused send can be sent once more, and the answer stands in words', async () => {
    const asked: Record<string, unknown>[] = [];
    mount(
      recording(
        withMode(
          { state: 'declined', supplierRef: null, note: 'Sonderanfertigung', at: '2026-08-10T09:00:00.000Z' },
          { supplier_return_send: (input) => (asked.push(input), input.withoutAgreement === true ? ok({}) : { status: 422, body: { ok: false, error: 'return_declined', returnId: ROW.id } }) },
        ),
      ),
    );
    await open();
    expect(await screen.findByText(/Abgelehnt am 10.08.2026: Sonderanfertigung/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: new RegExp(de.supplierReturns.action.send) }));
    await userEvent.click(await screen.findByRole('button', { name: de.supplierReturns.agreement.sendAnyway }));
    await waitFor(() => expect(asked).toHaveLength(2));
    expect(asked[1]?.withoutAgreement).toBe(true);
  });

  it('off, nothing is offered', async () => {
    mount(recording(canned(['read_master_data', 'manage_master_data'])));
    await open();
    await screen.findByRole('button', { name: new RegExp(de.supplierReturns.action.send) });
    expect(screen.queryByRole('button', { name: new RegExp(de.supplierReturns.agreement.record) })).toBeNull();
  });
});
