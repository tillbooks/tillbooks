/**
 * The opened order offers only what the engine takes: goods are received for an order, never for an agreement, which is
 * only called off (`blanket_not_receivable`). Invented data only.
 */
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../../i18n';
import { OrderPanel, type PanelDetail } from './OrderPanel';
import de from './messages.de-CH.json';

const nothing = () => {};

function open(kind: string) {
  const detail: PanelDetail = {
    po: { id: 'po_1', number: 'BE-2026-0005', kind, status: 'sent', revision: 1, currency: 'CHF', totalRappen: 69000, expectedOn: null },
    lines: [{ id: 'pl_1', itemId: 'i_1', itemName: 'Rohkaffee Muster', description: null, qty: 100, unitPriceRappen: 690, receivedQty: 0, openQty: 100, taxCode: 'VST-M' }],
    receipts: [],
    matches: [],
  };
  render(
    <I18nProvider>
      <MemoryRouter>
        <OrderPanel detail={detail} supplierName="Muster Import AG" itemName={() => ''} itemUnit={() => 'kg'} projectName={() => ''} bills={[]} canWrite onSend={nothing} onEdit={nothing} onReceipt={nothing} onOpenAll={nothing} />
      </MemoryRouter>
    </I18nProvider>,
  );
  return screen.queryByRole('button', { name: de.po.action.receipt });
}

describe('OrderPanel: receiving goods', () => {
  it('is offered for a sent order with goods open', () => {
    expect(open('order')).not.toBeNull();
  });
  it('is not offered for an agreement, which the engine never receives', () => {
    expect(open('blanket')).toBeNull();
  });
});
