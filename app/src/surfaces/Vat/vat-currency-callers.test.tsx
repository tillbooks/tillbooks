/**
 * A11-G2, the caller half: the three surfaces that mount the VAT controls hand them a real currency.
 *
 * `VatSummary` and `LineVatReadout` now take `currency` as a REQUIRED prop, which is the structural
 * half of the fix: the defect existed because `formatMoney(minor, currency = 'CHF')` has a default,
 * so a missing argument was a silently wrong label rather than an error. A required prop turns the
 * next call site that forgets into a compile failure. But a required prop can still be fed a
 * hardcoded 'CHF', so these tests hold each caller to the currency it genuinely has:
 *
 *   DocumentDetail (S3)  the issued document's own `currency`, off `get_document`
 *   DocumentEditor (S2)  the draft's currency, the one the picker set
 *   EntryDrawer   (S11)  the WORKSPACE base currency, off `get_company_profile`
 *
 * The drawer is the interesting one. It composes an entry with no currency of its own, so `postEntry`
 * resolves `baseCurrencyOf(ctx)`, and the figures it previews are base-currency figures. That is not
 * a synonym for CHF: a workspace's base currency is a setting, and the drawer had no way to know it,
 * so it now reads the same profile `DocumentEditor` already reads. The EUR-base test below fails
 * against any implementation that assumes francs.
 *
 * Every document body comes from `document-fx.fixture.json`, pinned to the live engine by
 * `test/sales/studio-fx-document-fixture.test.mjs`, and the VAT figures come from
 * `vat-currency-eur.fixture.json`, pinned by `test/vat/vat-currency-fixture.test.mjs`. Nothing here
 * types a response shape by hand: four Studio defects in this repo shipped from an assumed key.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { neverSettles, watchReads } from '../../test-transport';
import { recordedOk } from '../../lib/test-support';
import DocumentsSurface from '../Documents/index';
import Journal from '../Journal/index';
import getFixture from '../Documents/get-document.fixture.json';
import fx from '../Documents/document-fx.fixture.json';
import eur from './vat-currency-eur.fixture.json';

/**
 * The chart the drawer's per-line account picker is filled from is a RECORDING of the live
 * `list_accounts` answer (`test/accounts/capture-studio-list-accounts.mjs`), shared with Journal,
 * Items and Accounts and pinned by `test/studio/vat-callers-list-accounts-fixture.test.mjs`.
 *
 * It used to be two hand-typed rows, and BOTH names were wrong: `Kasse` for `Kassenbestand`,
 * `Büromaterial` for `Verwaltungs- und Bürokosten`. The drawer renders `{a.number} {a.name}` into
 * every option, so those names really did reach this suite's DOM. A fixture merely different from
 * the engine is the mechanism behind the defect family that shipped `1000 undefined` to a browser.
 */
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';
import { composeEngine } from '../../../test-support/composeEngine';

/** An account row from the recording, by its number. Throws rather than rendering `undefined`. */
function account(number: string) {
  const row = listAccountsFixture.accounts.find((a) => a.number === number);
  if (row === undefined) throw new Error(`the recorded chart has no account ${number}`);
  return row;
}

/** The expense account the drawer cases below tag with a tax code, picked by its number. */
const BUERO = account('6500');

// A draft opens in the page since D311; the draft half of this suite holds the classic editor, which stays a choice.
vi.mock('../Documents/editorLayout', async (load) => ({ ...(await load<typeof import('../Documents/editorLayout')>()), useEditorLayout: () => 'classic' }));

type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

/**
 * The MWST code is the shared Select since K-30 (a combobox trigger over a portaled listbox): open
 * it and click the option that carries the code.
 */
async function pickTaxCode(trigger: HTMLElement, code: string) {
  await userEvent.click(trigger);
  const options = await screen.findAllByRole('option');
  // The shared Select marks its options with `data-value`; the journal's typeable MWST picker
  // (TaxCodeCombobox) shows the code in its own chip. Either one carries the code.
  const option = options.find(
    (o) => o.getAttribute('data-value') === code || o.querySelector('.combobox__code')?.textContent === code,
  );
  if (option === undefined) throw new Error(`the tax code list offers no ${code}`);
  await userEvent.click(option);
}
const reject = (error: string, status = 422): RestResponse => ({ status, body: { ok: false, error } });

function fakeTransport(canned: Canned): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
}

/** `vat_preview` answering for the pinned EUR invoice's single line, in EUR because the line is. */
const VAT_PREVIEW = ok({
  ok: true,
  kind: 'output',
  netMinor: eur.netMinor,
  taxMinor: eur.transactionTaxMinor,
  grossMinor: eur.transactionTotalMinor,
  rateBp: 810,
  deductible: false,
  formLine: '303',
  trace: { taxCode: 'UST81', taxBaseMinor: eur.netMinor, taxAmountMinor: eur.transactionTaxMinor },
});

const TAX_CODES = [
  { code: 'UST81', kind: 'output', rateBp: 810, formLine: '303', label: 'Normalsatz 8.1%', active: true },
];

// --- S3, the issued document ----------------------------------------------------------------------

function renderDetail(canned: Canned, initial = '/documents/doc_fx_1') {
  return render(
    <TillClientProvider client={new TillClient(fakeTransport(canned))}>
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

const detailCanned = (document: Record<string, unknown>): Canned => ({
  get_document: ok({ document, lines: getFixture.lines, history: getFixture.history }),
  get_contact: ok({ contact: { id: 'ct_1', name: 'Muster AG' } }),
  vat_preview: VAT_PREVIEW,
  get_invoice_qr: reject('needs_qr_iban'),
});

/** The totals of the issued page (D311): the document's own stored figures, under a head and a total that name its currency. */
const issuedTotals = async () => {
  await waitFor(() => expect(document.querySelector('[data-slot="totals"]')).not.toBeNull());
  return document.querySelector('[data-slot="totals"]') as HTMLElement;
};

describe('DocumentDetail states the VAT in the document currency (A11-G2)', () => {
  it('shows the booked francs and the EUR tax on one screen, each labelled truthfully', async () => {
    renderDetail(detailCanned(fx.issuedForeign));
    const panel = await issuedTotals();

    // The bug in one screenshot: `Gebucht CHF 1'526.16` sat directly above `Total MWST CHF 121.50`,
    // and the second figure was the EUR tax. Both panels are on screen here, so a regression that
    // relabels one of them cannot hide behind the other.
    const fxPanel = screen.getByLabelText('Umrechnung der Buchung');
    expect(within(fxPanel).getByText("CHF 1'526.16")).toBeInTheDocument();
    expect(panel).toHaveTextContent('MWST121.50');
    expect(panel).toHaveTextContent("Total EUR1'621.50");
    expect(screen.getByText('Betrag EUR')).toBeInTheDocument();
    expect(panel.textContent).not.toMatch(/CHF/);

    // Read back off the pinned fixtures, so a stale literal cannot keep this green.
    expect(fx.issuedForeign.currency).toBe(eur.currency);
    expect(fx.issuedForeign.totalBaseMinor).toBe(eur.baseTotalMinor);
  });

  it('never prints the francs the ledger holds for the tax, because these totals are the document currency', async () => {
    renderDetail(detailCanned(fx.issuedForeign));
    const panel = await issuedTotals();
    // CHF 114.36 is real, it is what an MWST return needs, and it reaches the Studio as `baseTaxMinor`
    // on `get_document`. These totals are the invoice's own, so a franc figure HERE would be wrong.
    // S3 shows the real one in the M11 panel, and the assertion below is what keeps the two from
    // being confused for one another.
    expect(eur.baseTaxMinor).toBe(11436);
    expect(panel.textContent).not.toMatch(/114\.36/);
    // And the figure is genuinely on screen, one panel up, off the wire.
    expect(within(screen.getByLabelText('Umrechnung der Buchung')).getByText('CHF 114.36')).toBeInTheDocument();
    expect(fx.issuedForeign.baseTaxMinor).toBe(eur.baseTaxMinor);
  });

  it('still labels a franc document CHF, which is why the defect went unnoticed', async () => {
    renderDetail(detailCanned(fx.issuedBase), '/documents/doc_fx_2');
    const panel = await issuedTotals();
    expect(fx.issuedBase.currency).toBe('CHF');
    expect(panel).toHaveTextContent('MWST121.50');
    expect(panel).toHaveTextContent("Total CHF1'621.50");
  });

  it('LOADING: no VAT figure is on screen until the document read has really gone in flight', async () => {
    const transport = watchReads(neverSettles);
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter initialEntries={['/documents/doc_fx_1']}>
              <Routes>
                <Route path="/documents/*" element={<DocumentsSurface />} />
              </Routes>
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    // The surface initialises `loading` to true, so the skeleton predates every effect. Waiting for
    // the read is what makes the absence below a statement about the load rather than the default.
    await transport.started('get_document');
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
    // The currency is unknown until the document arrives, so no money may appear under any label.
    expect(screen.queryByText(/CHF|EUR/)).not.toBeInTheDocument();
  });
});

// --- S2, the draft --------------------------------------------------------------------------------

function renderEditor(canned: Canned) {
  return render(
    <TillClientProvider client={new TillClient(fakeTransport(canned))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter initialEntries={['/documents/new']}>
            <Routes>
              <Route path="/documents/*" element={<DocumentsSurface />} />
            </Routes>
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('DocumentEditor hands the VAT controls the draft currency (A11-G2)', () => {
  it('labels the line readout and the summary in the currency the picker chose', async () => {
    renderEditor({
      list_contacts: ok({ contacts: [{ id: 'ct_1', name: 'Muster AG' }] }),
      vat_codes: ok({ taxCodes: TAX_CODES }),
      get_company_profile: ok({ profile: { creditorIban: null, baseCurrency: 'CHF' } }),
      resolve_exchange_rate: ok({ rate: eur.fxRate, asOf: '2026-07-15' }),
      vat_preview: VAT_PREVIEW,
    });

    // Kunde, MWST and Währung are all the shared <Select> (a combobox; MWST since K-30, Währung since
    // K-15): open it and click the option. The currency option is picked by its value, as
    // CurrencyPicker.test.tsx does.
    await userEvent.click(await screen.findByRole('combobox', { name: 'Kunde' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Muster AG' }));
    await userEvent.click(screen.getByRole('combobox', { name: 'Währung' }));
    const currency = screen.getAllByRole('option').find((o) => o.getAttribute('data-value') === eur.currency);
    if (currency === undefined) throw new Error(`the currency list offers no ${eur.currency}`);
    await userEvent.click(currency);
    await userEvent.type(screen.getByLabelText('Bezeichnung 1'), 'Beratung');
    await userEvent.type(screen.getByLabelText('Einzelpreis 1'), '1500');
    await pickTaxCode(screen.getByLabelText('MWST 1'), 'UST81');

    // A draft has posted nothing, so there is no rate and no franc figure to show even in principle.
    // The transaction currency is the only truth on this screen, and the labels say so.
    expect(await screen.findByText(/MWST EUR 121\.50/)).toBeInTheDocument();
    const panel = screen.getByLabelText('MWST-Übersicht');
    expect(within(panel).getAllByText('EUR 121.50')).toHaveLength(2);
    expect(panel.textContent).not.toMatch(/CHF/);
  });
});

// --- S11, the journal entry drawer ----------------------------------------------------------------

function renderJournal(canned: Canned) {
  const transport = watchReads(fakeTransport(canned));
  const utils = render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider initialLocale="en">
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter>
            <Journal />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { ...utils, transport };
}

const drawerCanned = (baseCurrency: string): Canned => ({
  list_journal: ok({ entries: [] }),
  list_accounts: { status: 200, body: recordedOk(listAccountsFixture) },
  vat_codes: ok({ taxCodes: TAX_CODES }),
  list_cost_centers: ok({ costCenters: [] }),
  get_company_profile: ok({ profile: { creditorIban: null, baseCurrency } }),
  // The composer asks the REAL engine (D152 amendment); its caption is denominated in the base currency.
  compose_entry: composeEngine(),
});

describe('EntryDrawer hands the VAT controls the WORKSPACE base currency (A11-G2)', () => {
  /**
   * The A1 composer's manual path (a line on 2200 turns the derivation off), where the tagged revenue
   * line is its net base and the shared `LineVatReadout` reads that net's tax and gross. The pinned
   * preview is the net 1'500.00 line, so the readout carries the fixture's figures verbatim.
   */
  async function openDrawerWithATaxedLine(baseCurrency: string) {
    const rendered = renderJournal(drawerCanned(baseCurrency));
    await userEvent.click(await screen.findByRole('button', { name: 'New entry' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Split' }));
    // F-03 (J3.7): the account field is a typeable combobox; pick by typing the number, then Enter.
    const pick = async (label: string, number: string) => {
      const field = await within(dialog).findByLabelText(label);
      await userEvent.clear(field);
      await userEvent.type(field, number);
      await userEvent.keyboard('{Enter}');
    };
    await pick('Account 1', BUERO.number);
    await userEvent.type(within(dialog).getByLabelText('Credit 1'), '1500.00');
    await pick('Account 2', account('2200').number);
    await pickTaxCode(within(dialog).getByRole('button', { name: /^VAT 1(,|$)/ }), 'UST81');
    return { ...rendered, dialog };
  }

  it('labels the drawer VAT in CHF when the books are kept in francs', async () => {
    const { dialog } = await openDrawerWithATaxedLine('CHF');
    expect(await within(dialog).findByText(/VAT CHF 121\.50/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Gross CHF 1'621\.50/)).toBeInTheDocument();
  });

  it('labels it EUR when the books are kept in EUR, which no hardcoded CHF can satisfy', async () => {
    // The drawer sends `post_entry` with no currency, so the engine books in `baseCurrencyOf(ctx)`.
    // That is a workspace SETTING. This is the assertion that a `currency="CHF"` at the call site
    // (a required prop fed a constant) cannot pass, which is the point of asserting it at all.
    const { dialog } = await openDrawerWithATaxedLine('EUR');
    expect(await within(dialog).findByText(/VAT EUR 121\.50/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Gross EUR 1'621\.50/)).toBeInTheDocument();
    expect(within(dialog).queryByText(/CHF 121\.50/)).not.toBeInTheDocument();
  });

  it('reads the base currency in flight rather than assuming one, before any figure appears', async () => {
    const { transport } = renderJournal(drawerCanned('EUR'));
    await userEvent.click(await screen.findByRole('button', { name: 'New entry' }));
    // The drawer must ASK. Without this the EUR test above would still pass over an implementation
    // that happened to default correctly for one fixture, and the currency would be a coincidence.
    await transport.started('get_company_profile');
    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
  });
});
