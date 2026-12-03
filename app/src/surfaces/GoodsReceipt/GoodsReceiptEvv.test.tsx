/**
 * D236 Einkauf (slice D), ek-ch-evv: the Veranlagungsverfügung slot of a POSTED receipt. It reads `evv_get`, files
 * through `evv_file` (the number, optionally one of the receipt's files) and is absent on a draft. Copy through the
 * catalogue only.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import GoodsReceipt from './index';
import po from '../Purchasing/messages.de-CH.json';

type Handler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | Handler>;
type Call = { action: string; input: Record<string, unknown> };

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const evvWords = po.po.d.evv;

function canned(status: string, evv: Record<string, unknown> | null, extra: Canned = {}): Canned {
  return {
    whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['read_master_data', 'manage_master_data'] }),
    goods_receipt_list: ok({ goodsReceipts: [{ id: 'gr_1', number: 'GR-2026-0001', status, poId: 'po_1', poNumber: 'PO-2026-0001', supplierName: 'Lieferant GmbH', receivedAt: '2026-03-04', lineCount: 1, valueRappen: 40000, overReceiptQty: 0 }] }),
    goods_receipt_get: ok({
      goodsReceipt: {
        id: 'gr_1', number: 'GR-2026-0001', status, poId: 'po_1', receivedAt: '2026-03-04', note: null, hasOverReceipt: false,
        lines: [{ id: 'grl_1', poLineId: 'pol_1', description: 'Rohstoff', qty: 4, unitCostRappen: 10000, inspectionStatus: 'none', movementId: null, reversalMovementId: null, rejectReason: null, overReceiptQty: 0 }],
        events: [],
      },
    }),
    goods_receipt_preview: ok({ valueRappen: 40000, postable: true, issues: [], lines: [] }),
    po_list: ok({ pos: [] }),
    po_get: ok({ lines: [] }),
    list_items: ok({ items: [] }),
    evv_get: ok({ evv }),
    files_list_linked: ok({ files: [] }),
    ...extra,
  };
}

function mount(c: Canned, calls: Call[] = []) {
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: input ?? {} });
    const entry = c[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter initialEntries={['/goods-receipts']}>
            <GoodsReceipt />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return calls;
}

describe('the Veranlagungsverfügung slot (ek-ch-evv)', () => {
  it('a posted receipt shows its filed eVV number', async () => {
    mount(canned('posted', { evvId: 'evv_1', entityKind: 'goods_receipt', entityId: 'gr_1', evvNumber: '26CH0001234567', fileId: null }));
    await userEvent.click(await screen.findByRole('row', { name: /GR-2026-0001/ }));
    const slot = await screen.findByRole('region', { name: evvWords.title });
    expect(await within(slot).findByText('26CH0001234567')).toBeTruthy();
  });

  it('files a number through evv_file on the receipt, with its own key', async () => {
    const calls: Call[] = [];
    mount(canned('posted', null, { evv_file: ok({ evv: { evvNumber: '26CH0009' } }) }), calls);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('row', { name: /GR-2026-0001/ }));
    const slot = await screen.findByRole('region', { name: evvWords.title });
    await user.click(within(slot).getByRole('button', { name: new RegExp(evvWords.save) }));
    await user.type(within(slot).getByLabelText(evvWords.number), '26CH0009');
    await user.click(within(slot).getByRole('button', { name: evvWords.save }));
    await waitFor(() => expect(calls.some((c) => c.action === 'evv_file')).toBe(true));
    const filed = calls.find((c) => c.action === 'evv_file');
    expect(filed?.input).toMatchObject({ entityKind: 'goods_receipt', entityId: 'gr_1', evvNumber: '26CH0009' });
    expect(typeof filed?.input.idempotencyKey).toBe('string');
  });

  it('a draft receipt has no slot', async () => {
    mount(canned('draft', null));
    await userEvent.click(await screen.findByRole('row', { name: /GR-2026-0001/ }));
    await screen.findAllByText('Rohstoff');
    expect(screen.queryByRole('region', { name: evvWords.title })).toBeNull();
  });
});
