/**
 * C02 S5a (critic, 23.11.2026): an optional quote position counts in no VAT figure on the document
 * detail, the same rule as the engine's total (S5.4). The detail asks `vat_preview` for the required
 * lines only. Fixtures are synthetic.
 */
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import DocumentsSurface from './index';
import getFixture from './get-document.fixture.json';

type Handler = (input: Record<string, unknown>) => RestResponse;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function transport(canned: Record<string, RestResponse | Handler>): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

function preview(input: Record<string, unknown>): RestResponse {
  const net = Number(input.amountMinor);
  const tax = Math.round((net * 810) / 10000);
  return ok({ kind: 'output', netMinor: net, taxMinor: tax, grossMinor: net + tax, rateBp: 810, deductible: false, formLine: '303', trace: { taxCode: 'UST81', taxBaseMinor: net, taxAmountMinor: tax } });
}

describe('DocumentDetail, an optional quote position', () => {
  it('is left out of the VAT summary', async () => {
    const asked: number[] = [];
    render(
      <TillClientProvider
        client={
          new TillClient(
            transport({
              get_document: ok({
                document: { ...getFixture.document, id: 'doc_q', type: 'quote', status: 'sent', subtotalMinor: 100000, totalMinor: 100000 },
                lines: [
                  { id: 'l1', position: 1, description: 'Konzept', quantityMilli: 1000, unitPriceMinor: 100000, lineTotalMinor: 100000, taxCode: 'UST81', optional: false },
                  { id: 'l2', position: 2, description: 'Option: Wartung', quantityMilli: 1000, unitPriceMinor: 30000, lineTotalMinor: 30000, taxCode: 'UST81', optional: true },
                ],
                history: getFixture.history,
              }),
              get_contact: ok({ contact: { id: 'ct_1', name: 'Atelier Feldmann GmbH' } }),
              list_documents: ok({ documents: [] }),
              vat_preview: (input) => {
                asked.push(Number(input.amountMinor));
                return preview(input);
              },
            }),
          )
        }
      >
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter initialEntries={['/documents/doc_q']}>
              <Routes>
                <Route path="/documents/*" element={<DocumentsSurface />} />
              </Routes>
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await screen.findByLabelText('MWST-Übersicht');
    expect(asked).toEqual([100000]);
  });
});
