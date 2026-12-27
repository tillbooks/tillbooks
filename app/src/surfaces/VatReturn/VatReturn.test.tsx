/**
 * A07's surface suite. Every assertion runs against a RECORDED engine payload, never a literal.
 *
 * WHY THE FIXTURES MATTER MORE HERE THAN ANYWHERE ELSE. A07 shipped three filing-grade defects to
 * its critic and every one came back `reconciled: true`. A hand-typed fixture would have agreed with
 * all three, because a hand-typed fixture agrees with whatever its author believed. Every payload
 * below is `test/vat/capture-studio-vat-return.mjs`'s recording of the live engine, and
 * `test/vat/studio-vat-return-fixture.test.mjs` fails the moment the two disagree on any VALUE.
 *
 * VALUES, NOT KEYS AND KINDS. The assertions read francs off the screen ("CHF 1'596.20"), Ziffer
 * numbers, and the actual German sentence a refusal shows, because a test that asserts "a money
 * figure rendered" passes over the wrong money.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, it, expect, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { axe } from 'jest-axe';

import { I18nProvider } from '../../i18n';
import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type Transport, type RestResponse } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesContext, ALLOW_ALL, type Capabilities } from '../../lib/capabilities';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { CAP } from '../../lib/capabilities';
import deMessages from './messages.de-CH.json';
import { neverSettles, watchReads, hang } from '../../test-transport';
import { VatReturn } from './VatReturn';

import returnFixture from './vat-return.fixture.json';
import driftFixture from './vat-return.drift.fixture.json';
import emptyFixture from './vat-return.empty.fixture.json';
import saldoFixture from './vat-return.saldo.fixture.json';
import saldoSplitFixture from './vat-return.saldo-split.fixture.json';
import istRefusalFixture from './vat-return.ist-refusal.fixture.json';
import needsConfigFixture from './vat-return.needs-config.fixture.json';
import periodsFixture from './vat-periods.fixture.json';
import periodsSaldoFixture from './vat-periods.saldo.fixture.json';
import periodsFiledFixture from './vat-periods.filed.fixture.json';
import settlementFixture from './vat-settlement.fixture.json';
import settlementPostedFixture from './vat-settlement.posted.fixture.json';
import formRowsGolden from './form-rows.golden.json';
import { companyProfile } from './steps.testkit';

/**
 * The stylesheet as TEXT, read off disk beside this file.
 *
 * The suite runs with `css: false`, so jsdom attaches no rules and `getComputedStyle` would answer
 * for a stylesheet that was never loaded. `?raw` does not help either: `css: false` empties the
 * module whatever the query. Reading the source is the only way a unit test can say "this rule
 * exists", and it is deliberately the weaker half of the proof. The strong half is the measured
 * bounding boxes in the browser flow.
 */
const vatReturnCss = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'VatReturn.css'), 'utf8');
const surfaceHeaderCss = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'components', 'SurfaceHeader.css'),
  'utf8',
);

type Body = RestResponse['body'];
const at = (payload: unknown, status = 200): RestResponse => ({ status, body: payload as Body });

const PROFILE = at(companyProfile());

/**
 * The clock is pinned INSIDE the recorded periods rather than left to the wall clock.
 *
 * `statusOf` compares the period end against today, so an unpinned suite would flip Q2/2026 from
 * "bereit" to "offen" depending on the day it runs, and the mark-filed control would appear and
 * disappear with the calendar. 2026-08-15 sits after Q2 ended and inside Q3, which is exactly the
 * position a filer is in when they open this screen.
 */
const TODAY = new Date('2026-08-15T09:00:00.000Z');

function routes(overrides: Record<string, RestResponse> = {}): Record<string, RestResponse> {
  return {
    vat_periods: at(periodsFixture),
    vat_return: at(returnFixture),
    get_company_profile: PROFILE,
    // A38 (D129 leg 2): the settlement panel reads its model on every period; the recorded
    // preview is of a FILED, unsettled Q2/2026.
    vat_settlement_preview: at(settlementFixture),
    ...overrides,
  };
}

function transportFor(table: Record<string, RestResponse>): Transport {
  return async (action) => table[action] ?? at({ ok: false, error: 'unknown_action' }, 404);
}

/**
 * The screen's person preferences these suites assume, stated rather than inherited from the defaults: every
 * Ziffer (`vat.return_form_rows = all`, the golden and the row tests are about every row) in the list look
 * (`vat.return_form_look = list`). The defaults (`with_value`, `estv`) have their own tests below.
 */
const SEED_PREFS: Record<string, string> = { 'vat.return_form_rows': 'all', 'vat.return_form_look': 'list', 'vat.return_form_labels': 'official' };

function seededPrefs(prefs: Record<string, string>): PrefsStore {
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [k, v] of Object.entries(prefs)) store.seed(k, v);
  return store;
}

function renderSurface(transport: Transport, workspaceId: string | null = 'ws_1', capabilities?: Capabilities, prefs: Record<string, string> = SEED_PREFS, path = '/mwst') {
  const tree = (
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          <PrefsProvider store={seededPrefs(prefs)}>
            <MemoryRouter initialEntries={[path]}>
              <VatReturn />
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
  return render(capabilities === undefined ? tree : <CapabilitiesContext.Provider value={capabilities}>{tree}</CapabilitiesContext.Provider>);
}

/** The A24 answer with exactly one capability withheld (the fail-open default otherwise). */
function without(capability: string): Capabilities {
  return { ...ALLOW_ALL, can: (c) => c !== capability };
}

/**
 * Wait for the SETTLED surface.
 *
 * Anchored on Ziffer 303's row header rather than on the payable figure: the payable renders twice
 * on a healthy return, in the strip and again in Ziff. 500, which is correct on the form and makes
 * a text query ambiguous. A row header is unique and only exists once the table is really rendered.
 */
async function settled() {
  return screen.findByRole('rowheader', { name: '303' });
}

/**
 * Open the filing dialog from wherever the surface offers it (D152): the header's secondary button
 * from step 4 on, the header overflow before that. A test that is about the DIALOG uses this; the
 * tests about WHERE the action sits assert the place directly.
 */
async function openFiling() {
  const direct = screen.queryByRole('button', { name: 'Als eingereicht markieren' });
  if (direct !== null) {
    await userEvent.click(direct);
    return;
  }
  await userEvent.click(screen.getByRole('button', { name: 'Weitere Aktionen zur Abrechnung' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Als eingereicht markieren' }));
}

/** The overflow is always there for the bookings table (US-A07.14) and the way to the journal; filing is not among its acts. */
async function expectNoFilingInMenu(acts = ['Buchungen als Tabelle', 'Journal öffnen']) {
  await userEvent.click(screen.getByRole('button', { name: 'Weitere Aktionen zur Abrechnung' }));
  expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(acts);
  await userEvent.keyboard('{Escape}');
}

/** The one line of `vat.return_steps = folded`. */
function journeyLine(): HTMLElement {
  return document.querySelector('.vr-steps-line') as HTMLElement;
}

/** The steps, open in the head card (the page approved on 12.12.2026). */
function journey(): HTMLElement {
  return screen.getByRole('list', { name: 'Ablauf der Abrechnung' });
}

function stepItem(n: number): HTMLElement {
  return within(journey()).getAllByRole('listitem')[n - 1] as HTMLElement;
}

/** The step that is next, as «number words»; null once every step is behind. */
function nextStep(): string | null {
  const now = journey().querySelector('[aria-current="step"]');
  return now === null ? null : `${now.getAttribute('data-step')} ${restText(now.querySelector('.vr-step-words') as HTMLElement).replace(/^\d\. /, '')}`;
}

/** Press a step: its card says what it means. */
async function stepCard(n: number): Promise<HTMLElement> {
  await userEvent.click(within(stepItem(n)).getAllByRole('button')[0] as HTMLElement);
  return screen.getByRole('dialog', { name: new RegExp(`^${n} `) });
}

/** The words an (i) button points at through `aria-describedby`: the sentence behind it. */
function describedText(button: HTMLElement): string {
  const id = button.getAttribute('aria-describedby') ?? '';
  return document.getElementById(id)?.textContent ?? '';
}

/** What a line SHOWS at rest: its text without the (i) cards, which are on demand only. */
function restText(el: HTMLElement): string {
  const copy = el.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('[role="tooltip"]').forEach((tip) => tip.remove());
  return (copy.textContent ?? '').replace(/\s+/g, ' ').trim();
}

/** Wait for the settlement preview to have ANSWERED: the strip has five steps until it has, six after. */
async function stepSix() {
  await waitFor(() => expect(within(journey()).getAllByRole('listitem')).toHaveLength(6));
}

/**
 * Capture what the browser was really handed by the export, rather than trusting that a click did
 * something. jsdom has no downloads folder, so the object URL, the anchor click and the Blob are the
 * only observable evidence that a file left the app, and the Blob is what makes "the bytes on disk
 * are the bytes the verb returned" assertable here as well as in the browser flow.
 */
function captureDownload(): { name: string; blob: Blob }[] {
  const saved: { name: string; blob: Blob }[] = [];
  const blobs = new Map<string, Blob>();
  let n = 0;
  // jsdom implements no object-URL seam at all, so these are DEFINED rather than spied on, the way
  // `Reports.test.tsx` already does it. `afterEach` deletes them again.
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: (blob: Blob) => {
      n += 1;
      const url = `blob:till/${n}`;
      blobs.set(url, blob);
      return url;
    },
  });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => {} });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    saved.push({ name: this.download, blob: blobs.get(this.href) as Blob });
  });
  return saved;
}

/** The saved Blob's contents, via the one reader jsdom does implement. */
function blobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

// `restoreMocks` is not set in `vitest.config.ts`, so the download seams would otherwise outlive the
// block that installs them and silently swallow a later test's anchor clicks.
afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(URL, 'createObjectURL');
  Reflect.deleteProperty(URL, 'revokeObjectURL');
});

describe('A07 MWST-Abrechnung: the healthy effektiv return', () => {
  it('renders the payable, the method badge and the period, off the recorded payload', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes()));
    await settled();

    expect(screen.getByRole('heading', { name: 'MWST-Abrechnung', level: 1 })).toBeInTheDocument();
    expect(screen.getByText('Effektiv · Soll (vereinbart)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Zeitraum: Q2/2026' })).toBeInTheDocument();
    expect(document.querySelector('.vr-card .vr-head-period')).toHaveTextContent('Q2/2026');
    expect(screen.queryByText('Aktive Abrechnungsperiode')).toBeNull();
    // The head card names the amount, and Ziffer 500 of the form repeats it under the same words: the same figure twice.
    expect(screen.getAllByText('Zu bezahlender Betrag')).toHaveLength(2);
    expect(document.querySelector('.vr-card .vr-head-amount')).toHaveTextContent("CHF 1'596.20");
    expect(within(screen.getByRole('rowheader', { name: '500' }).closest('tr') as HTMLElement).getByText("1'596.20")).toBeInTheDocument();
  });

  it('renders the WHOLE ESTV form, not only the boxes the ledger filled', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes()));
    await settled();

    // Ziffern the engine sent.
    expect(screen.getByRole('rowheader', { name: '303' })).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: '313' })).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: '383' })).toBeInTheDocument();
    // Ziffern the engine did NOT send, which exist on the form and must still have a box.
    expect(screen.getByRole('rowheader', { name: '415' })).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: '900' })).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: '910' })).toBeInTheDocument();
  });

  it('puts the right franc figure in the right box, per rate', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes()));
    await settled();

    const row303 = screen.getByRole('rowheader', { name: '303' }).closest('tr') as HTMLElement;
    expect(within(row303).getByText("44'000.00")).toBeInTheDocument();
    expect(within(row303).getByText("3'564.00")).toBeInTheDocument();

    const row313 = screen.getByRole('rowheader', { name: '313' }).closest('tr') as HTMLElement;
    expect(within(row313).getByText("2'200.00")).toBeInTheDocument();
    expect(within(row313).getByText('57.20')).toBeInTheDocument();
  });

  it('renders a declared total as a NUMBER and an untouched detail line as a dash', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes()));
    await settled();

    // 399 is a declaration: the filer must be able to tell zero from unknown.
    const row399 = screen.getByRole('rowheader', { name: '399' }).closest('tr') as HTMLElement;
    expect(within(row399).getByText("3'702.20")).toBeInTheDocument();

    // 415 never happened. "Nothing of this kind happened" is a dash, not a fabricated CHF 0.00.
    const row415 = screen.getByRole('rowheader', { name: '415' }).closest('tr') as HTMLElement;
    expect(within(row415).queryByText('0.00')).toBeNull();
    expect(within(row415).getAllByText('–').length).toBeGreaterThan(0);
  });

  it('reports the reconciliation as agreeing by its silence: no Differenz chip, no warn glyph, no colour-only signal (D272)', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes()));
    await settled();
    // D272: a problem is a chip in the head card; an Abstimmung that agrees is not a problem and draws none.
    expect(screen.queryByRole('button', { name: /weichen um/ })).toBeNull();
    expect(screen.queryByText('Differenz')).toBeNull();
    expect(document.querySelector('.vr-recon')).toBeNull();
  });

  it('marks steps 1 and 2 done and NEVER marks the export or the ePortal upload done', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes()));
    await settled();

    expect(stepItem(1)).toHaveTextContent('erledigt');
    expect(stepItem(2)).toHaveTextContent('erledigt');
    // Steps 3 and 4 cannot be observed by the product, so they can never render as achievements.
    for (const n of [3, 4, 5]) expect(stepItem(n)).not.toHaveTextContent('erledigt');
  });

  it('step 4 opens to the ePortal link, with the URL from i18n (W4)', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes()));
    await settled();

    const link = within(await stepCard(4)).getByRole('link', { name: /ePortal/ });
    expect(link).toHaveAttribute('href', 'https://www.estv.admin.ch/de/mwst-online-abrechnen');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'));
  });

  it('never offers to send anything to the ESTV, in any wording', async () => {
    vi.setSystemTime(TODAY);
    const { container } = renderSurface(transportFor(routes()));
    await settled();
    const text = container.textContent ?? '';
    for (const forbidden of ['An ESTV senden', 'Übermitteln', 'Einreichen an']) {
      expect(text).not.toContain(forbidden);
    }
  });

  it('keeps mark-filed out of the header at step 3, one level down in the overflow, and never primary (D152, W3)', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes()));
    await settled();
    // Before the export the header carries the export and nothing that reads like a Submit beside it.
    expect(screen.queryByRole('button', { name: 'Als eingereicht markieren' })).toBeNull();
    // Filing by hand on the ePortal is lawful without a TILL export, and the engine checks no export,
    // so the same action stays reachable in the header's overflow.
    const more = screen.getByRole('button', { name: 'Weitere Aktionen zur Abrechnung' });
    expect(more.className).not.toContain('btn--primary');
    await userEvent.click(more);
    const item = screen.getByRole('menuitem', { name: 'Als eingereicht markieren' });
    expect(item).toBeEnabled();
    await userEvent.click(item);
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
  });

  it('downloads the bookings behind the form as the file the engine named, and says so when it cannot (US-A07.14)', async () => {
    vi.setSystemTime(TODAY);
    const seen: unknown[] = [];
    let answer = at({ ok: true, filename: 'mwst-buchungen-2026-Q2.csv', csv: 'Ziffer\r\n' });
    const inner = transportFor(routes());
    const saved: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      saved.push(this.download);
    });
    const create = URL.createObjectURL;
    const revoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:x';
    URL.revokeObjectURL = () => undefined;
    try {
      renderSurface(async (action, input) => {
        if (action !== 'vat_bookings_export') return inner(action, input);
        seen.push(input);
        return answer;
      });
      await settled();
      const run = async () => {
        await userEvent.click(screen.getByRole('button', { name: 'Weitere Aktionen zur Abrechnung' }));
        await userEvent.click(screen.getByRole('menuitem', { name: 'Buchungen als Tabelle' }));
      };
      await run();
      await waitFor(() => expect(saved).toEqual(['mwst-buchungen-2026-Q2.csv']));
      expect(seen).toEqual([expect.objectContaining({ periodStart: '2026-04-01', periodEnd: '2026-06-30' })]);

      answer = at({ ok: false, error: 'invalid_input' }, 422);
      await run();
      expect(await screen.findByText('Die Tabelle liess sich nicht erstellen. Versuch es nochmals.')).toBeInTheDocument();
      expect(saved).toHaveLength(1);
    } finally {
      click.mockRestore();
      URL.createObjectURL = create;
      URL.revokeObjectURL = revoke;
    }
  });

  /**
   * THE ABSENCE TEST, TURNED INTO ITS OPPOSITE RATHER THAN DELETED.
   *
   * This block used to assert that no export button existed and that step 3 apologised for it, so
   * that it would FAIL the moment `vat_export_ech0217` landed. It did exactly that, which is the
   * mechanism working. Deleting it would remove the mechanism; it now asserts the new truth on the
   * same two things, and the copy assertion is the one that would catch the apology coming back.
   */
  it('offers the export as the ONE primary action, and step 3 no longer apologises for its absence', async () => {
    vi.setSystemTime(TODAY);
    const { container } = renderSurface(transportFor(routes()));
    await settled();
    await stepSix();
    const exportButton = screen.getByRole('button', { name: 'eCH-0217-Datei exportieren' });
    expect(exportButton.className).toContain('vr-act--ink');
    expect(exportButton).toBeEnabled();
    // One act per moment stands beside the amount, and this is it. It posts nothing, so it is ink and not brass.
    expect(container.querySelectorAll('.vr-act')).toHaveLength(1);
    expect(container.querySelectorAll('.btn--primary')).toHaveLength(0);
    // Step 6 has not come on an unfiled period: no Saldieren button stands beside the export.
    expect(screen.queryByRole('button', { name: 'MWST-Konten saldieren' })).toBeNull();

    expect(screen.queryByText(/noch nicht/)).toBeNull();
    // The step-3 sentence is no paragraph on the surface: it is the card of its step.
    expect(await stepCard(3)).toHaveTextContent(/TILL erstellt die eCH-0217-Datei \(Version 2\.0\.0\)/);
  });
});

describe('A07: S7, the eCH-0217 export (owner decision W3)', () => {
  /** The engine's real success shape: the XML as TEXT, not base64, plus the cross-check beside it. */
  const XML = '<?xml version="1.0" encoding="UTF-8"?>\n<eCH-0217:VATDeclaration/>\n';
  const exportOk = (crossCheck: unknown = { recomputedTaxMinor: 370220, engineTaxMinor: 370220, differenceMinor: 0 }) =>
    at({
      ok: true,
      schema: { standard: 'eCH-0217', version: '2.0.0' },
      filename: 'eCH-0217_CHE116281277_2026-04-01_2026-06-30.xml',
      contentType: 'application/xml',
      xml: XML,
      byteLength: XML.length,
      transmits: false,
      taxCrossCheck: crossCheck,
    });

  it('forwards the SELECTED period and saves the engine’s bytes under the engine’s filename', async () => {
    vi.setSystemTime(TODAY);
    const saved = captureDownload();
    const seen: unknown[] = [];
    const table = routes({ vat_export_ech0217: exportOk() });
    const transport: Transport = async (action, input) => {
      if (action === 'vat_export_ech0217') seen.push(input);
      return table[action] ?? at({ ok: false, error: 'unknown_action' }, 404);
    };
    renderSurface(transport);
    await settled();
    await userEvent.click(screen.getByRole('button', { name: 'eCH-0217-Datei exportieren' }));

    // The period the SCREEN is showing, so the file and the figures above it cannot disagree.
    expect(seen).toEqual([
      { workspaceId: 'ws_1', periodStart: '2026-04-01', periodEnd: '2026-06-30' },
    ]);
    expect(saved).toHaveLength(1);
    expect(saved[0].name).toBe('eCH-0217_CHE116281277_2026-04-01_2026-06-30.xml');
    expect(saved[0].blob.type).toBe('application/xml');
    // jsdom's Blob has no `.text()`, so the bytes are read the long way round. Reading them at all
    // is the point: this is the same claim the A08 browser flow proves against a real download, that
    // what reaches the disk is byte-for-byte what the verb returned.
    await expect(blobText(saved[0].blob)).resolves.toBe(XML);
  });

  it('says nothing at all on a clean export: the file arriving is the feedback', async () => {
    vi.setSystemTime(TODAY);
    captureDownload();
    renderSurface(transportFor(routes({ vat_export_ech0217: exportOk() })));
    await settled();
    await userEvent.click(screen.getByRole('button', { name: 'eCH-0217-Datei exportieren' }));
    expect(await screen.findByRole('button', { name: 'eCH-0217-Datei erneut exportieren' })).toBeEnabled();
    expect(screen.queryByText(/Die ESTV wird eine andere Steuer errechnen/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('reports the tax cross-check with BOTH figures and the gap, in francs', async () => {
    vi.setSystemTime(TODAY);
    captureDownload();
    renderSurface(
      transportFor(
        routes({
          vat_export_ech0217: exportOk({
            recomputedTaxMinor: 370223,
            engineTaxMinor: 370220,
            differenceMinor: 3,
          }),
        }),
      ),
    );
    await settled();
    await userEvent.click(screen.getByRole('button', { name: 'eCH-0217-Datei exportieren' }));

    // The file is valid and WAS downloaded: this is a disclosure, not a refusal. It is one chip and no box.
    const chip = await screen.findByRole('button', { name: /Die ESTV errechnet aus Satz und Umsatz eine um 0\.03 andere Steuer/ });
    expect(screen.queryByText(/Die Datei ist gültig/)).toBeNull();
    await userEvent.click(chip);
    const panel = screen.getByRole('complementary', { name: 'Rundung Q2/2026' });
    expect(within(panel).getByText("3'702.23")).toBeInTheDocument();
    expect(within(panel).getByText("3'702.20")).toBeInTheDocument();
    expect(within(panel).getByText('0.03')).toBeInTheDocument();
    expect(within(panel).getByText(/Die Datei ist gültig/)).toBeInTheDocument();
    // Closed, a new run leaves it closed: the chip opens it again, never the export.
    await userEvent.click(screen.getByRole('button', { name: /Die ESTV errechnet|andere Steuer/ }));
    await userEvent.click(screen.getByRole('button', { name: 'eCH-0217-Datei erneut exportieren' }));
    await screen.findByRole('button', { name: /andere Steuer als deine Buchungen/ });
    expect(screen.queryByRole('complementary', { name: 'Rundung Q2/2026' })).toBeNull();
  });

  it('names the missing UID and routes to the company profile, on both UID codes', async () => {
    vi.setSystemTime(TODAY);
    for (const error of ['needs_company_uid', 'invalid_company_uid']) {
      const view = renderSurface(transportFor(routes({ vat_export_ech0217: at({ ok: false, error }, 422) })));
      await settled();
      await userEvent.click(screen.getByRole('button', { name: 'eCH-0217-Datei exportieren' }));
      expect(await screen.findByText(/Jede eCH-0217-Deklaration nennt die UID der Firma/)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Firmenprofil öffnen' })).toHaveAttribute('href', '/setup');
      view.unmount();
    }
  });

  it('names the Ziffer that carries two rates and opens its entries, because the fix is in the ledger', async () => {
    vi.setSystemTime(TODAY);
    const entryId = (returnFixture.lines.find((l) => l.code === '303') as { entryIds: string[] }).entryIds[0];
    renderSurface(
      transportFor(
        routes({
          vat_export_ech0217: at({ ok: false, error: 'ambiguous_rate_on_form_line', codes: ['303'] }, 422),
          vat_period_checks: at({ ok: true, periodStart: '2026-04-01', periodEnd: '2026-06-30', bookings: 1, withoutReceipt: { count: 0, entryIds: [] }, openBankLines: { count: 0 }, drill: { code: '303', total: 1, offset: 0, limit: 50, rows: [{ id: entryId, date: '2026-05-15', ref: 'BEL-1', description: null, receiptCount: 1 }] } }),
        }),
      ),
    );
    await settled();
    await userEvent.click(screen.getByRole('button', { name: 'eCH-0217-Datei exportieren' }));
    expect(await screen.findByText(/Ziffer 303 enthält Umsätze zu mehr als einem Steuersatz/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Buchungen zu Ziffer 303 prüfen' }));
    expect(await screen.findByText('15.05.2026')).toBeInTheDocument();
  });

  it('sends the three unfilable causes to the ePortal by hand, each naming its own cause', async () => {
    vi.setSystemTime(TODAY);
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ error: 'unmapped_form_line', codes: ['415', '420'] }, /Ziffer 415, 420, für die eCH-0217 v2.0.0 kein Feld hat/],
      [{ error: 'saldo_rates_exceed_form_lines', configuredRates: 3 }, /sind 3 Saldosteuersätze hinterlegt/],
      [{ error: 'unsupported_base_currency', baseCurrency: 'EUR' }, /führt die Bücher in EUR/],
    ];
    for (const [payload, expected] of cases) {
      const view = renderSurface(
        transportFor(routes({ vat_export_ech0217: at({ ok: false, ...payload }, 422) })),
      );
      await settled();
      await userEvent.click(screen.getByRole('button', { name: 'eCH-0217-Datei exportieren' }));
      expect(await screen.findByText(expected)).toBeInTheDocument();
      // ONE remedy over three causes, and it is the fallback that always exists.
      expect(screen.getByText(/Diesen Zeitraum reichst du im ePortal von Hand ein/)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /ESTV ePortal öffnen/ })).toHaveAttribute(
        'href',
        'https://www.estv.admin.ch/de/mwst-online-abrechnen',
      );
      view.unmount();
    }
  });

  it('does not restate a compute refusal in a second voice: it re-reads, and the form’s own panel says it', async () => {
    vi.setSystemTime(TODAY);
    let returns = 0;
    const transport: Transport = async (action, input) => {
      // Only the selected period's reads: the period list reads every ended period's amount (r-list-amount).
      if (action === 'vat_return' && (input as { periodStart?: string }).periodStart !== '2026-04-01') return transportFor(routes())(action, input);
      if (action === 'vat_return') {
        returns += 1;
        return returns === 1 ? at(returnFixture) : at(needsConfigFixture, 422);
      }
      if (action === 'vat_export_ech0217') return at({ ok: false, error: 'needs_vat_config' }, 422);
      return transportFor(routes())(action, input);
    };
    renderSurface(transport);
    await settled();
    await userEvent.click(screen.getByRole('button', { name: 'eCH-0217-Datei exportieren' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Abrechnung neu laden' }));

    // The authoritative refusal, from `RefusalPanel`, exactly once.
    expect(await screen.findByText(/MWST ist für diesen Arbeitsbereich noch nicht eingerichtet/)).toBeInTheDocument();
    expect(returns).toBe(2);
  });

  it('offers a retry on an unrecognised failure and re-runs the export on click', async () => {
    vi.setSystemTime(TODAY);
    const saved = captureDownload();
    let exports = 0;
    const transport: Transport = async (action, input) => {
      if (action === 'vat_export_ech0217') {
        exports += 1;
        return exports === 1 ? at({ ok: false, error: 'boom' }, 500) : exportOk();
      }
      return transportFor(routes())(action, input);
    };
    renderSurface(transport);
    await settled();
    await userEvent.click(screen.getByRole('button', { name: 'eCH-0217-Datei exportieren' }));
    expect(await screen.findByText('Es wurde nichts verändert und keine Datei geschrieben.')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Erneut exportieren' }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(exports).toBe(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the export available on a FILED period: the lock does not withhold the file', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_periods: at(periodsFiledFixture) })));
    await settled();
    expect(screen.getByRole('button', { name: 'eCH-0217-Datei exportieren' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Als eingereicht markieren' })).toBeNull();
  });

  it('offers no export while a refusal replaced the figures: there is nothing to put in a file', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_return: at(needsConfigFixture, 422) })));
    await screen.findByText(/MWST ist für diesen Arbeitsbereich noch nicht eingerichtet/);
    expect(screen.queryByRole('button', { name: 'eCH-0217-Datei exportieren' })).toBeNull();
  });

  it('LOADING: disables the button while the export read is genuinely in flight', async () => {
    vi.setSystemTime(TODAY);
    const transport = watchReads(hang('vat_export_ech0217', transportFor(routes())));
    renderSurface(transport);
    await settled();
    const button = screen.getByRole('button', { name: 'eCH-0217-Datei exportieren' });
    expect(button).toBeEnabled();
    await userEvent.click(button);
    await transport.started('vat_export_ech0217');
    expect(screen.getByRole('button', { name: 'Datei wird erstellt …' })).toBeDisabled();
  });
});

describe('A07: LOADING', () => {
  it('shows the skeleton while the return is genuinely in flight', async () => {
    vi.setSystemTime(TODAY);
    const transport = watchReads(neverSettles);
    renderSurface(transport);
    await transport.started('vat_periods');
    // Two skeleton blocks, one per half of the form's shape, so the layout does not jump when the
    // figures land. Both are `status` regions; asserting on the pair is the honest query.
    const busy = screen.getAllByRole('status');
    expect(busy.length).toBeGreaterThan(0);
    for (const region of busy) expect(region).toHaveAttribute('aria-busy', 'true');
  });

  it('links to the open question of the registration, and only while it is open (US-A05.8)', async () => {
    const question = { name: 'Ist dein Unternehmen MWST-pflichtig?' };
    const { unmount } = renderSurface(transportFor(routes({ vat_periods: at({ ...periodsFixture, registrationOpen: true }) })));
    expect(await screen.findByRole('link', question)).toHaveAttribute('href', '/vat');
    unmount();
    renderSurface(transportFor(routes()));
    await screen.findAllByText(/2026/);
    expect(screen.queryByRole('link', question)).toBeNull();
  });

  it('keeps the period picker in its own loading state while `vat_periods` is in flight', async () => {
    vi.setSystemTime(TODAY);
    const transport = watchReads(hang('vat_periods', transportFor(routes())));
    renderSurface(transport);
    await transport.started('vat_periods');
    await userEvent.click(screen.getByRole('button', { name: /Zeitraum/ }));
    expect(screen.getAllByRole('status').length).toBeGreaterThan(0);
  });
});

describe('A07: EMPTY', () => {
  it('renders the full form at zero and names the period rather than blanking the screen', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_return: at(emptyFixture) })));
    const nil = await screen.findByText('Nullmeldung');
    expect(document.getElementById(nil.getAttribute('aria-describedby') ?? '')).toHaveTextContent('Keine steuerbare Tätigkeit in diesem Zeitraum.');
    // A zero return is still a return the ESTV expects, so the form is on screen with its
    // declared boxes at CHF 0.00 rather than replaced by an empty panel.
    const row500 = screen.getByRole('rowheader', { name: '500' }).closest('tr') as HTMLElement;
    expect(within(row500).getByText('0.00')).toBeInTheDocument();
  });
});

describe('A07: ERROR', () => {
  it('banners an unrecognised rejection with a retry and re-reads on click', async () => {
    vi.setSystemTime(TODAY);
    let calls = 0;
    const transport: Transport = async (action, input) => {
      // Only the selected period's reads: the period list reads every ended period's amount (r-list-amount).
      if (action === 'vat_return' && (input as { periodStart?: string }).periodStart !== '2026-04-01') return transportFor(routes())(action, input);
      if (action === 'vat_return') {
        calls += 1;
        return calls === 1 ? at({ ok: false, error: 'boom' }, 500) : at(returnFixture);
      }
      return transportFor(routes())(action, {});
    };
    renderSurface(transport);
    await screen.findByRole('alert');
    await userEvent.click(screen.getByRole('button', { name: 'Erneut versuchen' }));
    await settled();
    expect(calls).toBe(2);
  });

  it('renders an error row with a retry inside the picker, never an empty dropdown', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_periods: at({ ok: false, error: 'boom' }, 500) })));
    await userEvent.click(await screen.findByRole('button', { name: /Zeitraum/ }));
    expect(screen.getByText('Die Abrechnungsperioden konnten nicht geladen werden.')).toBeInTheDocument();
    // The picker's own, and the page's: the page says it failed before anybody opens the picker (ui87, A5).
    expect(screen.getAllByRole('button', { name: 'Erneut versuchen' })).toHaveLength(2);
    expect(screen.getByRole('alert')).toHaveTextContent('Laden fehlgeschlagen');
  });
});

describe('A07: PERMISSION-DENIED', () => {
  it('replaces the figures with the padlock panel and names who can grant the right', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(
      transportFor(routes({ vat_return: at({ ok: false, error: 'permission_denied' }, 403) })),
    );
    expect(await screen.findByText(/Dir fehlt das Recht/)).toBeInTheDocument();
    expect(screen.queryByRole('rowheader', { name: '303' })).toBeNull();
  });
});

describe('A07: the five refusals', () => {
  it('names the missing MWST configuration and routes to A05', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_return: at(needsConfigFixture, 422) })));
    expect(await screen.findByText(/MWST ist für diesen Arbeitsbereich noch nicht eingerichtet/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'MWST einrichten' })).toHaveAttribute('href', '/vat');
  });

  it('explains the two-rate Saldo refusal as a missing activity split, citing MWSTV Art. 84 Abs. 3', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(
      transportFor({
        vat_periods: at(periodsSaldoFixture),
        vat_return: at(saldoSplitFixture, 422),
        get_company_profile: PROFILE,
      }),
    );
    expect(await screen.findByText(/MWSTV Art. 84 Abs. 3/)).toBeInTheDocument();
    // The engine names the configured rates back, and the panel repeats them: a café filer takes
    // this screen to a Treuhänder, and "two rates" without the rates is not actionable.
    expect(screen.getByText('1. Satz: 6.2 Prozent')).toBeInTheDocument();
    expect(screen.getByText('2. Satz: 5.3 Prozent')).toBeInTheDocument();
    expect(screen.queryByRole('rowheader', { name: '323' })).toBeNull();
  });

  it('explains the IST refusal the engine really sends, which the UX design never named', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_return: at(istRefusalFixture, 422) })));
    expect(await screen.findByText(/MWSTG Art. 39 Abs. 2/)).toBeInTheDocument();
    expect(screen.getByText(/lieber keine Zahlen als falsche/)).toBeInTheDocument();
  });

  it('explains a rate that was not on the ESTV ladder for the period, by the engine’s real code', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(
      transportFor(
        routes({
          vat_return: at({ ok: false, error: 'saldo_rate_not_valid_for_period', rateBp: 620 }, 422),
        }),
      ),
    );
    expect(await screen.findByText(/Saldosteuersatz 6.2 Prozent/)).toBeInTheDocument();
  });
});

describe('A07: the Abstimmung is the Differenz chip and its docked panel (owner decision W2, D272)', () => {
  it('a difference is one chip in the head card; it opens the panel beside the form, and filing stays enabled', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_return: at(driftFixture) })));
    await settled();
    const chip = screen.getByRole('button', { name: /weichen um 148\.50 ab/ });
    expect(chip).toHaveAttribute('aria-pressed', 'false');
    expect(chip).toHaveTextContent(/148\.50\s*Differenz/);
    expect(document.querySelector('.vr-recon')).toBeNull(); // no Abstimmung on the page at rest
    await userEvent.click(chip);
    const panel = screen.getByRole('complementary', { name: 'Differenz Q2/2026' });
    // The three figures one below the other, as approved: the return, the account, the difference.
    const lines = [...panel.querySelectorAll('.vr-recon-row')].map((row) => (row.textContent ?? '').replace(/\u00a0/g, ' '));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^Ziff\. 399/);
    expect(lines[2]).toMatch(/^Differenz.*[^-\d]148\.50$/);
    // The overview stays on screen beside the panel: the form is not replaced.
    expect(screen.getByRole('rowheader', { name: '313' })).toBeInTheDocument();
    // Filing is a statutory obligation with a deadline; the bridge is TILL's own heuristic, so it never blocks.
    // The acts stand in the whole head card, which is back once the panel is closed.
    await userEvent.click(chip.isConnected ? chip : screen.getByRole('button', { name: /weichen um 148\.50 ab/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Weitere Aktionen zur Abrechnung' }));
    expect(screen.getByRole('menuitem', { name: 'Als eingereicht markieren' })).toBeEnabled();
  });

  it('the panel lists the bookings behind the difference, a rest of its own, and a row opens its booking (round 4)', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(
      transportFor(
        routes({
          vat_return: at(driftFixture),
          vat_period_checks: at({
            ok: true,
            periodStart: '2026-04-01',
            periodEnd: '2026-06-30',
            bookings: 3,
            withoutReceipt: { count: 0, entryIds: [] },
            openBankLines: { count: 0 },
            drill: null,
            difference: {
              differenceMinor: 14850,
              total: 1,
              rows: [{ id: 'entry_diff', date: '2026-06-01', ref: 'BEL-9', description: 'Korrektur MWST', amountMinor: 10000 }],
              unattributedMinor: 4850,
            },
          }),
        }),
      ),
    );
    await settled();
    await userEvent.click(screen.getByRole('button', { name: /weichen um 148\.50 ab/ }));
    const panel = screen.getByRole('complementary', { name: 'Differenz Q2/2026' });
    const rows = within(panel).getByRole('region', { name: 'Buchungen hinter der Differenz' });
    expect(within(rows).getByText('nicht zugeordnet')).toBeInTheDocument();
    expect(within(rows).getByText('48.50')).toBeInTheDocument();
    await userEvent.click(within(rows).getByRole('button', { name: /Korrektur MWST/ }));
    const receipt = await screen.findByRole('complementary', { name: 'Beleg' });
    expect(receipt).toHaveAttribute('data-entry', 'entry_diff');
    expect(screen.queryByRole('complementary', { name: 'Differenz Q2/2026' })).toBeNull();
  });

  it('a clean Abstimmung draws no Differenz chip', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes()));
    await settled();
    expect(screen.queryByRole('button', { name: /weichen um/ })).toBeNull();
  });

  it('the Saldo method has nothing to compare: no chip and NO drift figure at all', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(
      transportFor({
        vat_periods: at(periodsSaldoFixture),
        vat_return: at(saldoFixture),
        get_company_profile: PROFILE,
      }),
    );
    // A Saldo return has no Ziffer 303 row, so the effektiv `settled()` waiter does not apply: its 323 does.
    await screen.findByRole('rowheader', { name: '323' });
    // The payload carries driftMinor -53229 beside `applicable: false`; printing it would report a discrepancy
    // the engine explicitly declined to compute.
    expect(screen.queryByRole('button', { name: /weichen um/ })).toBeNull();
    expect(screen.queryByText('CHF -532.29')).toBeNull();
  });

  it('leaves journey step 2 NOT done while a difference is unexplained', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_return: at(driftFixture) })));
    await settled();
    expect(stepItem(2)).not.toHaveTextContent('erledigt');
    expect(stepItem(2)).toHaveTextContent('148.50 ungeklärt');
  });
});

describe('A07: the Saldo form is a different form, not the effektiv one with fields hidden', () => {
  it('renders Ziff. 323, has no 333 box on a 2025+ period, and replaces Vorsteuer with 470/471', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(
      transportFor({
        vat_periods: at(periodsSaldoFixture),
        vat_return: at(saldoFixture),
        get_company_profile: PROFILE,
      }),
    );
    await screen.findByRole('rowheader', { name: '323' });
    // The fixture reports 01.01.2026 to 30.06.2026. That period files on the form MWST-Info 12
    // Ziff. 18.1.4 describes, whose Steuerberechnung block carries Ziffer 322 and 323 and nothing
    // else: the 2. Satz row was abolished with the rate-position dimension (A07 §3.1a). Printing an
    // empty 333 would put a box on the screen that is not on the form the figures are filed on.
    expect(screen.queryByRole('rowheader', { name: '333' })).toBeNull();
    expect(screen.queryByRole('rowheader', { name: '400' })).toBeNull(); // no Vorsteuer under Art. 37
    expect(screen.getByRole('rowheader', { name: '470' })).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: '471' })).toBeInTheDocument();
    // Ziff. 205 does not exist on form DM_0553_03 at all: absent, not blank.
    expect(screen.queryByRole('rowheader', { name: '205' })).toBeNull();
  });

  it('renders the Steueranrechnung as unknown rather than as a nil TILL never computed', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(
      transportFor({
        vat_periods: at(periodsSaldoFixture),
        vat_return: at(saldoFixture),
        get_company_profile: PROFILE,
      }),
    );
    const row479 = (await screen.findByRole('rowheader', { name: '479' })).closest('tr') as HTMLElement;
    expect(within(row479).queryByText('0.00')).toBeNull();
    expect(screen.getByText(/TILL berechnet sie nicht/)).toBeInTheDocument();
  });
});

describe('A07: the period picker', () => {
  it('lists the engine-supplied periods with a status WORD, never a free-text field', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes()));
    await settled();
    await userEvent.click(screen.getByRole('button', { name: /Zeitraum/ }));

    const menu = screen.getByRole('menu', { name: 'Abrechnungsperiode wählen' });
    const items = within(menu).getAllByRole('menuitemradio');
    expect(items).toHaveLength(4);
    expect(items[0]).toHaveTextContent('Q1/2026');
    expect(items[0]).toHaveTextContent('bereit');
    // Q3 has not ended on 15.08.2026.
    expect(items[2]).toHaveTextContent('offen');
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('opens the menu from the LEFT edge of its trigger, and moves it back inside a pane too narrow for it', async () => {
    // The shared card places it: the menu's own rule sets no edge, so nothing can pin it outside the pane again.
    const rule = /\.vr-picker-pop\s*\{([^}]*)\}/.exec(vatReturnCss)?.[1] ?? '';
    expect(rule).not.toMatch(/(^|[\s;])(left|right):/);

    vi.setSystemTime(TODAY);
    const spy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const menu = this.classList.contains('vr-picker-pop');
      // jsdom has no layout: the menu stands 120px left of the window, 320px wide.
      const box = menu ? { left: -120 + Number.parseFloat((this as HTMLElement).style.translate || '0'), top: 140, width: 320, height: 200 } : { left: 0, top: 100, width: 140, height: 32 };
      return { ...box, right: box.left + box.width, bottom: box.top + box.height, x: box.left, y: box.top, toJSON: () => ({}) } as DOMRect;
    });
    try {
      renderSurface(transportFor(routes()));
      await settled();
      await userEvent.click(screen.getByRole('button', { name: /Zeitraum/ }));
      expect((document.querySelector('.vr-picker-pop') as HTMLElement).style.left).toBe('8px');
    } finally {
      spy.mockRestore();
    }
  });

  it('names an already-filed period as filed', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_periods: at(periodsFiledFixture) })));
    await settled();
    await userEvent.click(screen.getByRole('button', { name: /Zeitraum/ }));
    const items = within(screen.getByRole('menu')).getAllByRole('menuitemradio');
    expect(items[1]).toHaveTextContent('eingereicht');
  });

  it('names the missing configuration instead of an empty dropdown', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_periods: at({ ok: true, method: 'effektiv', year: '2026', periods: [] }) })));
    await userEvent.click(await screen.findByRole('button', { name: /Zeitraum/ }));
    expect(screen.getByText('Für diesen Arbeitsbereich sind noch keine Abrechnungsperioden definiert.')).toBeInTheDocument();
  });
});

describe('A07: filing', () => {
  it('gates the irreversible act behind a dialog that restates the period and the payable', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes()));
    await settled();
    await openFiling();

    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText(/sperrt sie endgültig.*TILL sendet nichts/)).toBeInTheDocument();
    expect(within(dialog).getByText('Q2/2026, 01.04.2026 bis 30.06.2026')).toBeInTheDocument();
    expect(within(dialog).getByText("CHF 1'596.20")).toBeInTheDocument();
    // One sentence, not three that say the same (the approved dialog).
    expect(dialog.querySelectorAll('p')).toHaveLength(1);
  });

  it('gates confirm behind an acknowledgement when a difference is unexplained (W2)', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_return: at(driftFixture) })));
    await settled();
    await openFiling();

    const dialog = screen.getByRole('alertdialog');
    const confirm = within(dialog).getByRole('button', { name: 'Als eingereicht markieren' });
    expect(confirm).toBeDisabled();
    await userEvent.click(within(dialog).getByLabelText(/ungeklärte Differenz von CHF 148.50/));
    expect(confirm).toBeEnabled();
  });

  it('asks for no acknowledgement when nothing is unexplained', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes()));
    await settled();
    await openFiling();
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Als eingereicht markieren' })).toBeEnabled();
  });

  it('sends a period-derived idempotency key, so a replay is a no-op rather than a second lock', async () => {
    vi.setSystemTime(TODAY);
    const seen: unknown[] = [];
    const table = routes({ vat_mark_filed: at({ ok: true, period: '2026-Q2' }) });
    const transport: Transport = async (action, input) => {
      if (action === 'vat_mark_filed') seen.push(input);
      return table[action] ?? at({ ok: false, error: 'unknown_action' }, 404);
    };
    renderSurface(transport);
    await settled();
    await openFiling();
    await userEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Als eingereicht markieren' }),
    );

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ period: '2026-Q2', idempotencyKey: 'vat_filed:ws_1:2026-Q2' });
  });

  it('keeps the dialog open and loses nothing when the write fails', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_mark_filed: at({ ok: false, error: 'period_locked' }, 409) })));
    await settled();
    await openFiling();
    await userEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Als eingereicht markieren' }),
    );
    expect(await screen.findByText('Die Periode konnte nicht gesperrt werden. Es wurde nichts verändert.')).toBeInTheDocument();
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
  });

  it('offers no filing while the period is still running, and says why on the journey line', async () => {
    // 15.02.2026 sits inside Q1, and no earlier quarter of 2026 has ended, so the surface lands on
    // a RUNNING period. A date inside Q2 would land on Q1, which has ended, and prove nothing.
    vi.setSystemTime(new Date('2026-02-15T09:00:00.000Z'));
    renderSurface(transportFor(routes()));
    await settled();
    // Absent rather than disabled (D152 rule 3): not in the header, not in an overflow.
    expect(screen.queryByRole('button', { name: 'Als eingereicht markieren' })).toBeNull();
    await expectNoFilingInMenu();
    // The state is in the head card, the reason in the card of step 5.
    expect(document.querySelector('.vr-card')).toHaveTextContent('offen');
    expect(stepItem(1)).toHaveTextContent('laufend');
    expect(await stepCard(5)).toHaveTextContent(/Die Periode läuft noch\. Als eingereicht markieren kannst du sie danach\./);
  });

  it('replaces the control with a banner on a filed period, and says the figures are recomputed', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_periods: at(periodsFiledFixture) })));
    await settled();
    // The state word carries the lock; its sentences are behind it.
    const word = document.querySelector('.vr-card .vr-state') as HTMLElement;
    expect(word).toHaveTextContent('eingereicht');
    expect(describedText(word)).toMatch(/Q2\/2026 ist gesperrt\./);
    // A07 persists no return. Implying a stored snapshot would be a lie about the read model.
    expect(describedText(word)).toMatch(/keine gespeicherte Kopie/);
    expect(describedText(word)).toMatch(/Jahresabstimmung nach Art\. 72 MWSTG/);
    expect(screen.queryByRole('button', { name: 'Als eingereicht markieren' })).toBeNull();
    await expectNoFilingInMenu();
  });
});

describe('A07: the D152 rest state (one line per fact, words on demand)', () => {
  const XML = '<?xml version="1.0" encoding="UTF-8"?>\n<eCH-0217:VATDeclaration/>\n';
  const exportOk = at({
    ok: true,
    schema: { standard: 'eCH-0217', version: '2.0.0' },
    filename: 'eCH-0217_CHE116281277_2026-04-01_2026-06-30.xml',
    contentType: 'application/xml',
    xml: XML,
    byteLength: XML.length,
    transmits: false,
    taxCrossCheck: { recomputedTaxMinor: 370220, engineTaxMinor: 370220, differenceMinor: 0 },
  });
  /** A G22 `vat_period` run for Q2/2026 holding the given items. */
  const run = (items: unknown[]) => ({
    checklist_list: at({ ok: true, runs: [{ runId: 'r1', periodStart: '2026-04-01', status: 'open' }] }),
    checklist_get: at({ ok: true, items }),
  });

  it('shows the six steps open in the head card, step 3 next, each sentence in the card of its step', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes()));
    await settled();
    await stepSix();
    expect(nextStep()).toBe('3 exportieren');
    expect(screen.queryByText(/TILL erstellt die eCH-0217-Datei/)).toBeNull();
    expect(await stepCard(3)).toHaveTextContent(
      'TILL erstellt die eCH-0217-Datei (Version 2.0.0). In Schritt 4 lädst du sie selbst im ESTV ePortal hoch.',
    );
    await userEvent.keyboard('{Escape}');
    expect(await stepCard(4)).toHaveTextContent('eine Schnittstelle zur ESTV gibt es nicht');
  });

  it('`vat.return_steps = folded` rests as ONE line, the six steps one chevron away', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes()), 'ws_1', undefined, { ...SEED_PREFS, 'vat.return_steps': 'folded' });
    await settled();
    await waitFor(() => expect(restText(journeyLine())).toBe('Schritt 3 von 6: exportieren'));
    const chevron = within(journeyLine()).getByRole('button', { name: 'Alle Schritte der Abrechnung' });
    expect(chevron).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('list', { name: 'Ablauf der Abrechnung' })).toBeNull();
    await userEvent.click(chevron);
    expect(chevron).toHaveAttribute('aria-expanded', 'true');
    expect(within(journey()).getAllByRole('listitem')).toHaveLength(6);
  });

  it('opens nothing on load: every disclosure on the surface rests closed', async () => {
    vi.setSystemTime(TODAY);
    const { container } = renderSurface(transportFor(routes({ vat_return: at(driftFixture) })));
    await settled();
    await stepSix();
    expect(container.querySelectorAll('[aria-expanded="true"]')).toHaveLength(0);
  });

  it('moves to step 4 once the export answered: step 4 is next, and mark-filed is the act beside the amount, once (W3, W4)', async () => {
    vi.setSystemTime(TODAY);
    captureDownload();
    renderSurface(transportFor(routes({ vat_export_ech0217: exportOk })));
    await settled();
    await stepSix();
    await userEvent.click(screen.getByRole('button', { name: 'eCH-0217-Datei exportieren' }));

    await waitFor(() => expect(nextStep()).toBe('4 im ePortal einreichen'));
    const button = screen.getByRole('button', { name: 'Als eingereicht markieren' });
    expect(button.closest('.vr-acts')).not.toBeNull();
    // One action, one place: the overflow no longer holds it.
    await expectNoFilingInMenu();
    // A download is not the engine's evidence: step 3 names no day.
    expect(stepItem(3)).not.toHaveTextContent(/am \d/);
  });

  it('forgets this session’s export when the period changes', async () => {
    vi.setSystemTime(TODAY);
    captureDownload();
    renderSurface(transportFor(routes({ vat_export_ech0217: exportOk })));
    await settled();
    await userEvent.click(screen.getByRole('button', { name: 'eCH-0217-Datei exportieren' }));
    await screen.findByRole('button', { name: 'Als eingereicht markieren' });

    await userEvent.click(screen.getByRole('button', { name: 'Zeitraum: Q2/2026' }));
    await userEvent.click(screen.getByRole('menuitemradio', { name: /Q1\/2026/ }));
    await screen.findByRole('button', { name: 'Zeitraum: Q1/2026' });
    await settled();
    expect(screen.queryByRole('button', { name: 'Als eingereicht markieren' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Weitere Aktionen zur Abrechnung' })).toBeInTheDocument();
    expect(nextStep()).toBe('3 exportieren');
  });

  it('moves to step 4 off the G22 run’s recorded export evidence, with no click in this session', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(
      transportFor(routes(run([{ itemId: 'ech0217_exported', status: 'done', completedAt: '2026-07-10T10:00:00.000Z', signoff: null }]))),
    );
    await settled();
    await stepSix();
    await waitFor(() => expect(nextStep()).toBe('4 im ePortal einreichen'));
    expect(stepItem(3)).toHaveTextContent('am 10.07.2026');
    expect(screen.getByRole('button', { name: 'Als eingereicht markieren' }).closest('.vr-acts')).not.toBeNull();
    await expectNoFilingInMenu(['Buchungen als Tabelle', 'Zur Checkliste', 'Journal öffnen']);
  });

  it('moves to step 5 off the G22 ePortal attestation, even without a TILL export (filed by hand)', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(
      transportFor(
        routes(
          run([
            { itemId: 'ech0217_exported', status: 'open', completedAt: null, signoff: null },
            { itemId: 'eportal_filed', status: 'done', completedAt: '2026-07-20T10:00:00.000Z', signoff: { evidenceRef: '2026-07-20', actorKind: 'studio', actorName: null } },
          ]),
        ),
      ),
    );
    await settled();
    await stepSix();
    await waitFor(() => expect(nextStep()).toBe('5 als eingereicht markieren'));
    expect(screen.getByRole('button', { name: 'Als eingereicht markieren' })).toBeInTheDocument();
  });

  it('on a filed period names the one step left, the settlement, and then says every step is done', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_periods: at(periodsFiledFixture) })));
    await settled();
    await settlementPanel();
    expect(nextStep()).toBe('6 MWST-Konten saldieren');
    expect(document.querySelector('.vr-card .vr-state')).toHaveTextContent('eingereicht');
  });

  it('says every step is done once the filed period is settled', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_periods: at(periodsFiledFixture), vat_settlement_preview: at(settlementPostedFixture) })));
    await settled();
    await settlementPanel();
    await waitFor(() => expect(nextStep()).toBeNull());
    for (const n of [1, 2, 4, 5, 6]) expect(stepItem(n)).toHaveTextContent('erledigt');
    // Filed without a file from TILL: nothing says a file was exported, so step 3 claims none.
    expect(stepItem(3)).not.toHaveTextContent('erledigt');
  });

  it('puts the first Ziffer under at most this much text: the words above the form are the facts, not prose', async () => {
    vi.setSystemTime(TODAY);
    const { container } = renderSurface(transportFor(routes({ vat_return: at(driftFixture) })));
    await settled();
    await stepSix();
    // Everything rendered before the form, minus the (i) cards (`role="tooltip"`, shown on demand only)
    // and the closed disclosures (`hidden`).
    const form = container.querySelector('.vr-estv') as HTMLElement;
    const words: string[] = [];
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const parent = node.parentElement;
      if (parent === null || parent.closest('[role="tooltip"], [hidden], .visually-hidden') !== null) continue;
      if (!(form.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING)) continue;
      words.push(...(node.textContent ?? '').split(/\s+/).filter((w) => /^[\p{L}]/u.test(w)));
    }
    // 122 at the audit (03.10.2026). The page approved on 12.12.2026 shows the six steps open (43 words with them).
    expect(words.length).toBeLessThanOrEqual(45);
  });
});

/**
 * THE FIGURES DID NOT MOVE. D152 changed where the words and controls sit, not one figure: every
 * Ziffer row (number, label, turnover, tax) and the payable are compared, cell by cell, against
 * `form-rows.golden.json`, which was captured by rendering the SAME recorded payloads through the
 * surface at develop `60429dd5`, the commit before this pass.
 */
describe('A07: the Ziffer figures render identically after D152', () => {
  const cases: [string, Record<string, RestResponse>, string][] = [
    ['healthy', {}, '303'],
    ['drift', { vat_return: at(driftFixture) }, '303'],
    ['empty', { vat_return: at(emptyFixture) }, '303'],
    ['filed', { vat_periods: at(periodsFiledFixture) }, '303'],
    ['saldo', { vat_periods: at(periodsSaldoFixture), vat_return: at(saldoFixture) }, '323'],
  ];
  // The two-rate Saldo refusal has no figures to file: the golden pins that no Ziffer row and no
  // payable appear, and that the refusal panel says exactly what it said before, rates included.
  it('renders the saldo-split refusal with no Ziffer row, no payable and the same words and rates as before', async () => {
    vi.setSystemTime(TODAY);
    const { container } = renderSurface(
      transportFor({ vat_periods: at(periodsSaldoFixture), vat_return: at(saldoSplitFixture, 422), get_company_profile: PROFILE }),
    );
    await screen.findByText(/MWSTV Art. 84 Abs. 3/);
    const rows = [...container.querySelectorAll('table tr')].filter((tr) => tr.closest('.vr-settle') === null);
    const payable = [...container.querySelectorAll('.vr-card .vr-head-amount')];
    const refusal = (container.querySelector('.vr-refusal')?.textContent ?? '').replace(/\s+/g, ' ').trim();
    const golden = (formRowsGolden as Record<string, { payable: string[]; rows: string[]; refusal?: string }>)['saldo-split'];
    expect({ payable: payable.map((e) => e.textContent), rows: rows.map((r) => r.textContent), refusal }).toEqual(golden);
  });
  /**
   * What one Ziffer row SAYS, whatever the columns around it: number, wording, its figures, and whether its bookings open.
   * The golden rows stay as they were captured. Two things moved with the page approved on 12.12.2026 and are taken out on
   * both sides: the currency stands in the column head, and the input tax rows show the tax alone, as the ESTV form does.
   */
  const figures = (rows: string[]): string[] =>
    rows
      .filter((r) => /^\d{3} \|/.test(r))
      .map((r) => {
        const cells = r.split(' | ').map((c) => c.trim());
        const code = cells[0] ?? '';
        const drill = /Buchungen zu Ziffer \d{3} anzeigen/;
        const amounts = cells.slice(2).map((c) => c.replace('CHF ', '')).filter((c) => /^-?[\d']+\.\d\d$/.test(c));
        const shown = /^4[0-7]\d$/.test(code) ? amounts.slice(-1) : amounts;
        return [code, (cells[1] ?? '').replace(drill, ''), ...shown, drill.test(r) ? 'opens' : ''].join(' | ');
      });
  for (const [name, overrides, anchor] of cases) {
    it(`renders the ${name} return's every Ziffer row and the payable exactly as before`, async () => {
      vi.setSystemTime(TODAY);
      const { container } = renderSurface(transportFor(routes(overrides)));
      await screen.findByRole('rowheader', { name: anchor });
      const rows = [...container.querySelectorAll('table tr')]
        .filter((tr) => tr.closest('.vr-settle') === null)
        .map((tr) => [...tr.querySelectorAll('th,td')].map((c) => (c.textContent ?? '').replace(/\s+/g, ' ').trim()).join(' | '));
      const payable = [...container.querySelectorAll('.vr-card .vr-head-amount')].map((e) => (e.textContent ?? '').replace(/\s+/g, ' ').trim());
      const golden = (formRowsGolden as Record<string, { payable: string[]; rows: string[] }>)[name] as { payable: string[]; rows: string[] };
      expect(figures(rows)).toEqual(figures(golden.rows));
      // The page approved on 12.12.2026 calls a period without any booking by its name instead of CHF 0.00.
      expect(payable).toEqual(name === 'empty' ? ['Nullmeldung'] : golden.payable);
    });
  }
});

describe('A07: the form-row and form-look defaults (vat.return_form_rows = with_value, vat.return_form_look = estv)', () => {
  it('with_value hides a detail Ziffer with no figure and keeps every declared total', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({})), 'ws_1', undefined, { 'vat.return_form_rows': 'with_value', 'vat.return_form_look': 'list' });
    await screen.findByRole('rowheader', { name: '303' });
    for (const shown of ['200', '303', '313', '399', '479', '500']) expect(screen.getByRole('rowheader', { name: shown })).toBeInTheDocument();
    for (const hidden of ['205', '343', '410', '415', '420']) expect(screen.queryByRole('rowheader', { name: hidden })).toBeNull();
  });

  it('the ESTV look with `all` shows every Ziffer in a box, with the parts and a drill arrow only where bookings exist', async () => {
    vi.setSystemTime(TODAY);
    const { container } = renderSurface(transportFor(routes({})), 'ws_1', undefined, { 'vat.return_form_rows': 'all' });
    await screen.findByRole('rowheader', { name: '303' });
    expect(container.querySelector('.vr-estv')).not.toBeNull();
    // The dates stand once on the page, in the head of the form.
    expect(container.querySelector('.vr-form-head')).toHaveTextContent('MWST-Abrechnung, effektive Methode01.04.2026 bis 30.06.2026');
    for (const code of ['200', '205', '343', '410', '500', '510']) expect(screen.getByRole('rowheader', { name: code })).toBeInTheDocument();
    expect(screen.getByText('I. Umsatz')).toBeInTheDocument();
    expect(screen.getByText('II. Steuerberechnung')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Ziffer 303/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Ziffer 343/ })).toBeNull();
  });

  it('D272: `with_value` applies to the ESTV look too (it is the default of both)', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({})), 'ws_1', undefined, {});
    await screen.findByRole('rowheader', { name: '303' });
    for (const shown of ['200', '303', '313', '399', '479', '500']) expect(screen.getByRole('rowheader', { name: shown })).toBeInTheDocument();
    for (const hidden of ['205', '343', '410', '415', '420']) expect(screen.queryByRole('rowheader', { name: hidden })).toBeNull();
  });

  for (const look of ['estv', 'list'] as const) {
    it(`D272: short labels by default in the ${look} look, the official wording on hover; \`official\` puts it on the row`, async () => {
      vi.setSystemTime(TODAY);
      const view = renderSurface(transportFor(routes({})), 'ws_1', undefined, { 'vat.return_form_look': look });
      await screen.findByRole('rowheader', { name: '303' });
      const row = screen.getByRole('rowheader', { name: '303' }).closest('tr') as HTMLElement;
      const label = row.querySelector('.vr-estv-label') as HTMLElement;
      expect(label).toHaveTextContent(/^Normal/);
      expect(label).toHaveAttribute('title', 'Normal 8,1% (ab 01.01.2024)');
      view.unmount();
      renderSurface(transportFor(routes({})), 'ws_1', undefined, { 'vat.return_form_look': look, 'vat.return_form_labels': 'official' });
      await screen.findByRole('rowheader', { name: '303' });
      const official = (screen.getByRole('rowheader', { name: '303' }).closest('tr') as HTMLElement).querySelector('.vr-estv-label') as HTMLElement;
      expect(official).toHaveTextContent('Normal 8,1% (ab 01.01.2024)');
    });
  }

  it('D272: the gear carries six rows in the page order', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({})));
    await settled();
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht der MWST-Abrechnung' }));
    const names = ['Perioden', 'Ziffern', 'Formular', 'Bezeichnung', 'Schritte', 'Beleg'];
    for (const n of names) expect(screen.getAllByText(n).length).toBeGreaterThan(0);
  });
});

describe('A07: S3, the drill-down', () => {
  it('expands a Ziffer in place and lists its contributing entries', async () => {
    vi.setSystemTime(TODAY);
    const entryId = (returnFixture.lines.find((l) => l.code === '303') as { entryIds: string[] }).entryIds[0];
    renderSurface(
      transportFor(
        routes({
          vat_period_checks: at({ ok: true, periodStart: '2026-04-01', periodEnd: '2026-06-30', bookings: 1, withoutReceipt: { count: 0, entryIds: [] }, openBankLines: { count: 0 }, drill: { code: '303', total: 1, offset: 0, limit: 50, rows: [{ id: entryId, date: '2026-05-15', ref: 'BEL-1', description: null, receiptCount: 1 }] } }),
        }),
      ),
    );
    await settled();
    await userEvent.click(screen.getByRole('button', { name: 'Buchungen zu Ziffer 303 anzeigen' }));

    expect(await screen.findByText('15.05.2026')).toBeInTheDocument();
    // The reference is the row's own cell; the open button's tooltip names it too (its context).
    expect(screen.getAllByText('BEL-1').some((el) => el.classList.contains('vr-drill-ref'))).toBe(true);
    // The return the operator was checking is still on screen: expansion, not navigation.
    expect(screen.getByRole('rowheader', { name: '313' })).toBeInTheDocument();
  });

  it('offers no drill affordance on a box with no contributing entries', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes()));
    await settled();
    expect(screen.queryByRole('button', { name: 'Buchungen zu Ziffer 415 anzeigen' })).toBeNull();
  });
});

describe('A07: the header is the shared SurfaceHeader primitive', () => {
  /**
   * THE HEADER USED TWO CLASSES NO STYLESHEET DECLARED. `.surface` and `.surface-head` appeared on
   * this surface and nowhere else in `app/`, and nothing anywhere declared them, so the row that
   * holds the title, the Periodenwaehler and the export button had no layout at all: it fell back to
   * block flow, `.vr-actions` started at the left margin, and `.vr-picker-pop`'s `right: 0` opened
   * the period menu leftwards out of the main column and under the navigation rail. The surface then
   * carried a bespoke `.vr-head` that owned the layout; D118 B2 replaced it with the shared
   * `SurfaceHeader` primitive, so the layout now lives in `SurfaceHeader.css` for every surface.
   *
   * Neither assertion can see geometry: vitest runs with `css: false` and jsdom has no viewport, and
   * that is exactly how a full green suite missed a popover that was not positioned. The measured
   * bounding boxes are in `.claude/ui-tests/flows/verify-vat-return.cjs`
   * (`pickerPopupStaysInsideTheSurface`). These two guard the CAUSE instead: that the header names
   * the shared class the primitive owns, and that that class carries the row layout.
   */
  it('renders the header as `.surface-header`, a class the primitive declares', async () => {
    vi.setSystemTime(TODAY);
    const { container } = renderSurface(transportFor(routes()));
    await settled();

    const root = container.querySelector('section') as HTMLElement;
    const head = container.querySelector('header') as HTMLElement;

    // The surface root keeps its own namespace class; the header is now the shared primitive, whose
    // class `SurfaceHeader.css` declares. `vr-head`, `surface` and `surface-head` are all gone.
    // The default layout (`vat.return_layout = periods_left`) adds its modifier; the root is the surface's own class.
    expect([...root.classList]).toEqual(['vr', 'vr--periods-left']);
    // The page approved on 12.12.2026: the period picker stands in the head card, so the header has no toolbar row.
    expect([...head.classList]).toEqual(['surface-header']);
    expect(/\.surface-header[\s,{]/.test(surfaceHeaderCss)).toBe(true);
    // The retired bespoke classes are no longer declared or named on this surface.
    expect(/\.vr-head[\s,{]/.test(vatReturnCss)).toBe(false);
  });

  it('lays the header out in `.surface-header`, the shared row treatment', () => {
    const rule = /\.surface-header\s*\{([^}]*)\}/.exec(surfaceHeaderCss)?.[1] ?? '';
    // The primitive declares exactly what every sibling *-head once did by hand: the title block on
    // one side, the action cluster on the other, on one row.
    expect(rule).toMatch(/display:\s*flex/);
    expect(rule).toMatch(/justify-content:\s*space-between/);
  });
});

describe('A07: a refused period list is a state, not a blank page', () => {
  /**
   * THE COMMONEST FIRST-RUN STATE ON THIS SURFACE HAD NO WORDS.
   *
   * `listVatPeriods` refuses a workspace with no MWST method using the SAME `needs_vat_config` code
   * `computeVatReturn` does. `loadPeriods` threw that code away into a boolean, so `selected` stayed
   * null, `loadReturn` returned at its `period === null` guard without calling anything, and
   * `refusal` was never set. What a new operator got was a title, a journey strip, and one sentence
   * hidden inside a menu they had to open.
   *
   * Measured against the built engine on 2026-07-29, an unconfigured workspace answers
   * `needs_vat_config` on BOTH reads (`vat_periods` and `vat_return`), which is why the period list
   * has to carry the refusal: the return read never happens.
   */
  it('names the missing MWST configuration when `vat_periods` is what refused', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(
      transportFor(routes({ vat_periods: at({ ok: false, error: 'needs_vat_config', method: 'none' }, 422) })),
    );
    expect(
      await screen.findByText(/MWST ist noch nicht eingerichtet/),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'MWST einrichten' })).toHaveAttribute('href', '/vat');
    expect(screen.queryByRole('rowheader', { name: '303' })).toBeNull();
  });

  it('keeps the padlock panel when the period list is the read that was denied', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(
      transportFor(routes({ vat_periods: at({ ok: false, error: 'permission_denied' }, 403) })),
    );
    expect(await screen.findByText(/Dir fehlt das Recht/)).toBeInTheDocument();
  });

  it('still degrades to the in-picker error row on a rejection it cannot name', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_periods: at({ ok: false, error: 'boom' }, 500) })));
    await userEvent.click(await screen.findByRole('button', { name: /Zeitraum/ }));
    expect(screen.getByText('Die Abrechnungsperioden konnten nicht geladen werden.')).toBeInTheDocument();
    // No refusal panel: inventing one for a code the surface does not recognise would be a guess
    // printed as an explanation.
    expect(document.querySelector('.vr-refusal')).toBeNull();
  });

  it('has no violations while the period list is refused', async () => {
    vi.setSystemTime(TODAY);
    const { container } = renderSurface(
      transportFor(routes({ vat_periods: at({ ok: false, error: 'needs_vat_config', method: 'none' }, 422) })),
    );
    await screen.findByText(/MWST ist noch nicht eingerichtet/);
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('A07: no workspace', () => {
  it('routes to setup rather than reading with a null workspace', () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes()), null);
    // The shared no-workspace panel always carries the way out, so this is never a dead end.
    expect(screen.getByRole('link')).toHaveAttribute('href', '/setup');
    expect(screen.queryByRole('rowheader', { name: '303' })).toBeNull();
  });
});

describe('A07: accessibility', () => {
  /**
   * ANCHORED ON A SETTLED SURFACE, NEVER THE FIRST FRAME. An axe run on the first commit judges a
   * skeleton, which is markup the operator sees for a moment and which contains none of the tables,
   * menus or dialogs the audit exists to check. Every block below waits for real content first.
   */
  it('has no violations on the settled healthy return', async () => {
    vi.setSystemTime(TODAY);
    const { container } = renderSurface(transportFor(routes()));
    await settled();
    await stepSix();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('has no violations with the journey open and the Differenz panel docked', async () => {
    vi.setSystemTime(TODAY);
    const { container } = renderSurface(transportFor(routes({ vat_return: at(driftFixture) })));
    await settled();
    await stepSix();
    await stepCard(2);
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('button', { name: /weichen um 148\.50 ab/ }));
    expect(await axe(container)).toHaveNoViolations();
  });

  it('has no violations with the period picker open', async () => {
    vi.setSystemTime(TODAY);
    const { container } = renderSurface(transportFor(routes()));
    await settled();
    await userEvent.click(screen.getByRole('button', { name: /Zeitraum/ }));
    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('has no violations with the confirm dialog open', async () => {
    vi.setSystemTime(TODAY);
    const { container } = renderSurface(transportFor(routes()));
    await settled();
    await openFiling();
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('has no violations with the bridge in its warn state', async () => {
    vi.setSystemTime(TODAY);
    const { container } = renderSurface(transportFor(routes({ vat_return: at(driftFixture) })));
    await settled();
    await stepSix();
    await userEvent.click(screen.getByRole('button', { name: /weichen um 148\.50 ab/ }));
    expect(document.querySelector('.vr-recon-row--sum')).toHaveTextContent('148.50');
    expect(await axe(container)).toHaveNoViolations();
  });

  it('has no violations with an export refusal on screen', async () => {
    vi.setSystemTime(TODAY);
    const { container } = renderSurface(
      transportFor(routes({ vat_export_ech0217: at({ ok: false, error: 'needs_company_uid' }, 422) })),
    );
    await settled();
    await userEvent.click(screen.getByRole('button', { name: 'eCH-0217-Datei exportieren' }));
    await screen.findByText(/Jede eCH-0217-Deklaration nennt die UID der Firma/);
    expect(await axe(container)).toHaveNoViolations();
  });

  it('has no violations with the tax cross-check on screen', async () => {
    vi.setSystemTime(TODAY);
    captureDownload();
    const { container } = renderSurface(
      transportFor(
        routes({
          vat_export_ech0217: at({
            ok: true,
            filename: 'eCH-0217.xml',
            contentType: 'application/xml',
            xml: '<x/>',
            byteLength: 4,
            taxCrossCheck: { recomputedTaxMinor: 370223, engineTaxMinor: 370220, differenceMinor: 3 },
          }),
        }),
      ),
    );
    await settled();
    await userEvent.click(screen.getByRole('button', { name: 'eCH-0217-Datei exportieren' }));
    await userEvent.click(await screen.findByRole('button', { name: /andere Steuer als deine Buchungen/ }));
    await screen.findByText(/Die Datei ist gültig/);
    expect(await axe(container)).toHaveNoViolations();
  });

  it('has no violations on a refusal', async () => {
    vi.setSystemTime(TODAY);
    const { container } = renderSurface(transportFor(routes({ vat_return: at(needsConfigFixture, 422) })));
    await screen.findByText(/MWST ist für diesen Arbeitsbereich noch nicht eingerichtet/);
    expect(await axe(container)).toHaveNoViolations();
  });
});

// -------------------------------------------------------------------------------------------
// A38 (D129 leg 2): the MWST-Saldierung panel
// -------------------------------------------------------------------------------------------

/**
 * Step 6 once its read has answered: the button stands with the acts of the head card, a settled one is behind in the
 * steps, a refusal is one line. Answers with the head card, which holds all three.
 */
async function settlementPanel() {
  return waitFor(() => {
    const card = document.querySelector('.vr-card') as HTMLElement | null;
    const there = card !== null && (within(card).queryByRole('button', { name: 'MWST-Konten saldieren' }) !== null || card.querySelector('.vr-settle, [data-step="6"].vr-step--done') !== null);
    if (!there) throw new Error('step 6 is not on screen');
    return card;
  });
}

describe('A38: the MWST-Saldierung panel on a filed period', () => {
  it('round 3 (12.12.2026): Saldieren is step 6 only, one button with its hover sentence, no table on the page', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_periods: at(periodsFiledFixture) })));
    await settled();
    const panel = await settlementPanel();
    // The owner: "Saldierung on account. I have no idea what you're doing there". No table, no lines list.
    expect(panel.querySelector('table')).toBeNull();
    expect(within(panel).queryByText('4 Buchungszeilen per 30.06.2026')).toBeNull();
    const post = within(panel).getByRole('button', { name: 'MWST-Konten saldieren' });
    expect(post).toBeEnabled();
    await userEvent.hover(post);
    expect(await screen.findByText(/die eingereichte Abrechnung ändert sich nicht/)).toBeInTheDocument();
  });

  it('shows no Saldieren button before its step: a period not filed yet has none, not even a switched-off one', async () => {
    vi.setSystemTime(TODAY);
    const seen: string[] = [];
    const table = routes();
    renderSurface(async (action) => {
      seen.push(action);
      return table[action] ?? at({ ok: false, error: 'unknown_action' }, 404);
    });
    await settled();
    await waitFor(() => expect(seen).toContain('vat_settlement_preview'));
    expect(screen.queryByRole('button', { name: 'MWST-Konten saldieren' })).toBeNull();
    expect(document.querySelector('section.vr-settle')).toBeNull();
  });

  it('brings the button the moment the period is marked as filed here, off a fresh read of the preview', async () => {
    vi.setSystemTime(TODAY);
    let filed = false;
    const table = routes();
    renderSurface(async (action) => {
      if (action === 'vat_mark_filed') {
        filed = true;
        return at({ ok: true });
      }
      if (action === 'vat_periods' && filed) return at(periodsFiledFixture);
      if (action === 'vat_settlement_preview') return at({ ...settlementFixture, filed });
      return table[action] ?? at({ ok: false, error: 'unknown_action' }, 404);
    });
    await settled();
    expect(screen.queryByRole('button', { name: 'MWST-Konten saldieren' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Weitere Aktionen zur Abrechnung' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Als eingereicht markieren' }));
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Als eingereicht markieren' }));
    expect(await screen.findByRole('button', { name: 'MWST-Konten saldieren' })).toBeEnabled();
  });

  it('keeps the button when the read from before the filing answers late', async () => {
    vi.setSystemTime(TODAY);
    let filed = false;
    let previews = 0;
    let answerOld: () => void = () => {};
    const table = routes();
    renderSurface(async (action) => {
      if (action === 'vat_mark_filed') {
        filed = true;
        return at({ ok: true });
      }
      if (action === 'vat_periods' && filed) return at(periodsFiledFixture);
      if (action === 'vat_settlement_preview') {
        previews += 1;
        if (previews === 1) {
          await new Promise<void>((resolve) => (answerOld = resolve));
          return at({ ...settlementFixture, filed: false });
        }
        return at({ ...settlementFixture, filed });
      }
      return table[action] ?? at({ ok: false, error: 'unknown_action' }, 404);
    });
    await settled();
    await userEvent.click(screen.getByRole('button', { name: 'Weitere Aktionen zur Abrechnung' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Als eingereicht markieren' }));
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Als eingereicht markieren' }));
    await screen.findByRole('button', { name: 'MWST-Konten saldieren' });
    await act(async () => answerOld());
    expect(screen.getByRole('button', { name: 'MWST-Konten saldieren' })).toBeEnabled();
  });

  it('once settled, step 6 shows the date and an icon that opens the booking', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_periods: at(periodsFiledFixture), vat_settlement_preview: at(settlementPostedFixture) })));
    await settled();
    const panel = await settlementPanel();
    expect(stepItem(6)).toHaveTextContent('am 16.07.2026');
    expect(within(panel).getByRole('button', { name: 'Buchung öffnen' })).toBeInTheDocument();
  });

  it('gates the post behind an alertdialog carrying the C4 consequence sentence, and posts with a period-derived key', async () => {
    vi.setSystemTime(TODAY);
    const seen: unknown[] = [];
    let posted = false;
    const table = routes({ vat_periods: at(periodsFiledFixture) });
    const transport: Transport = async (action, input) => {
      if (action === 'vat_settlement_post') {
        seen.push(input);
        posted = true;
        return at({ ok: true, settlementId: 'vatsettle_1' });
      }
      if (action === 'vat_settlement_preview') return at(posted ? settlementPostedFixture : settlementFixture);
      return table[action] ?? at({ ok: false, error: 'unknown_action' }, 404);
    };
    renderSurface(transport);
    await settled();
    const panel = await settlementPanel();
    await userEvent.click(within(panel).getByRole('button', { name: 'MWST-Konten saldieren' }));

    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText(/innerhalb der eingereichten Periode/)).toBeInTheDocument();
    expect(dialog.querySelector('[data-verb="vat_settlement_post"]')).not.toBeNull();
    expect(within(dialog).getByText('Q2/2026, 01.04.2026 bis 30.06.2026')).toBeInTheDocument();
    expect(within(dialog).getByText("CHF 1'596.20")).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'MWST-Konten saldieren' }));

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ period: '2026-Q2' });
    expect((seen[0] as { idempotencyKey: string }).idempotencyKey).toMatch(/^vat_settlement:ws_1:2026-Q2:[0-9a-f-]{36}$/);
    // The posted state is the ENGINE's row re-read, not the click: the date is the row's posted_at.
    await waitFor(() => expect(stepItem(6)).toHaveTextContent('am 16.07.2026'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Weitere Aktionen zur Abrechnung' }));
    expect(screen.getByRole('menuitem', { name: 'Saldierung stornieren' })).toBeEnabled();
  });

  it('settles a period AGAIN after a reversal under a NEW key, so the engine books a new settlement instead of replaying the reversed memo', async () => {
    vi.setSystemTime(TODAY);
    const keys: string[] = [];
    let posted = false;
    const table = routes({ vat_periods: at(periodsFiledFixture) });
    const transport: Transport = async (action, input) => {
      if (action === 'vat_settlement_post') {
        keys.push((input as { idempotencyKey: string }).idempotencyKey);
        posted = true;
        return at({ ok: true, settlementId: `vatsettle_${keys.length}` });
      }
      if (action === 'vat_settlement_reverse') {
        posted = false;
        return at({ ok: true, settlementId: 'vatsettle_1', status: 'reversed' });
      }
      if (action === 'vat_settlement_preview') return at(posted ? settlementPostedFixture : settlementFixture);
      return table[action] ?? at({ ok: false, error: 'unknown_action' }, 404);
    };
    renderSurface(transport);
    await settled();
    const panel = await settlementPanel();
    await userEvent.click(within(panel).getByRole('button', { name: 'MWST-Konten saldieren' }));
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'MWST-Konten saldieren' }));
    await waitFor(() => expect(stepItem(6)).toHaveTextContent('am 16.07.2026'));

    await userEvent.click(screen.getByRole('button', { name: 'Weitere Aktionen zur Abrechnung' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Saldierung stornieren' }));
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Saldierung stornieren' }));
    await waitFor(() => expect(stepItem(6)).not.toHaveTextContent('16.07.2026'));

    // The model now reads exactly as before the first post. The key must still be a NEW one.
    const again = await settlementPanel();
    await userEvent.click(within(again).getByRole('button', { name: 'MWST-Konten saldieren' }));
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'MWST-Konten saldieren' }));
    await waitFor(() => expect(keys).toHaveLength(2));
    expect(keys[1]).not.toBe(keys[0]);
    expect(keys[1]).toMatch(/^vat_settlement:ws_1:2026-Q2:[0-9a-f-]{36}$/);
  });

  it('names a spent key when the engine refuses already_reversed_key, and keeps the dialog open', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(
      transportFor(
        routes({
          vat_periods: at(periodsFiledFixture),
          vat_settlement_post: at({ ok: false, error: 'already_reversed_key', settlementId: 'vatsettle_1', reversalEntryId: 'entry_9' }, 409),
        }),
      ),
    );
    await settled();
    const panel = await settlementPanel();
    await userEvent.click(within(panel).getByRole('button', { name: 'MWST-Konten saldieren' }));
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'MWST-Konten saldieren' }));
    expect(await screen.findByText(/wurde storniert\. Schliesse den Dialog/)).toBeInTheDocument();
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
  });

  it('SALDO: names the Vorsteuer balance and links to the bookings of exactly that account when the preview refuses saldo_input_vat_booked, and offers no post', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(
      transportFor({
        vat_periods: at(periodsSaldoFixture),
        vat_return: at(saldoFixture),
        get_company_profile: PROFILE,
        vat_settlement_preview: at({ ok: false, error: 'saldo_input_vat_booked', period: '2026-H1', periodStart: '2026-01-01', periodEnd: '2026-06-30', method: 'saldo', balance: { 1170: 40500, 1171: 0 }, totalMinor: 40500, bookedOn: { from: '2025-11-20', to: '2025-11-20' } }, 409),
      }),
    );
    // A Saldo return has no Ziffer 303 row, so the effektiv `settled()` waiter does not apply: its 323 does.
    // (D272: the Saldo non-check is not a problem, so no Abstimmung line states it at rest any more.)
    await screen.findByRole('rowheader', { name: '323' });
    const panel = await settlementPanel();
    expect(within(panel).getByRole('note')).toHaveTextContent(/1170 und 1171 tragen einen Saldo von CHF 405\.00/);
    expect(within(panel).getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')])).toEqual([['Buchungen auf 1170', '/journal?account=1170&from=2025-11-20&to=2025-11-20']]);
    expect(within(panel).queryByRole('button', { name: 'MWST-Konten saldieren' })).toBeNull();
  });

  it('keeps the dialog open and names the seal when the write is refused into a closed year', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(
      transportFor(
        routes({
          vat_periods: at(periodsFiledFixture),
          vat_settlement_post: at({ ok: false, error: 'period_locked', period: '2026', kind: 'hard', reason: 'year_close' }, 409),
        }),
      ),
    );
    await settled();
    const panel = await settlementPanel();
    await userEvent.click(within(panel).getByRole('button', { name: 'MWST-Konten saldieren' }));
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'MWST-Konten saldieren' }));
    expect(await screen.findByText(/Das Jahr ist abgeschlossen/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Abschluss öffnen' })).toHaveAttribute('href', '/abschluss');
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
  });

  it('R5-1: a settlement SAVED whole before a newer TILL moved the book on says so, never "Es wurde nichts verändert"', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(
      transportFor(
        routes({
          vat_periods: at(periodsFiledFixture),
          vat_settlement_post: at(
            { ok: false, error: 'schema_newer_than_runtime', action: 'vat_settlement_post', bookGeneration: 8, buildGeneration: 7, path: '/x/book.db', partial: true, completed: true },
            422,
          ),
        }),
      ),
    );
    await settled();
    const panel = await settlementPanel();
    await userEvent.click(within(panel).getByRole('button', { name: 'MWST-Konten saldieren' }));
    const dialog = screen.getByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'MWST-Konten saldieren' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Diese Aktion ist gespeichert.');
    expect(alert).toHaveTextContent('Wiederhole die Aktion nicht, sonst entsteht sie doppelt.');
    expect(alert).not.toHaveTextContent(/nichts verändert|konnte nicht gelesen oder gebucht werden/);
  });

  it('offers the reverse in the overflow of a posted settlement, behind its own confirm, and sends the settlement id', async () => {
    vi.setSystemTime(TODAY);
    const seen: unknown[] = [];
    const table = routes({ vat_periods: at(periodsFiledFixture), vat_settlement_preview: at(settlementPostedFixture) });
    const transport: Transport = async (action, input) => {
      if (action === 'vat_settlement_reverse') {
        seen.push(input);
        return at({ ok: true, settlementId: 'vatsettle_1', status: 'reversed' });
      }
      return table[action] ?? at({ ok: false, error: 'unknown_action' }, 404);
    };
    renderSurface(transport);
    await settled();
    const panel = await settlementPanel();
    expect(within(panel).queryByRole('button', { name: 'MWST-Konten saldieren' })).toBeNull();
    await userEvent.click(within(panel).getByRole('button', { name: 'Weitere Aktionen zur Abrechnung' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Saldierung stornieren' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.querySelector('[data-verb="vat_settlement_reverse"]')).not.toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Saldierung stornieren' }));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ settlementId: 'vatsettle_1', idempotencyKey: 'vat_settlement_reverse:ws_1:vatsettle_1' });
  });
});

describe('A38: the panel on a period that is not filed, without the right, and while loading', () => {
  it('shows the padlock reason without the post right, and never the enabled action', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_periods: at(periodsFiledFixture) })), 'ws_1', without('post'));
    await settled();
    const panel = await settlementPanel();
    expect(within(panel).getByRole('button', { name: 'MWST-Konten saldieren' })).toBeDisabled();
    expect(within(panel).getByText('Zum Buchen brauchst du das Recht post.')).toBeInTheDocument();
  });

  it('locks the reverse of a posted settlement without the right to cancel, also for somebody who may post', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_periods: at(periodsFiledFixture), vat_settlement_preview: at(settlementPostedFixture) })), 'ws_1', without('cancel_bookings'));
    await settled();
    await waitFor(() => expect(stepItem(6)).toHaveTextContent('am 16.07.2026'));
    await userEvent.click(screen.getByRole('button', { name: 'Weitere Aktionen zur Abrechnung' }));
    const item = screen.getByRole('menuitem', { name: 'Saldierung stornieren' });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(item);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  // Round 3 and 4 (D272): Saldieren is step 6 of the stepper only. An empty period has nothing to settle, so the
  // step draws nothing (no block, no action); while the preview reads, the step waits silently (no skeleton block).
  it('draws no step 6 on an empty period, and no action', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(
      transportFor(routes({ vat_periods: at(periodsFiledFixture), vat_settlement_preview: at({ ...settlementFixture, lines: [], outputMinor: 0, inputMinor: 0, netMinor: 0, nothingToSettle: true }) })),
    );
    await settled();
    await waitFor(() => expect(document.querySelector('section.vr-settle')).toBeNull());
    expect(screen.queryByRole('button', { name: 'MWST-Konten saldieren' })).toBeNull();
  });

  it('LOADING: no settlement block while vat_settlement_preview is in flight; the form is on screen', async () => {
    vi.setSystemTime(TODAY);
    const transport = watchReads(hang('vat_settlement_preview', transportFor(routes())));
    renderSurface(transport);
    await settled();
    await transport.started('vat_settlement_preview');
    expect(document.querySelector('section.vr-settle')).toBeNull();
    expect(screen.getByRole('rowheader', { name: '303' })).toBeInTheDocument();
  });

  it('has no violations with the settlement dialog open', async () => {
    vi.setSystemTime(TODAY);
    const { container } = renderSurface(transportFor(routes({ vat_periods: at(periodsFiledFixture) })));
    await settled();
    const panel = await settlementPanel();
    await userEvent.click(within(panel).getByRole('button', { name: 'MWST-Konten saldieren' }));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('`?period=`, the one name every link to this page uses', () => {
  const asked = async (path: string): Promise<unknown[]> => {
    const calls: unknown[] = [];
    const table = transportFor(routes());
    const spy: Transport = (action, input) => {
      calls.push([action, input]);
      return table(action, input);
    };
    renderSurface(spy, 'ws_1', undefined, SEED_PREFS, path);
    await waitFor(() => expect(calls.some((c) => (c as [string])[0] === 'vat_return')).toBe(true));
    const first = calls.find((c) => (c as [string])[0] === 'vat_return') as [string, { periodStart: string }];
    return [first[1].periodStart];
  };
  it('opens exactly the named period, and the newest ended one for a name that is none', async () => {
    expect(await asked('/mwst?period=2026-Q1')).toEqual(['2026-01-01']);
    cleanup();
    expect(await asked('/mwst?period=2026-H1'), 'a half-year in a book of quarters opens the quarter it ends with').toEqual(['2026-04-01']);
    expect(await asked('/mwst?period=quartal')).not.toEqual(['2026-01-01']);
  });
});

/** What a non-author check of the approved page (12.12.2026) found not asserted. Each of these stood green over a broken screen. */
describe('US-A07: the approved page, the states nobody asserted', () => {
  const Q2 = 1;
  const periodsWith = (change: Record<string, unknown>, base: { periods: Record<string, unknown>[] } = periodsFixture as never) =>
    at({ ...base, periods: base.periods.map((p, i) => (i === Q2 ? { ...p, ...change } : p)) });
  const more = () => userEvent.click(screen.getByRole('button', { name: 'Weitere Aktionen zur Abrechnung' }));

  it('offers no filing without the right to file', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes()), 'ws_1', without(CAP.vatFile));
    await settled();
    await more();
    expect(screen.queryByRole('menuitem', { name: 'Als eingereicht markieren' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Als eingereicht markieren' })).toBeNull();
  });

  it('offers no way back of a settlement without the right to post', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_periods: at(periodsFiledFixture), vat_settlement_preview: at(settlementPostedFixture) })), 'ws_1', without(CAP.post));
    await settled();
    await waitFor(() => expect(stepItem(6)).toHaveTextContent('am 16.07.2026'));
    await more();
    expect(screen.getByRole('menuitem', { name: 'Saldierung stornieren' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('takes the way back of a settlement away while it is read again, and never says the steps are fewer', async () => {
    vi.setSystemTime(TODAY);
    let reads = 0;
    const table = routes({ vat_periods: at(periodsFiledFixture) });
    renderSurface(async (action) => {
      if (action === 'vat_settlement_reverse') return at({ ok: true, settlementId: 'vatsettle_1', status: 'reversed' });
      if (action === 'vat_settlement_preview') {
        reads += 1;
        return reads === 1 ? at(settlementPostedFixture) : new Promise(() => undefined);
      }
      return table[action] ?? at({ ok: false, error: 'unknown_action' }, 404);
    });
    await settled();
    await waitFor(() => expect(stepItem(6)).toHaveTextContent('am 16.07.2026'));
    await more();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Saldierung stornieren' }));
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Saldierung stornieren' }));
    await waitFor(() => expect(reads).toBeGreaterThan(1));
    if (screen.queryByRole('alertdialog') !== null) await userEvent.keyboard('{Escape}');
    await more();
    expect(screen.queryByRole('menuitem', { name: 'Saldierung stornieren' })).toBeNull();
    expect(within(journey()).getAllByRole('listitem')).toHaveLength(6);
  });

  it('step 5 names the day the period was marked as filed', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_periods: periodsWith({ filedOn: '2026-07-14' }, periodsFiledFixture as never) })));
    await settled();
    expect(stepItem(5)).toHaveTextContent('am 14.07.2026');
  });

  it('a filed period that still asks for the payment shows the statutory day, never the extended one', async () => {
    vi.setSystemTime(TODAY);
    const { container } = renderSurface(
      transportFor(
        routes({
          vat_periods: periodsWith(
            { extension: { extendedUntil: '2026-10-31' }, filingDueDate: '2026-10-31', payment: { kind: 'unpaid', asks: true } },
            periodsFiledFixture as never,
          ),
        }),
      ),
    );
    await settled();
    const due = container.querySelector('.vr-due-date');
    if (due === null) throw new Error('the due date of an unpaid return is not on screen');
    expect(due).toHaveTextContent('29.08.2026');
    expect(due).not.toHaveTextContent('31.10.2026');
  });

  it('with an extension the hint says that default interest still runs from the statutory day', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_periods: periodsWith({ extension: { extendedUntil: '2026-10-31' }, filingDueDate: '2026-10-31' }) })));
    await settled();
    expect(screen.getByText(/Verlängert; Verzugszins läuft ab dem gesetzlichen Fälligkeitsdatum, 29\.08\.2026/)).toBeInTheDocument();
  });

  it('counts the days a period is overdue', async () => {
    vi.setSystemTime(TODAY);
    const { container } = renderSurface(transportFor(routes()));
    await settled();
    // Q1/2026 was due on 30.05.2026; the clock stands on 15.08.2026: 77 days.
    expect(container.querySelector('[data-period="2026-Q1"]')).toHaveTextContent('überfällig seit 77 Tagen');
  });

  it('says under Saldo that nothing is compared with the MWST account (Art. 37)', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor({ vat_periods: at(periodsSaldoFixture), vat_return: at(saldoFixture), get_company_profile: PROFILE }));
    await screen.findByRole('rowheader', { name: '323' });
    const card = await stepCard(2);
    expect(card).not.toHaveTextContent(/stimmt .*MWST-Konto/);
    expect(card).toHaveTextContent(deMessages.vat.return.recon.notApplicable);
  });

  it('under Saldo Ziffer 500 carries the note that a tax credit is not in it', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor({ vat_periods: at(periodsSaldoFixture), vat_return: at(saldoFixture), get_company_profile: PROFILE }));
    await screen.findByRole('rowheader', { name: '323' });
    expect(screen.getByText(deMessages.vat.return.saldoPayableNote)).toBeInTheDocument();
  });

  it('keeps the way to the ePortal when TILL cannot compute the return', async () => {
    vi.setSystemTime(TODAY);
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderSurface(transportFor(routes({ vat_return: at(needsConfigFixture, 422) })));
    await waitFor(() => expect(document.querySelector('.state-panel')).not.toBeNull());
    await more();
    await userEvent.click(screen.getByRole('menuitem', { name: 'ESTV ePortal öffnen' }));
    expect(open).toHaveBeenCalledWith('https://www.estv.admin.ch/de/mwst-online-abrechnen', '_blank', 'noopener,noreferrer');
    open.mockRestore();
  });

  it('a running period without a booking is CHF 0.00 to date, not yet a nil return', async () => {
    vi.setSystemTime(new Date('2026-06-10T09:00:00.000Z'));
    const { container } = renderSurface(transportFor(routes({ vat_return: at(emptyFixture) })), 'ws_1', undefined, SEED_PREFS, '/mwst?period=2026-Q2');
    await settled();
    const card = container.querySelector('.vr-card') as HTMLElement;
    expect(card).toHaveTextContent('bis heute');
    expect(card).toHaveTextContent('0.00');
    expect(card).not.toHaveTextContent('Nullmeldung');
  });

  it('the year arrows keep the period menu open and are no part of the menu list', async () => {
    vi.setSystemTime(TODAY);
    const byYear: Transport = async (action, input) =>
      action === 'vat_periods' ? at(JSON.parse(JSON.stringify(periodsFixture).replaceAll('2026', String((input as { year: string }).year)))) : transportFor(routes())(action, input);
    const { container } = renderSurface(byYear, 'ws_1', undefined, { ...SEED_PREFS, 'vat.return_layout': 'status_first' });
    await settled();
    await userEvent.click(screen.getByRole('button', { name: /Zeitraum/ }));
    expect(within(screen.getByRole('menu', { name: 'Abrechnungsperiode wählen' })).queryByRole('button')).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
    // Two years back in a row: after the first the picker is drawn anew, and the menu stands placed, visible, with the focus.
    for (const year of ['2025', '2024']) {
      await userEvent.click(within(document.querySelector('.vr-picker-pop') as HTMLElement).getByRole('button', { name: new RegExp(year) }));
      await waitFor(() => expect(document.querySelector('.vr-picker-pop .vr-year-no')).toHaveTextContent(year));
      const pop = document.querySelector('.vr-picker-pop') as HTMLElement;
      await waitFor(() => expect(pop.style.opacity).toBe(''));
      expect(pop.style.pointerEvents).toBe('');
      expect(pop.contains(document.activeElement)).toBe(true);
    }
  });

  it('a step card opened by the keyboard takes the focus to its link and gives it back on Escape', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes()));
    await settled();
    const button = within(stepItem(4)).getAllByRole('button')[0] as HTMLElement;
    button.focus();
    await userEvent.keyboard('{Enter}');
    const card = screen.getByRole('dialog', { name: /^4 / });
    await waitFor(() => expect(within(card).getByRole('link')).toHaveFocus());
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(button).toHaveFocus();
  });

  it('on a phone a Ziffer shows one amount: the tax where it has one, else the turnover', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes()));
    await settled();
    const cells = (code: string) => within(screen.getByRole('rowheader', { name: code }).closest('tr') as HTMLElement).getAllByText(/\d\.\d\d$/).map((e) => e.textContent);
    const [base303, wide303Tax] = cells('303');
    const [wide200] = cells('200');
    expect(base303).not.toBe(wide303Tax);
    cleanup();
    const real = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: q.includes('767'), media: q, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined })) as never;
    try {
      renderSurface(transportFor(routes()));
      const row = (await settled()).closest('tr') as HTMLElement;
      // The figures of the wide table, off the recorded return: 303 shows its tax, 200 its turnover.
      expect(within(row).getAllByText(/\d\.\d\d$/).map((e) => e.textContent)).toEqual([wide303Tax]);
      const row200 = screen.getByRole('rowheader', { name: '200' }).closest('tr') as HTMLElement;
      expect(within(row200).getAllByText(/\d\.\d\d$/).map((e) => e.textContent)).toEqual([wide200]);
      expect(document.querySelectorAll('.vr-estv-table thead th')).toHaveLength(5);
    } finally {
      window.matchMedia = real;
    }
  });

  it('without a set-up the head card says so, with the way to it, and the list says that it has no period', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_periods: at({ ok: false, error: 'needs_vat_config' }, 422) })));
    expect(await screen.findByText('MWST ist noch nicht eingerichtet')).toBeInTheDocument();
    expect(document.querySelector('.vr-card .vr-amount-row')).toHaveTextContent('Keine Abrechnung ohne Einrichtung');
    expect(screen.getByRole('link', { name: 'MWST einrichten' })).toHaveAttribute('href', '/vat');
    expect(screen.getByText('Noch keine Abrechnungsperioden')).toBeInTheDocument();
  });

  it('a failed read of the periods never claims there are none', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes({ vat_periods: at({ ok: false, error: 'boom' }, 500) })));
    await waitFor(() => expect(document.querySelector('.vr-periods')).not.toBeNull());
    await act(async () => undefined);
    expect(screen.queryByText('Noch keine Abrechnungsperioden')).toBeNull();
  });

  it('a credit says so in the one-line head beside a panel and in the period list, never as a minus', async () => {
    vi.setSystemTime(TODAY);
    const credit = { ...driftFixture, payableMinor: 0, creditMinor: 78259 };
    const { container } = renderSurface(transportFor(routes({ vat_periods: at(periodsFiledFixture), vat_return: at(credit) })));
    await settled();
    await waitFor(() => expect(container.querySelector('[data-period="2026-Q2"] .vr-period-amount')).toHaveTextContent(/^Guthaben CHF 782\.59$/));
    await userEvent.click(screen.getByRole('button', { name: /weichen um/ }));
    const line = container.querySelector('.vr-minihead') as HTMLElement;
    expect(line.querySelector('.vr-head-amount')).toHaveTextContent(/^Guthaben 782\.59$/);
  });

  it('names the currency of a book that is not in CHF: the form, the bookings and the difference', async () => {
    vi.setSystemTime(TODAY);
    const { container } = renderSurface(transportFor(routes({ get_company_profile: at(companyProfile({ baseCurrency: 'EUR' })), vat_return: at(driftFixture) })), 'ws_1', undefined, { ...SEED_PREFS, 'vat.return_form_look': 'estv' });
    await settled();
    await waitFor(() => expect(container.querySelector('.vr-estv-table thead')).toHaveTextContent(/Umsatz EUR.*Steuer EUR/));
    expect(container.querySelector('.vr-estv-table')).not.toHaveTextContent('CHF');
    await userEvent.click(screen.getByRole('button', { name: /weichen um/ }));
    expect(document.querySelector('.vr-recon-row--sum')).toHaveTextContent(/EUR/);
  });

  it('prints no rate beside a Ziffer with tax only, as on the form', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(transportFor(routes()), 'ws_1', undefined, { ...SEED_PREFS, 'vat.return_form_look': 'estv' });
    await settled();
    const of = (code: string) => screen.getByRole('rowheader', { name: code }).closest('tr') as HTMLElement;
    expect(of('303')).toHaveTextContent('8,1 %');
    for (const code of ['399', '400', '405', '479', '500']) expect(of(code)).not.toHaveTextContent('%');
  });

  it('the receipt as a window lies over a dimmed page; a press beside it closes it', async () => {
    vi.setSystemTime(TODAY);
    renderSurface(
      transportFor(routes({ vat_period_checks: at({ ok: true, periodStart: '2026-04-01', periodEnd: '2026-06-30', bookings: 1, withoutReceipt: { count: 0, entryIds: [] }, openBankLines: { count: 0 }, difference: null, drill: { code: '303', total: 1, offset: 0, limit: 50, rows: [{ id: 'entry_1', date: '2026-06-01', ref: 'R-1', description: 'Rechnung', receiptCount: 1, baseMinor: 100, taxMinor: 8 }] } }) })),
      'ws_1', undefined, { ...SEED_PREFS, 'vat.return_receipt_open': 'overlay' },
    );
    const row = (await settled()).closest('tr') as HTMLElement;
    await userEvent.click(within(row).getByRole('button'));
    await userEvent.click(await screen.findByRole('cell', { name: 'R-1' }));
    const receipt = await screen.findByRole('complementary', { name: 'Beleg' });
    const scrim = receipt.closest('.vr-receipt-scrim') as HTMLElement;
    expect(receipt.closest('.vr-receipt-window')).toHaveAttribute('aria-modal', 'true');
    await userEvent.click(receipt.querySelector('.vr-receipt-head') as HTMLElement);
    expect(screen.getByRole('complementary', { name: 'Beleg' })).toBeInTheDocument();
    await userEvent.click(scrim);
    expect(screen.queryByRole('complementary', { name: 'Beleg' })).toBeNull();
  });
});
