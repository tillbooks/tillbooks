/**
 * C02 S5a (critic, 23.11.2026): an optional quote position counts in no VAT figure on the document
 * detail, the same rule as the engine's total (S5.4). Since D311 the page reads the figures from the paper
 * the engine drew instead of asking `vat_preview` per line. Fixtures are synthetic.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import DocumentsSurface from './index';
import getFixture from './get-document.fixture.json';

// A draft opens in the page since D311; this suite holds the classic editor, which stays a choice (`documents.editor_layout`).
vi.mock('./editorLayout', async (load) => ({ ...(await load<typeof import('./editorLayout')>()), useEditorLayout: () => 'classic' }));

type Handler = (input: Record<string, unknown>) => RestResponse;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function transport(canned: Record<string, RestResponse | Handler>): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

describe('DocumentDetail, an optional quote position', () => {
  it('is marked, stands in its own sum, and is in no VAT figure', async () => {
    const at = { op: 'text', x: 0, y: 0, size: 9, bold: false, gray: 0, width: 10 };
    const row = (field: string, label: string, value: string) => [label, value].map((text) => ({ ...at, text, ref: { kind: 'totals', field } }));
    const previewed = vi.fn(() => ok({}));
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
              vat_preview: previewed,
              // The figures as the engine draws them: the option is in no net and no VAT, it has its own sum.
              document_sheet: ok({ source: 'issued', warnings: [], pages: [{ number: 1, width: 595, height: 842, ops: [...row('net', 'Netto', "1'000.00"), ...row('vat:a', "MWST 8.1 % auf 1'000.00", '81.00'), ...row('total', 'Total CHF', "1'081.00"), ...row('options', 'Optionen', '300.00')] }] }),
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
    await waitFor(() => expect(document.querySelector('[data-slot="totals"]')).toHaveTextContent('81.00'));
    const totals = document.querySelector('[data-slot="totals"]');
    expect(totals).toHaveTextContent("1'081.00");
    expect(totals).toHaveTextContent('300.00');
    expect(screen.getAllByText('Option')).toHaveLength(1);
    expect(previewed).not.toHaveBeenCalled();
  });
});
