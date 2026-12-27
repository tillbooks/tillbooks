import { describe, it, expect, vi } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import DocumentsSurface from './index';
import getFixture from './get-document.fixture.json';

// A draft opens in the page since D311; this suite holds the classic editor, which stays a choice (`documents.editor_layout`).
vi.mock('./editorLayout', async (load) => ({ ...(await load<typeof import('./editorLayout')>()), useEditorLayout: () => 'classic' }));

/**
 * A canned handler exactly as the transport calls it: the request input in, a RestResponse out.
 *
 * Spies are declared `vi.fn<CannedHandler>(...)` rather than bare `vi.fn(...)`, so that
 * `spy.mock.calls[0][0]` is the request the surface actually sent. Inferred from a zero-argument
 * implementation the calls tuple is empty, and every assertion about what the surface asked for is
 * a compile error the moment anyone type-checks this file.
 */
type CannedHandler = (input: Record<string, unknown>) => RestResponse;

type Canned = Record<string, RestResponse | CannedHandler>;

function fakeTransport(canned: Canned): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
}

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (error: string, status = 422): RestResponse => ({ status, body: { ok: false, error } });

const VAT_PREVIEW = ok({ ok: true, kind: 'output', netMinor: 150000, taxMinor: 12150, grossMinor: 162150, rateBp: 810, deductible: false, formLine: '303', trace: { taxCode: 'UST81', taxBaseMinor: 150000, taxAmountMinor: 12150 } });

function renderDetail(canned: Canned, initial = '/documents/doc_1') {
  const client = new TillClient(fakeTransport(canned));
  return render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter initialEntries={[initial]}>
            <Routes>
              <Route path="/documents/*" element={<DocumentsSurface />} />
            </Routes>
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const contact = ok({ contact: { id: 'ct_1', name: 'Muster AG' } });

/** A get_document response for a given document body (issued quote from the fixture by default). */
function doc(overrides: Record<string, unknown> = {}, more: Record<string, unknown> = {}) {
  return ok({ document: { ...getFixture.document, ...overrides }, lines: getFixture.lines, history: getFixture.history, ...more });
}

describe('DocumentDetail, success render', () => {
  it('shows the header, the status timeline, and the read-only positions', async () => {
    renderDetail({ get_document: doc(), get_contact: contact, vat_preview: VAT_PREVIEW });
    expect(await screen.findByRole('heading', { name: /O-2026-0001/ })).toBeInTheDocument();
    expect(screen.getByText('Muster AG')).toBeInTheDocument();
    // The timeline carries the status words (draft -> issued), never colour alone.
    const timeline = screen.getByLabelText('Statusverlauf');
    expect(within(timeline).getByText('Entwurf')).toBeInTheDocument();
    expect(within(timeline).getByText('Ausgestellt')).toBeInTheDocument();
    // Read-only positions.
    expect(screen.getByText('Beratung')).toBeInTheDocument();
  });

  it('renders a not-found state for an unknown id', async () => {
    renderDetail({ get_document: reject('not_found'), get_contact: contact });
    expect(await screen.findByText('Beleg nicht gefunden')).toBeInTheDocument();
  });
});

describe('DocumentDetail, C3 provenance', () => {
  it('names the actor that created the document, verbatim from the creation history row', async () => {
    // The fixture creation row (`null -> draft`) carries `actor: 'user_1'`.
    renderDetail({ get_document: doc(), get_contact: contact, vat_preview: VAT_PREVIEW });
    await screen.findByRole('heading', { name: /O-2026-0001/ });
    expect(screen.getByText(/Erfasst durch Person 1/)).toBeInTheDocument();
  });

  it('names the agent in words when the creating actor is the agent', async () => {
    const agentHistory = [
      { fromStatus: null, toStatus: 'draft', actor: 'agent', at: '2026-07-16T00:00:00.000Z' },
      ...getFixture.history.slice(1),
    ];
    renderDetail({
      get_document: ok({ document: getFixture.document, lines: getFixture.lines, history: agentHistory }),
      get_contact: contact,
      vat_preview: VAT_PREVIEW,
    });
    await screen.findByRole('heading', { name: /O-2026-0001/ });
    expect(screen.getByText(/Erfasst durch den Agenten/)).toBeInTheDocument();
  });

  it('shows the neutral form and no fabricated name when the creating actor is null', async () => {
    const nullActorHistory = [
      { fromStatus: null, toStatus: 'draft', actor: null, at: '2026-07-16T00:00:00.000Z' },
      ...getFixture.history.slice(1),
    ];
    renderDetail({
      get_document: ok({ document: getFixture.document, lines: getFixture.lines, history: nullActorHistory }),
      get_contact: contact,
      vat_preview: VAT_PREVIEW,
    });
    await screen.findByRole('heading', { name: /O-2026-0001/ });
    // The C3 line is the "Erfasst, <date>" one below the header; no "durch <name>" is invented.
    expect(screen.getByText(/^Erfasst,/)).toBeInTheDocument();
    expect(screen.queryByText(/Erfasst durch/)).not.toBeInTheDocument();
  });
});

describe('DocumentDetail, legal actions only (D19/M23)', () => {
  it('offers Senden as the primary on an issued document and calls transition_document', async () => {
    const transitionSpy = vi.fn<CannedHandler>(() => doc({ status: 'sent' }));
    renderDetail({ get_document: doc(), get_contact: contact, vat_preview: VAT_PREVIEW, transition_document: transitionSpy });
    const send = await screen.findByRole('button', { name: 'Senden' });
    // Sending books nothing: the view's one primary, never the money accent (K-08, C2 F2).
    expect(send).toHaveClass('btn--primary');
    expect(send).not.toHaveClass('btn--accent');
    await userEvent.click(send);
    await waitFor(() => expect(transitionSpy).toHaveBeenCalledOnce());
    expect(transitionSpy.mock.calls[0][0]).toMatchObject({ documentId: 'doc_1', to: 'sent' });
  });

  it('converts an accepted quote to an invoice and opens the target', async () => {
    const convertSpy = vi.fn<CannedHandler>(() => ok({ document: { ...getFixture.document, id: 'doc_target', type: 'invoice', status: 'draft', number: null } }));
    renderDetail({
      get_document: (input) =>
        (input.documentId as string) === 'doc_target'
          ? doc({ id: 'doc_target', type: 'invoice', status: 'draft', number: null })
          : doc({ status: 'accepted' }),
      get_contact: contact,
      vat_preview: VAT_PREVIEW,
      convert_document: convertSpy,
    });
    const convert = await screen.findByRole('button', { name: 'In Rechnung umwandeln' });
    await userEvent.click(convert);
    await waitFor(() => expect(convertSpy).toHaveBeenCalledOnce());
    expect(convertSpy.mock.calls[0][0]).toMatchObject({ documentId: 'doc_1', toType: 'invoice' });
  });

  // A10-G5: the waiting-for-payment line used to render for EVERY action-less state, so a converted
  // quote and a cancelled document both claimed to await money. Only a sent invoice does.
  it('claims to wait for payment only on a sent invoice (A10-G5)', async () => {
    renderDetail({
      get_document: doc({ type: 'invoice', status: 'sent', number: 'R-2026-0001', postedEntryId: 'entry_1' }),
      get_contact: contact,
      vat_preview: VAT_PREVIEW,
    });
    expect(await screen.findByText('wartet auf Zahlung')).toBeInTheDocument();
  });

  it('does NOT claim to wait for payment on a converted quote or a cancelled document (A10-G5)', async () => {
    const { unmount } = renderDetail({
      get_document: doc({ status: 'converted' }),
      get_contact: contact,
      vat_preview: VAT_PREVIEW,
      list_documents: ok({ documents: [], truncated: false, total: 0, ceiling: 1000 }),
    });
    await screen.findByRole('heading', { name: /O-2026-0001/ });
    expect(screen.queryByText('wartet auf Zahlung')).not.toBeInTheDocument();
    unmount();

    renderDetail({
      get_document: doc({ type: 'invoice', status: 'cancelled', number: 'R-2026-0001' }),
      get_contact: contact,
      vat_preview: VAT_PREVIEW,
    });
    await screen.findByRole('heading', { name: /R-2026-0001/ });
    expect(screen.queryByText('wartet auf Zahlung')).not.toBeInTheDocument();
  });

  // A10-G6: a converted document was a dead end, with zero links to what it became.
  it('links a converted document forward using the read model, with no list_documents scan', async () => {
    // No `list_documents` handler is canned on purpose: the forward link now rides
    // `targetDocumentId` on the document itself. If the surface ever went back to scanning, the
    // fake transport would answer 404/unknown_action and the link would not render at all.
    renderDetail({
      get_document: doc({ status: 'converted', targetDocumentId: 'doc_target' }),
      get_contact: contact,
      vat_preview: VAT_PREVIEW,
    });
    const link = await screen.findByRole('link', { name: 'Zielbeleg öffnen' });
    expect(link).toHaveAttribute('href', '/documents/doc_target');
  });

  // The scan it replaced read one page of `list_documents`, so past D34's 1000-row ceiling the
  // target fell off the page and the link silently disappeared. A truncated list must not matter
  // any more, and a document that really has no target must still show nothing.
  it('links forward even when list_documents would be truncated past the D34 ceiling', async () => {
    const listSpy = vi.fn<CannedHandler>(() => ok({ documents: [], truncated: true, total: 4000, ceiling: 1000 }));
    renderDetail({
      get_document: doc({ status: 'converted', targetDocumentId: 'doc_target' }),
      get_contact: contact,
      vat_preview: VAT_PREVIEW,
      list_documents: listSpy,
    });
    const link = await screen.findByRole('link', { name: 'Zielbeleg öffnen' });
    expect(link).toHaveAttribute('href', '/documents/doc_target');
    expect(listSpy).not.toHaveBeenCalled();
  });

  it('shows no target link when the read model reports no conversion target (A10-G6)', async () => {
    renderDetail({
      get_document: doc({ status: 'converted', targetDocumentId: null }),
      get_contact: contact,
      vat_preview: VAT_PREVIEW,
    });
    await screen.findByRole('heading', { name: /O-2026-0001/ });
    expect(screen.queryByRole('link', { name: 'Zielbeleg öffnen' })).not.toBeInTheDocument();
  });

  // M16/GAP A: the recipient is durable evidence, so a plain reload (no send in this session, no
  // dialog opened) still names it. This is the state that used to be unreachable.
  it('names the recipient on a reload, read off sentToEmail and never from local state', async () => {
    renderDetail({
      get_document: doc({
        type: 'invoice',
        status: 'sent',
        number: 'R-2026-0001',
        postedEntryId: 'entry_1',
        sentToEmail: 'kunde@example.ch',
      }),
      get_contact: contact,
      vat_preview: VAT_PREVIEW,
    });
    expect(await screen.findByText('Versendet an kunde@example.ch')).toBeInTheDocument();
  });

  it('claims no recipient for a document that was never transmitted', async () => {
    renderDetail({
      get_document: doc({ type: 'invoice', status: 'issued', number: 'R-2026-0001', sentToEmail: null }),
      get_contact: contact,
      vat_preview: VAT_PREVIEW,
    });
    await screen.findByRole('heading', { name: /R-2026-0001/ });
    expect(screen.queryByText(/Versendet an/)).not.toBeInTheDocument();
  });

  it('cancels a posted document via the overflow behind a confirm dialog', async () => {
    const transitionSpy = vi.fn<CannedHandler>(() => doc({ status: 'cancelled' }));
    renderDetail({
      get_document: doc({ type: 'invoice', status: 'issued', number: 'R-2026-0001', postedEntryId: 'entry_1' }),
      get_contact: contact,
      vat_preview: VAT_PREVIEW,
      transition_document: transitionSpy,
    });
    await screen.findByRole('heading', { name: /R-2026-0001/ });
    await userEvent.click(screen.getByRole('button', { name: 'Aktionen für R-2026-0001' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Stornieren' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(transitionSpy).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Stornieren' }));
    await waitFor(() => expect(transitionSpy).toHaveBeenCalledOnce());
    expect(transitionSpy.mock.calls[0][0]).toMatchObject({ documentId: 'doc_1', to: 'cancelled' });
  });
});

describe('DocumentDetail, an issued line is priced at its OWN supply date (critic R2-1)', () => {
  /** An issued Gutschrift of a 2023 invoice, as get_document sends it: the line keeps the pinned date. */
  const issuedCreditNote = (taxMinor = 7700) =>
    ok({
      document: {
        ...getFixture.document,
        id: 'doc_cn',
        type: 'credit_note',
        status: 'issued',
        number: 'G-2026-0001',
        issueDate: '2026-10-03',
        postedEntryId: 'entry_cn',
        creditedDocumentId: 'doc_inv',
        subtotalMinor: 100000,
        taxMinor,
        totalMinor: 100000 + taxMinor,
      },
      lines: [{ id: 'l1', position: 1, description: 'Beratung 2023', quantityMilli: 1000, unitPriceMinor: 100000, lineTotalMinor: 100000, taxCode: 'UST81', supplyDate: '2023-06-01', creditedLinePosition: 1 }],
      history: getFixture.history,
    });

  // D311: the page asks no `vat_preview` any more. The rate comes from the paper the engine drew, and what was
  // posted is shown from the document's own stored figures wherever the two do not agree.
  const paper = (rate: string, tax: string, total: string) => {
    const at = { op: 'text', x: 0, y: 0, size: 9, bold: false, gray: 0, width: 10 };
    const row = (field: string, label: string, value: string) => [label, value].map((text) => ({ ...at, text, ref: { kind: 'totals', field } }));
    return ok({ source: 'issued', warnings: [], pages: [{ number: 1, width: 595, height: 842, ops: [...row('net', 'Netto', "1'000.00"), ...row('vat:a', `MWST ${rate} auf 1'000.00`, tax), ...row('total', 'Total CHF', total)] }] });
  };
  const totals = () => document.querySelector('[data-slot="totals"]');

  it('an issued 2023 credit note shows the 7.7% the ledger holds, and asks no preview of its own', async () => {
    const preview = vi.fn(() => ok({}));
    renderDetail({ get_document: issuedCreditNote(), get_contact: contact, vat_preview: preview, document_sheet: paper('7.7 %', '77.00', "1'077.00"), list_documents: ok({ documents: [] }) }, '/documents/doc_cn');
    await waitFor(() => expect(totals()).toHaveTextContent('MWST 7.7 %'));
    expect(totals()).toHaveTextContent('77.00');
    expect(totals()).toHaveTextContent("1'077.00");
    expect(preview).not.toHaveBeenCalled();
  });

  it('a posted document whose paper does not add up to its stored tax states the stored figure instead', async () => {
    renderDetail({ get_document: issuedCreditNote(), get_contact: contact, document_sheet: paper('8.1 %', '81.00', "1'081.00"), list_documents: ok({ documents: [] }) }, '/documents/doc_cn');
    // The paper has arrived (its page is drawn beside the table) and its figures still do not replace the posted ones.
    await screen.findByRole('complementary', { name: 'Blatt' });
    expect(totals()).toHaveTextContent('77.00');
    expect(totals()).toHaveTextContent("1'077.00");
    expect(totals()).not.toHaveTextContent('81.00');
    expect(totals()).not.toHaveTextContent('8.1');
  });

  it('a posted document states its stored tax at once, never a gap while the paper loads', async () => {
    let release: (() => void) | null = null;
    const transport: Transport = async (action, input) => {
      if (action === 'document_sheet') {
        await new Promise<void>((r) => (release = r));
        return paper('7.7 %', '77.00', "1'077.00");
      }
      const canned: Canned = { get_document: issuedCreditNote(), get_contact: contact, list_documents: ok({ documents: [] }) };
      const entry = canned[action];
      if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
      return typeof entry === 'function' ? entry(input) : entry;
    };
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter initialEntries={['/documents/doc_cn']}>
              <Routes>
                <Route path="/documents/*" element={<DocumentsSurface />} />
              </Routes>
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await waitFor(() => expect(totals()).toHaveTextContent("1'077.00"));
    expect(totals()).toHaveTextContent('77.00');
    expect(totals()).not.toHaveTextContent('7.7 %');
    await waitFor(() => expect(release).not.toBeNull());
    (release as unknown as () => void)();
    await waitFor(() => expect(totals()).toHaveTextContent('7.7 %'));
    expect(totals()).toHaveTextContent("1'077.00");
  });
});

describe('DocumentDetail, D270: the uncoded-line warning is bound to its invoice', () => {
  function renderWithState(state: Record<string, unknown>, more: Record<string, unknown> = {}) {
    const client = new TillClient(
      fakeTransport({
        get_document: doc({ id: 'doc_1', type: 'invoice', status: 'issued', number: 'R-2027-0001', postedEntryId: 'entry_1' }, more),
        get_contact: contact,
        vat_preview: VAT_PREVIEW,
        list_documents: ok({ documents: [], truncated: false, total: 0, ceiling: 1000 }),
      }),
    );
    return render(
      <TillClientProvider client={client}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter initialEntries={[{ pathname: '/documents/doc_1', state }]}>
              <Routes>
                <Route path="/documents/*" element={<DocumentsSurface />} />
              </Routes>
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
  }

  it('shows the notice for its own invoice, naming the positions', async () => {
    renderWithState({ justIssued: true, uncodedLines: { invoiceId: 'doc_1', positions: [2, 4], issueDay: '2027-01-05' } });
    expect(await screen.findByText(/Position 2, 4 ohne MWST-Code/)).toBeInTheDocument();
  });

  it('another price than the quote stands on the invoice for good, whoever issued it; a price rounded into its unit is said once', async () => {
    const differs = { agreedPriceDiffers: [{ position: 1, agreedOn: 'quote', field: 'unitPriceMinor', order: 78400, invoice: 74900 }] };
    const warnings = [
      { code: 'agreed_price_differs', lines: differs.agreedPriceDiffers },
      { code: 'price_rounded', lines: [{ position: 2, beforeMinor: 1440, fromUnit: 'day', afterMinor: 180, toUnit: 'hour' }] },
    ];
    const first = renderWithState({ justIssued: true, warnings }, differs);
    const said = await screen.findByText(/Position 1: Preis 749.00 statt 784.00/);
    expect(said).toHaveTextContent('Position 2: Preis gerundet, 14.40 / Tag → 1.80 / Std');
    expect(said.textContent?.match(/statt 784.00/g)).toHaveLength(1);
    first.unmount();
    renderWithState({}, differs);
    expect(await screen.findByText(/Position 1: Preis 749.00 statt 784.00/)).not.toHaveTextContent('Preis gerundet');
  });

  it('never shows a notice raised for another invoice', async () => {
    renderWithState({ justIssued: true, uncodedLines: { invoiceId: 'doc_9', positions: [2], issueDay: '2027-01-05' } });
    expect(await screen.findByRole('heading', { name: /R-2027-0001/ })).toBeInTheDocument();
    expect(screen.queryByText(/ohne MWST-Code: Der Umsatz fehlt/)).not.toBeInTheDocument();
  });
});
