/** The item page on the real engine, for tests that book something first and then read what the page says. Invented data only. */
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import { itemBook } from '../../../../test-support/itemBook.mjs';
import { AgentDock } from '../../../app/agent/AgentDock';
import { AgentProvider } from '../../../app/agent/store';
import { WorkspaceProvider } from '../../../app/workspace';
import { I18nProvider } from '../../../i18n';
import { CapabilitiesProvider } from '../../../lib/CapabilitiesProvider';
import { TillClient, type RestResponse, type Transport } from '../../../lib/client';
import { TillClientProvider } from '../../../lib/client-context';
import { PrefsProvider } from '../../../lib/prefs';
import { ItemsSurface } from '../index';

export type Row = Record<string, any>;
export type Book = ReturnType<typeof itemBook>;
export const S: { book: Book; calls: { action: string; input: Row; body: Row }[]; between: ((a: string, i: Row) => RestResponse | Promise<void> | undefined) | null } = { book: null as never, calls: [], between: null };
let n = 0;
export const key = () => `eb:${(n += 1)}`;
export const run = (verb: string, input: Row = {}): Row => S.book.run(verb, input) as Row;
export const newBook = () => {
  S.book = itemBook();
  S.calls = [];
  S.between = null;
};
const transport: Transport = async (action, input) => {
  const first = S.between?.(action, input as Row);
  if (first !== undefined && !(first instanceof Promise)) return first;
  await first;
  const res = S.book.rest(action, input as Row) as unknown as RestResponse;
  S.calls.push({ action, input: input as Row, body: res.body as unknown as Row });
  return res;
};
export function open(path: string) {
  return render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={S.book.workspaceId}>
          <CapabilitiesProvider>
            <PrefsProvider>
              <MemoryRouter initialEntries={[path]}>
                <AgentProvider>
                  <main>
                    <Routes>
                      <Route path="/items/*" element={<ItemsSurface />} />
                    </Routes>
                  </main>
                  <AgentDock />
                </AgentProvider>
              </MemoryRouter>
            </PrefsProvider>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}
export const item = (name: string, more: Row = {}): string => run('create_item', { sku: `EB-${(n += 1)}`, name, defaultUnitPriceMinor: 150, defaultTaxCode: 'UST81', kind: 'product', unit: 'm', stockType: 'stocked', ...more }).item.id;
/** Order, receipt, posted. Answers the receipt's id. */
export function receive(itemId: string, qty: number, price: number, day: string, line: Row = {}): string {
  const po = run('po_upsert', { supplierContactId: S.book.suppliers[0], lines: [{ itemId, qty, unitPriceRappen: price, ...line }], idempotencyKey: key() });
  run('po_send', { poId: po.poId, idempotencyKey: key() });
  const g = run('goods_receipt_create', { poId: po.poId, receivedAt: day, idempotencyKey: key() });
  const id = g.goodsReceipt?.id ?? g.grId;
  const poLine = run('po_get', { poId: po.poId });
  if ((run('goods_receipt_get', { grId: id }).goodsReceipt.lines ?? []).length === 0) run('goods_receipt_upsert_lines', { grId: id, ops: [{ op: 'add', poLineId: (poLine.lines ?? poLine.po?.lines ?? poLine.purchaseOrder?.lines)[0].id, qty }], idempotencyKey: key() });
  run('goods_receipt_post', { grId: id, idempotencyKey: key() });
  return id;
}
export const table = async (name: string) => Array.from((await screen.findByRole('table', { name })).querySelectorAll('tr')).map((r) => Array.from(r.querySelectorAll('th,td')).map((c) => c.textContent ?? ''));
export const figures = async (group: string) => Array.from((await screen.findByRole('group', { name: group })).querySelectorAll('[data-figure]')).map((f) => f.textContent);
