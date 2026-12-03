/**
 * A55 Einkauf -> Rücksendungen: the list with the return opening in place, the figures verbatim from the read verb,
 * the send fired once from its icon button, and the A24 pre-disable gate. A fake transport answers canned verbs and
 * records every call, so an accidental or missing write bites. Copy is read off the de-CH catalogue.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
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
    expect(await screen.findByText('CHF 811.05')).toBeInTheDocument();
    expect(screen.getByText(de.supplierReturns.status.draft)).toBeInTheDocument();
    await user.click(screen.getByRole('row', { name: new RegExp(ROW.number) }));
    expect(await screen.findByText('CHF 750.25')).toBeInTheDocument();
    expect(screen.getByText('CHF 60.80')).toBeInTheDocument();
    expect(screen.getByText(de.supplierReturns.reason.defective)).toBeInTheDocument();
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
