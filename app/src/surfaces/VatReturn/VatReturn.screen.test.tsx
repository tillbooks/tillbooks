/**
 * The MWST-Abrechnung screen, round 4 (D272, the owner's go of 12.12.2026): the due date and its interest hint, the
 * extension popover, the problem chips in the head card and where each one ends, the whole Ziffer row, the paged
 * drill, the docked panel beside the form with its one-line head, and the period list with its due dates and
 * amounts. Synthetic by construction: the periods and bookings are invented.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { I18nProvider } from '../../i18n';
import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type Transport, type RestResponse } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { VatReturn } from './VatReturn';

import returnFixture from './vat-return.fixture.json';
import periodsFixture from './vat-periods.fixture.json';
import settlementFixture from './vat-settlement.fixture.json';
import { companyProfile } from './steps.testkit';

type Body = RestResponse['body'];
const at = (payload: unknown, status = 200): RestResponse => ({ status, body: payload as Body });

const TODAY = new Date('2026-09-05T09:00:00.000Z');

const DUE: Record<string, Record<string, unknown>> = {
  '2026-Q1': { statutoryDueDate: '2026-05-31', filingDueDate: '2026-05-31', dueState: null, extension: null, interestFrom: '2026-05-31', filed: true },
  '2026-Q2': { statutoryDueDate: '2026-08-31', filingDueDate: '2026-08-31', dueState: 'overdue', extension: null, interestFrom: '2026-08-31' },
  '2026-Q3': { statutoryDueDate: '2026-11-30', filingDueDate: '2026-11-30', dueState: null, extension: null, interestFrom: '2026-11-30' },
  '2026-Q4': { statutoryDueDate: '2027-02-28', filingDueDate: '2027-02-28', dueState: null, extension: null, interestFrom: '2027-02-28' },
};

function periodsWith(over: Record<string, Record<string, unknown>> = {}) {
  return {
    ...periodsFixture,
    periods: periodsFixture.periods.map((p) => ({ ...p, ...DUE[p.label], ...(over[p.label] ?? {}) })),
  };
}

const ROWS = Array.from({ length: 60 }, (_, i) => ({
  id: `je_${i + 1}`,
  date: `2026-05-${String((i % 28) + 1).padStart(2, '0')}`,
  ref: `BEL-${i + 1}`,
  description: `Beratung ${i + 1}`,
  receiptCount: i % 3 === 0 ? 0 : 1,
}));

interface Seen {
  action: string;
  input: Record<string, unknown>;
}

/** Bookings of the return fixture without a receipt: entry_6 counts in Ziffern 383 and 400, entry_4 in 400 (the fixture's own entryIds). */
const MISSING = ['entry_4', 'entry_6'];
const MISSING_BY_CODE: Record<string, string[]> = { '383': ['entry_6'], '400': ['entry_6', 'entry_4'] };

/** `attached` collects the bookings a receipt was linked to in the test; they leave the missing set at once. */
function transport(seen: Seen[], periods = periodsWith(), clean = false, attached: Set<string> = new Set()): Transport {
  return async (action, input) => {
    const i = (input ?? {}) as Record<string, unknown>;
    seen.push({ action, input: i });
    if (action === 'vat_periods') return at(periods);
    if (action === 'vat_return') return at(returnFixture);
    if (action === 'get_company_profile') return at(companyProfile());
    if (action === 'vat_settlement_preview') return at(settlementFixture);
    if (action === 'vat_period_checks') {
      const only = i.withoutReceiptOnly === true;
      const code = typeof i.code === 'string' ? i.code : '';
      const missing = MISSING.filter((id) => !attached.has(id));
      const pool = only
        ? (MISSING_BY_CODE[code] ?? [])
            .filter((id) => !attached.has(id))
            .map((id) => ({ id, date: `2026-05-0${id.slice(-1)}`, ref: `BEL-${id}`, description: `Material ${id}`, receiptCount: 0 }))
        : ROWS;
      const offset = typeof i.offset === 'number' ? i.offset : 0;
      const limit = typeof i.limit === 'number' ? i.limit : 50;
      return at({
        ok: true,
        periodStart: i.periodStart,
        periodEnd: i.periodEnd,
        bookings: ROWS.length,
        withoutReceipt: clean ? { count: 0, entryIds: [] } : { count: missing.length, entryIds: missing },
        openBankLines: { count: clean ? 0 : 2 },
        drill: typeof i.code === 'string' ? { code: i.code, total: pool.length, offset, limit, rows: pool.slice(offset, offset + limit) } : null,
      });
    }
    if (action === 'vat_due_extend') return at({ ok: true });
    if (action === 'vat_mark_paid') return at({ ok: true, statementId: `vatpaid_${seen.length}`, older: i.older ?? [] });
    if (action === 'files_list_linked') return at({ ok: true, files: [] });
    if (action === 'files_upload') return at({ ok: true, file: { id: 'file_1' } });
    if (action === 'files_link') {
      attached.add(String(i.entityId));
      return at({ ok: true });
    }
    return at({ ok: false, error: 'unknown_action' }, 404);
  };
}

/** These tests are about the head, the checks and the drill in the list look (`vat.return_form_look = list`). */
/** Where the bank chip lands: the URL and the back chevron's state, as the Bank surface would read them. */
function BankProbe() {
  const loc = useLocation();
  return <p data-testid="bank-probe">{`${loc.pathname}${loc.search} ${JSON.stringify(loc.state)}`}</p>;
}

function renderSurface(t: Transport) {
  const prefs = new PrefsStore(null, null, { useCache: false });
  prefs.seed('vat.return_form_look', 'list');
  return render(
    <TillClientProvider client={new TillClient(t)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_1">
          <PrefsProvider store={prefs}>
            <MemoryRouter initialEntries={['/mwst']}>
              <Link to="/mwst?period=2026-Q1">Q1 öffnen</Link>
              <Routes>
                <Route path="/mwst" element={<VatReturn />} />
                <Route path="/bank" element={<BankProbe />} />
                <Route path="/umsatz" element={<BankProbe />} />
              </Routes>
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

async function settled() {
  await screen.findByText('MWST-Abrechnung');
  await waitFor(() => expect(document.querySelector('.vr-card .vr-card-head')).not.toBeNull());
  // The head card renders from the period before the return arrives: the form is the second read.
  await screen.findByRole('rowheader', { name: '303' });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('A07 screen: the due date (r-due-date, r-interest-hint, r-due-extend)', () => {
  it('shows the ESTV date in the head, the warn mark when overdue, and the interest hint names the statutory date', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
    renderSurface(transport([]));
    await settled();
    const head = document.querySelector('.vr-card .vr-card-head') as HTMLElement;
    expect(within(head).getByText(/fällig am 31\.08\.2026/)).toBeInTheDocument();
    expect(head.querySelector('[data-due-state="overdue"]')).not.toBeNull();
    await userEvent.hover(within(head).getByText(/fällig am 31\.08\.2026/));
    expect(await screen.findByText(/Verzugszins läuft ab dem gesetzlichen Fälligkeitsdatum, 31\.08\.2026/)).toBeInTheDocument();
  });

  it('a recorded extension is the date in force in the head; the statutory date and interest stay on hover', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
    const periods = periodsWith({
      '2026-Q2': { filingDueDate: '2026-11-30', dueState: 'extended', extension: { extendedUntil: '2026-11-30', reason: null, by: 'studio', at: '2026-08-20T10:00:00.000Z' } },
    });
    renderSurface(transport([], periods));
    await settled();
    const head = document.querySelector('.vr-card .vr-card-head') as HTMLElement;
    await userEvent.hover(within(head).getByText(/verlängert bis 30\.11\.2026/));
    expect(await screen.findByText(/Verzugszins läuft ab dem gesetzlichen Fälligkeitsdatum, 31\.08\.2026/)).toBeInTheDocument();
  });

  it('the calendar icon opens ONE date field below it with the statutory line; it saves on change, closes, and undoes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
    const seen: Seen[] = [];
    renderSurface(transport(seen));
    await settled();
    const icon = screen.getByRole('button', { name: /Fristerstreckung 2026-Q2/ });
    expect(icon).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(icon);
    const pop = document.querySelector('.vr-due-pop') as HTMLElement;
    expect(within(pop).getAllByRole('textbox')).toHaveLength(1);
    expect(within(pop).getByText('Gesetzlich 31.08.2026')).toBeInTheDocument();
    // No Speichern and no reason field (D204, round 4).
    expect(within(pop).queryByRole('button', { name: 'Speichern' })).toBeNull();
    await userEvent.type(within(pop).getByRole('textbox'), '30.11.2026');
    await userEvent.tab();
    await waitFor(() => expect(seen.some((c) => c.action === 'vat_due_extend' && c.input.extendedUntil === '2026-11-30')).toBe(true));
    expect(seen.find((c) => c.action === 'vat_due_extend')?.input.reason).toBeUndefined();
    await waitFor(() => expect(document.querySelector('.vr-due-pop')).toBeNull());
    // The toast is a status region, found by its words.
    const toast = (await screen.findByText('Verlängert bis 30.11.2026')).closest('[role="status"]') as HTMLElement;
    expect(toast).not.toBeNull();
    await userEvent.click(within(toast).getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(seen.some((c) => c.action === 'vat_due_extend' && c.input.remove === true)).toBe(true));
  });
});

describe('A07 screen: the problem chips and where each one ends (D272)', () => {
  it('a period with nothing wrong has no chip line at all', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
    renderSurface(transport([], periodsWith(), true));
    await settled();
    await waitFor(() => expect(screen.getByRole('rowheader', { name: '303' })).toBeInTheDocument());
    expect(document.querySelector('.vr-chips')).toBeNull();
  });

  it('draws one chip per problem: glyph, count, two words, the sentence as its name', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
    renderSurface(transport([]));
    await settled();
    const miss = await screen.findByRole('button', { name: '2 von 60 Buchungen der Periode ohne Beleg' });
    expect(miss).toHaveTextContent(/2\s*ohne Beleg/);
    expect(screen.getByRole('button', { name: '2 Bankzeilen aus der Periode nicht gebucht' })).toHaveTextContent(/2\s*Bankzeilen offen/);
  });

  it('«ohne Beleg» filters the form to the affected Ziffern and opens the panel on the first one, 1 von 2', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
    const seen: Seen[] = [];
    renderSurface(transport(seen));
    await settled();
    await userEvent.click(await screen.findByRole('button', { name: /Buchungen der Periode ohne Beleg/ }));
    await waitFor(() => expect(seen.some((c) => c.action === 'vat_period_checks' && c.input.withoutReceiptOnly === true && c.input.code === '383')).toBe(true));
    // Only the Ziffern with a booking missing its receipt; never a total, never a Ziffer without one.
    expect(screen.queryByRole('rowheader', { name: '303' })).toBeNull();
    expect(screen.getByRole('rowheader', { name: '383' })).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: '400' })).toBeInTheDocument();
    const panel = await waitFor(() => {
      const el = document.querySelector('.vr-receipt[data-entry="entry_6"]') as HTMLElement | null;
      if (el === null) throw new Error('entry_6 is not open');
      return el;
    });
    expect(within(panel).getByText('1 von 2')).toBeInTheDocument();
    // The chip stays pressed while its filter is on; clicking it again gives the whole form back.
    const chip = screen.getByRole('button', { name: /Buchungen der Periode ohne Beleg/ });
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(chip);
    expect(await screen.findByRole('rowheader', { name: '303' })).toBeInTheDocument();
  });

  it('«Bankzeilen offen» opens the Bank on the period\'s open lines, with a back chevron to this period', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
    renderSurface(transport([]));
    await settled();
    await userEvent.click(await screen.findByRole('button', { name: '2 Bankzeilen aus der Periode nicht gebucht' }));
    const probe = await screen.findByTestId('bank-probe');
    expect(probe.textContent).toContain('/bank?tab=open&from=2026-04-01&to=2026-06-30');
    expect(probe.textContent).toContain('"path":"/mwst?period=2026-Q2"');
    expect(probe.textContent).toContain('"label":"MWST Q2/2026"');
  });

  it('the feed chip opens the Umsatz review on the period, with a back chevron to it; no panel of its own (round 4)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
    const base = transport([]);
    const missing = { system: 'kurswerk', processor: 'zahlfix', eventId: 'kw:sale:1', kind: 'sale', day: '2026-05-03', amountMinor: 5405, netMinor: 5000, vatMinor: 405, reason: 'missing', figure: 0, entries: [], pullId: null };
    const settlement = { missing: [missing], missingCount: 1, missingVatMinor: { sale: 405, refund: 0, input: 0 }, bookedTwice: [], amended: [], overrideCheck: [], hasFindings: true };
    renderSurface(async (action, input) => (action === 'vat_return' ? at({ ...returnFixture, settlement }) : base(action, input)));
    await settled();
    const chip = await screen.findByRole('button', { name: /Feed/ });
    expect(chip).not.toHaveAttribute('aria-pressed');
    await userEvent.click(chip);
    const probe = await screen.findByTestId('bank-probe');
    expect(probe.textContent).toContain('/umsatz?from=2026-04-01&to=2026-06-30');
    expect(probe.textContent).toContain('"label":"MWST Q2/2026"');
  });
});

describe('A07 screen: the walk through bookings without a receipt (round 4)', () => {
  const rowOf = (code: string) => screen.getByRole('rowheader', { name: code }).closest('tr') as HTMLElement;
  const panelOf = (id: string) => document.querySelector(`.vr-receipt[data-entry="${id}"]`) as HTMLElement | null;

  it('walks one booking once: entry_6 (in 383 and in 400) is step 1 of 2, entry_4 step 2, the same 2 as the chip', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
    renderSurface(transport([]));
    await settled();
    const chip = await screen.findByRole('button', { name: '2 von 60 Buchungen der Periode ohne Beleg' });
    await userEvent.click(chip);
    const first = await waitFor(() => {
      const el = panelOf('entry_6');
      if (el === null) throw new Error('entry_6 is not open');
      return el;
    });
    expect(within(first).getByText('1 von 2')).toBeInTheDocument();
    await userEvent.click(within(first).getByRole('button', { name: /Nächste Buchung/ }));
    // 400 carries entry_6 again: the walk skips it and lands on entry_4.
    const second = await waitFor(() => {
      const el = panelOf('entry_4');
      if (el === null) throw new Error('entry_4 is not open');
      return el;
    });
    expect(within(second).getByText('2 von 2')).toBeInTheDocument();
    expect(within(second).getByRole('button', { name: /Nächste Buchung/ })).toBeDisabled();
    await userEvent.click(within(second).getByRole('button', { name: /Vorherige Buchung/ }));
    // Back across the Ziffer: 400's own first booking is entry_4 itself, so the step lands on 383's entry_6.
    await waitFor(() => expect(panelOf('entry_6')).not.toBeNull());
    expect(within(panelOf('entry_6')!).getByText('1 von 2')).toBeInTheDocument();
  });

  it('attaching a receipt in the panel lowers the Ziffer count and the chip at once, and the walk moves on', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
    const attached = new Set<string>();
    renderSurface(transport([], periodsWith(), false, attached));
    await settled();
    await userEvent.click(await screen.findByRole('button', { name: '2 von 60 Buchungen der Periode ohne Beleg' }));
    const panel = await waitFor(() => {
      const el = panelOf('entry_6');
      if (el === null) throw new Error('entry_6 is not open');
      return el;
    });
    expect(within(rowOf('400')).getByRole('img', { name: '2 Buchungen ohne Beleg' })).toBeInTheDocument();
    const input = panel.querySelector('input[type="file"]') as HTMLInputElement;
    await userEvent.upload(input, new File(['%PDF-1.4 synthetic'], 'beleg-muster.pdf', { type: 'application/pdf' }));
    await waitFor(() => expect(attached.has('entry_6')).toBe(true));
    // The chip and the Ziffer recount from the read at once.
    expect(await screen.findByRole('button', { name: '1 von 60 Buchungen der Periode ohne Beleg' })).toBeInTheDocument();
    await waitFor(() => expect(within(rowOf('400')).getByRole('img', { name: '1 Buchung ohne Beleg' })).toBeInTheDocument());
    await waitFor(() => expect(screen.queryByRole('rowheader', { name: '383' })).toBeNull());
    // The walk moved to the next booking still missing its receipt.
    const next = await waitFor(() => {
      const el = panelOf('entry_4');
      if (el === null) throw new Error('entry_4 is not open');
      return el;
    });
    expect(within(next).getByText('1 von 1')).toBeInTheDocument();
  });
});

describe('A07 screen: the whole Ziffer row, the paged drill and the docked panel (D272)', () => {
  it('a click anywhere on a Ziffer row opens its bookings below it; the chevron is its keyboard control', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
    renderSurface(transport([]));
    await settled();
    const row = screen.getByRole('rowheader', { name: '303' }).closest('tr') as HTMLElement;
    const chevron = within(row).getByRole('button', { name: 'Buchungen zu Ziffer 303 anzeigen' });
    await userEvent.click(row.querySelector('.vr-estv-label') as HTMLElement);
    await waitFor(() => expect(chevron).toHaveAttribute('aria-expanded', 'true'));
    chevron.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(chevron).toHaveAttribute('aria-expanded', 'false'));
    await userEvent.keyboard(' ');
    await waitFor(() => expect(chevron).toHaveAttribute('aria-expanded', 'true'));
  });

  it('pages past fifty rows with «Weitere laden», never capped', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
    const seen: Seen[] = [];
    renderSurface(transport(seen));
    await settled();
    await userEvent.click(screen.getByRole('button', { name: 'Buchungen zu Ziffer 303 anzeigen' }));
    await waitFor(() => expect(document.querySelectorAll('.vr-drill-entry')).toHaveLength(50));
    await userEvent.click(screen.getByRole('button', { name: 'Weitere laden (10)' }));
    await waitFor(() => expect(document.querySelectorAll('.vr-drill-entry')).toHaveLength(60));
    expect(seen.some((c) => c.action === 'vat_period_checks' && c.input.offset === 50)).toBe(true);
  });

  it('the whole booking row docks the panel; the form stays on screen beside it under a one-line head; arrows walk, Escape closes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
    renderSurface(transport([]));
    await settled();
    // The head card is on screen before the form: wait for the Ziffer row itself.
    await userEvent.click(await screen.findByRole('button', { name: 'Buchungen zu Ziffer 303 anzeigen' }));
    await waitFor(() => expect(document.querySelector('.vr-drill-entry[data-entry="je_1"]')).not.toBeNull());
    await userEvent.click(document.querySelector('.vr-drill-entry[data-entry="je_1"]') as HTMLElement);
    const panel = document.querySelector('.vr-receipt[data-entry="je_1"]') as HTMLElement;
    expect(panel).not.toBeNull();
    // The booking's facts come first, then the receipt.
    expect(within(panel).getByText('Beratung 1')).toBeInTheDocument();
    // The overview stays: the form beside the panel, the head folded to one line.
    expect(screen.getByRole('rowheader', { name: '313' })).toBeInTheDocument();
    expect(document.querySelector('.vr-minihead')).not.toBeNull();
    expect(document.querySelector('.vr-card')).toBeNull();
    await userEvent.keyboard('{ArrowDown}');
    expect(document.querySelector('.vr-receipt[data-entry="je_2"]')).not.toBeNull();
    await userEvent.keyboard('{Escape}');
    expect(document.querySelector('.vr-receipt')).toBeNull();
    expect(document.querySelector('.vr-card')).not.toBeNull();
  });

  it('the panel shows the receipt that hangs on the bill the booking came from', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
    const seen: Seen[] = [];
    const inner = transport(seen);
    renderSurface(async (action, input) => {
      const i = (input ?? {}) as Record<string, unknown>;
      if (action === 'get_entry') return at({ ok: true, entry: { id: i.entryId }, lines: [], receiptRecords: [{ kind: 'journal_entry', id: i.entryId }, { kind: 'vendor_bill', id: 'vb_1' }] });
      if (action === 'files_list_linked' && i.entityKind === 'vendor_bill') {
        seen.push({ action, input: i });
        return at({ ok: true, files: [{ id: 'file_9', filename: 'rechnung.txt' }] });
      }
      if (action === 'files_get_content') return at({ ok: true, fileId: 'file_9', filename: 'rechnung.txt', mime: 'text/plain', contentBase64: 'eA==' });
      return inner(action, input);
    });
    await settled();
    await userEvent.click(await screen.findByRole('button', { name: 'Buchungen zu Ziffer 303 anzeigen' }));
    await waitFor(() => expect(document.querySelector('.vr-drill-entry[data-entry="je_1"]')).not.toBeNull());
    await userEvent.click(document.querySelector('.vr-drill-entry[data-entry="je_1"]') as HTMLElement);
    const panel = document.querySelector('.vr-receipt[data-entry="je_1"]') as HTMLElement;
    expect(await within(panel).findByText('rechnung.txt')).toBeInTheDocument();
    // The preview and the list below it both read the bill, and no other one.
    expect([...new Set(seen.filter((c) => c.action === 'files_list_linked' && c.input.entityKind === 'vendor_bill').map((c) => c.input.entityId))]).toEqual(['vb_1']);
  });
});

describe('A07 screen: the confirmation of the ESTV (US-A07.16)', () => {
  const withRecords = (count = 0) =>
    periodsWith(Object.fromEntries(['2026-Q1', '2026-Q2', '2026-Q3', '2026-Q4'].map((l) => [l, { recordId: `ws:${l}`, fileCount: l === '2026-Q2' ? count : 0 }])));

  it('one icon in the head opens the files of the period beside the return, and a file dropped there is linked to the period', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
    const user = userEvent.setup();
    const seen: Seen[] = [];
    renderSurface(transport(seen, withRecords()));
    await settled();
    await user.click(await screen.findByRole('button', { name: 'Bestätigung der ESTV Q2/2026' }));
    const reads = seen.filter((s) => s.action === 'vat_return').length;
    const panel = await screen.findByRole('complementary', { name: 'Bestätigung der ESTV Q2/2026' });
    const input = await waitFor(() => {
      const el = panel.querySelector('input[type=file]');
      expect(el).not.toBeNull();
      return el as HTMLInputElement;
    });
    await user.upload(input, new File(['%PDF-1.4'], 'bestaetigung.pdf', { type: 'application/pdf' }));
    await waitFor(() => expect(seen.some((s) => s.action === 'files_link')).toBe(true));
    expect(seen.find((s) => s.action === 'files_link')?.input).toMatchObject({ entityKind: 'vat_period', entityId: 'ws:2026-Q2', fileId: 'file_1' });
    // The return is not read again for it, so the panel stays; the head counts the file once the panel is closed.
    await waitFor(() => expect(seen.filter((s) => s.action === 'files_list_linked')).toHaveLength(2));
    expect(seen.filter((s) => s.action === 'vat_return')).toHaveLength(reads);
    await user.click(within(panel).getByRole('button', { name: /Schliessen/ }));
    const icon = await screen.findByRole('button', { name: 'Bestätigung der ESTV Q2/2026: 1' });
    expect(icon).toHaveTextContent('1');
  });

  it('a link to a period followed while the page is open opens that period (the notice of vat-warn)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
    const user = userEvent.setup();
    renderSurface(transport([], withRecords()));
    await settled();
    await screen.findByRole('button', { name: 'Bestätigung der ESTV Q2/2026' });
    await user.click(screen.getByRole('link', { name: 'Q1 öffnen' }));
    expect(await screen.findByRole('button', { name: 'Bestätigung der ESTV Q1/2026' })).toBeInTheDocument();
  });

  it('an engine that names no record offers nothing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
    renderSurface(transport([], periodsWith(Object.fromEntries(periodsFixture.periods.map((p) => [p.label, { recordId: null }])))));
    await settled();
    expect(screen.queryByRole('button', { name: /Bestätigung der ESTV/ })).toBeNull();
  });
});

describe('A07 screen: the receipt panel opens the files that count (23.12.2026)', () => {
  const EMPTY = 'Noch keine Dateien.';
  const BILL_FILE = { id: 'file_bill', filename: 'rechnung-papeterie.pdf', title: 'Rechnung', mime: 'application/pdf', size: 1200, createdAt: '2026-05-02T08:00:00.000Z', version: 1 };

  async function openPanel(over: (action: string, input: Record<string, unknown>) => Promise<RestResponse> | RestResponse | null) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
    const seen: Seen[] = [];
    const base = transport(seen);
    renderSurface(async (action, input) => (await over(action, (input ?? {}) as Record<string, unknown>)) ?? base(action, input));
    await settled();
    await userEvent.click(await screen.findByRole('button', { name: 'Buchungen zu Ziffer 303 anzeigen' }));
    await waitFor(() => expect(document.querySelector('.vr-drill-entry[data-entry="je_1"]')).not.toBeNull());
    await userEvent.click(document.querySelector('.vr-drill-entry[data-entry="je_1"]') as HTMLElement);
    return document.querySelector('.vr-receipt[data-entry="je_1"]') as HTMLElement;
  }
  const entry = at({ ok: true, entry: { id: 'je_1', date: '2026-05-02' }, lines: [], receiptRecords: [{ kind: 'journal_entry', id: 'je_1' }, { kind: 'vendor_bill', id: 'vb_1' }] });
  const files = (input: Record<string, unknown>) => at({ ok: true, files: input.entityKind === 'vendor_bill' && input.entityId === 'vb_1' ? [BILL_FILE] : [] });

  it("lists the file that hangs on the booking's bill", async () => {
    const panel = await openPanel((action, input) => (action === 'get_entry' ? entry : action === 'files_list_linked' ? files(input) : null));
    expect((await within(panel).findAllByText(/rechnung-papeterie\.pdf|Rechnung/)).length).toBeGreaterThan(0);
  });

  it('never says there is no file while the booking still reads, and does once the read failed', async () => {
    let release: (r: RestResponse) => void = () => {};
    const panel = await openPanel((action, input) =>
      action === 'get_entry' ? new Promise<RestResponse>((resolve) => (release = resolve)) : action === 'files_list_linked' ? files(input) : null,
    );
    await waitFor(() => expect(within(panel).getByText('Dateien werden geladen')).toBeInTheDocument());
    expect(within(panel).queryByText(EMPTY)).toBeNull();
    release(at({ ok: false, error: 'not_found' }, 404));
    await waitFor(() => expect(within(panel).queryByText('Dateien werden geladen')).toBeNull());
    expect(await within(panel).findByText(EMPTY)).toBeInTheDocument();
  });
});

describe('A07 screen: the period list (r-due-date, r-list-amount)', () => {
  it('says what each period waits for, and of a filed one what it came to (the page approved on 12.12.2026)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
    renderSurface(transport([], periodsWith({ '2026-Q1': { filed: true } })));
    await settled();
    const fact = (label: string) => (document.querySelector(`.vr-period[data-period="${label}"] .vr-period-fact`)?.textContent ?? '').trim();
    await waitFor(() => expect(fact('2026-Q1')).toMatch(/^CHF [\d']+\.\d\d$/));
    expect(fact('2026-Q2')).toMatch(/^überfällig seit (einem Tag|\d+ Tagen)$/);
    expect(fact('2026-Q3')).toBe('fällig 30.11.2026');
  });
});

describe('A07 screen: «bezahlt» (owner, 23.12.2026)', () => {
  const pay = (over: Record<string, unknown> = {}) => ({ marked: false, asks: true, canMark: true, statement: null, olderUnmarked: [], ...over });
  const MARKED = { marked: true, asks: false, statement: { statementId: 'vatpaid_old', netMinor: 40500, by: 'studio', who: { kind: 'studio', name: null }, at: '2026-08-25T08:00:00.000Z' } };
  type Marks = (input: Record<string, unknown>) => RestResponse | Promise<RestResponse> | null;
  const open = async (payment: Record<string, unknown> | null, marks: Marks = () => null, filed = true) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
    const seen: Seen[] = [];
    const t = transport(seen, periodsWith({ '2026-Q2': { filed, payment } }));
    renderSurface(async (action, input) => {
      const usual = await t(action, input);
      return (action === 'vat_mark_paid' ? await marks((input ?? {}) as Record<string, unknown>) : null) ?? usual;
    });
    await settled();
    return seen;
  };
  const menu = async () => userEvent.click(document.querySelector('.vr-more button') as HTMLElement);
  const ask = () => within(document.querySelector('.vr-paid-ask') as HTMLElement);
  const said = (seen: Seen[]) => seen.filter((s) => s.action === 'vat_mark_paid').map(({ input: { idempotencyKey: _key, workspaceId: _ws, ...rest } }) => rest);
  const DONE = 'Q2/2026 als bezahlt markiert';

  it('asks in the card (pick C): one «Ja», the date stays, and Rückgängig withdraws exactly that answer', async () => {
    const seen = await open(pay());
    expect(seen.find((s) => s.action === 'vat_periods')?.input.withPaid).toBe(true);
    expect(ask().getByText('Bezahlt?')).toBeTruthy();
    expect(document.querySelector('.vr-card-head')?.textContent).toContain('31.08.2026');
    expect(ask().getAllByRole('button').map((b) => b.textContent)).toEqual(['Ja']);
    await userEvent.click(ask().getByRole('button', { name: 'Ja' }));
    expect(await screen.findByText(DONE)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(said(seen)).toHaveLength(2));
    const id = `vatpaid_${seen.findIndex((s) => s.action === 'vat_mark_paid') + 1}`;
    expect(said(seen)).toEqual([{ period: '2026-Q2', paid: true }, { period: '2026-Q2', takeBack: id }]);
  });

  it('a marked period says so with who, when and the sum of that day; the menu takes it back, without a second way back', async () => {
    const seen = await open(pay(MARKED));
    expect(document.querySelector('.vr-paid-ask')).toBeNull();
    await userEvent.hover(screen.getByText('als bezahlt markiert'));
    const mark = document.querySelector('.vr-paid-mark')?.closest('.tooltip-wrap') as HTMLElement;
    expect((await within(mark).findByRole('tooltip')).textContent).toMatch(/^Markiert am 25\.08\.2026 durch dich, damals CHF\s405\.00\. TILL prüft die Zahlung nicht\.$/);
    await menu();
    expect(screen.queryByText('Als bezahlt markieren')).toBeNull();
    await userEvent.click(await screen.findByText('Doch nicht bezahlt'));
    expect(await screen.findByText('Q2/2026 nicht mehr als bezahlt markiert')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull();
    expect(said(seen)).toEqual([{ period: '2026-Q2', paid: false }]);
  });

  it('marks of other periods speak for this one: filled it says «als bezahlt markiert», else «teils» with what is left', async () => {
    const said = (period: string, netMinor: number) => ({ ...MARKED.statement, period, netMinor });
    const words = async () => {
      await userEvent.hover(document.querySelector('.vr-paid-mark') as HTMLElement);
      return (await within(document.querySelector('.vr-paid-mark')?.closest('.tooltip-wrap') as HTMLElement).findByRole('tooltip')).textContent?.replace(/\s/g, ' ');
    };
    const seen = await open(pay({ marked: true, asks: false, saidFor: [said('2026-H1', 40500)] }), (input) => ({ status: 200, body: { ok: true, period: input.period, statementId: 'vatpaid_x', older: ['2026-H1'], payment: null } }));
    expect(document.querySelector('.vr-paid-mark')?.textContent).toBe('als bezahlt markiert');
    expect(await words()).toBe('H1/2026: markiert am 25.08.2026 durch dich, damals CHF 405.00. TILL prüft die Zahlung nicht.');
    await menu();
    expect(screen.queryByText('Als bezahlt markieren')).toBeNull();
    await userEvent.click(await screen.findByText('Doch nicht bezahlt'));
    expect(await screen.findByText('H1/2026 nicht mehr als bezahlt markiert')).toBeTruthy();
    expect(seen.filter((s) => s.action === 'vat_mark_paid').map((s) => s.input.paid)).toEqual([false]);
    cleanup();

    await open(pay({ saidFor: [said('2026-M04', 8100), said('2026-M05', 16200)], restMinor: 32400 }));
    expect(document.querySelector('.vr-paid-mark')?.textContent).toBe('teils als bezahlt markiert');
    expect(await words()).toMatch(/^04\/2026: .* 05\/2026: .*CHF 162\.00\. Offen bleibt CHF 324\.00\. TILL prüft die Zahlung nicht\.$/);
    expect(ask().getByRole('button', { name: 'Ja' })).toBeTruthy();
    await menu();
    expect(await screen.findByText('Als bezahlt markieren')).toBeTruthy();
    expect(screen.getByText('Doch nicht bezahlt')).toBeTruthy();
  });

  it('a period not filed in TILL is not asked about, and can be marked in the menu', async () => {
    const seen = await open(pay({ asks: false }), undefined, false);
    expect(document.querySelector('.vr-paid-ask')).toBeNull();
    await menu();
    expect(screen.queryByText('Doch nicht bezahlt')).toBeNull();
    await userEvent.click(await screen.findByText('Als bezahlt markieren'));
    expect(said(seen)).toEqual([{ period: '2026-Q2', paid: true }]);
  });

  it('a period that has not ended, or one without an answer, offers nothing', async () => {
    for (const payment of [pay({ asks: false, canMark: false }), null]) {
      await open(payment);
      expect(document.querySelector('.vr-paid-ask')).toBeNull();
      if (document.querySelector('.vr-more button') !== null) await menu();
      expect(screen.queryByText('Als bezahlt markieren')).toBeNull();
      cleanup();
    }
  });

  it('Ctrl Z takes back what the line says, and nothing once it is closed', async () => {
    const seen = await open(pay());
    await userEvent.click(ask().getByRole('button', { name: 'Ja' }));
    await screen.findByText(DONE);
    await userEvent.keyboard('{Control>}z{/Control}');
    await waitFor(() => expect(said(seen)).toHaveLength(2));
    expect(Object.keys(said(seen)[1] ?? {})).toEqual(['period', 'takeBack']);
    await userEvent.click(ask().getByRole('button', { name: 'Ja' }));
    const line = (await screen.findByText(DONE)).closest('.wsp-toast') as HTMLElement;
    await userEvent.click(within(line).getAllByRole('button').at(-1) as HTMLElement);
    await userEvent.keyboard('{Control>}z{/Control}');
    await new Promise((r) => setTimeout(r, 50));
    expect(said(seen)).toHaveLength(3);
  });

  it('another quarter: the line goes, and Ctrl Z there takes nothing back', async () => {
    const seen = await open(pay());
    await userEvent.click(ask().getByRole('button', { name: 'Ja' }));
    await screen.findByText(DONE);
    await userEvent.click(screen.getByRole('button', { name: 'Zeitraum: Q2/2026' }));
    await userEvent.click((await screen.findAllByRole('menuitemradio', { name: /Q1\/2026/ }))[0] as HTMLElement);
    await screen.findByRole('button', { name: 'Zeitraum: Q1/2026' });
    expect(screen.queryByText(DONE)).toBeNull();
    await userEvent.keyboard('{Control>}z{/Control}');
    await new Promise((r) => setTimeout(r, 50));
    expect(said(seen)).toHaveLength(1);
  });

  it('a refused «Rückgängig» can be tried again, as the same request', async () => {
    let refuse = true;
    const seen = await open(pay(), (i) => (typeof i.takeBack === 'string' && refuse ? at({ ok: false, error: 'busy' }, 409) : null));
    await userEvent.click(ask().getByRole('button', { name: 'Ja' }));
    await screen.findByText(DONE);
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(said(seen)).toHaveLength(2));
    refuse = false;
    await userEvent.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(said(seen)).toHaveLength(3));
    const backs = seen.filter((s) => s.action === 'vat_mark_paid').slice(1);
    expect(backs[1]?.input).toEqual(backs[0]?.input);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull());
  });

  it('Ctrl Z while an answer is on its way does nothing', async () => {
    let let_go = () => undefined as void;
    const seen = await open(pay(), (i) => (i.paid === true ? new Promise((done) => { let_go = () => done(at({ ok: true, statementId: 'vatpaid_yes', older: [] })); }) : null));
    await userEvent.click(ask().getByRole('button', { name: 'Ja' }));
    await userEvent.keyboard('{Control>}z{/Control}');
    await new Promise((r) => setTimeout(r, 50));
    expect(said(seen)).toHaveLength(1);
    let_go();
    await screen.findByText(DONE);
    await userEvent.keyboard('{Control>}z{/Control}');
    await waitFor(() => expect(said(seen)).toHaveLength(2));
    expect(said(seen)[1]).toEqual({ period: '2026-Q2', takeBack: 'vatpaid_yes' });
  });

  it('one answer for the older ones too: exactly the ones the engine names, listed on hover', async () => {
    const older = ['2025-Q3', '2025-Q4', '2026-Q1'];
    const seen = await open(pay({ olderUnmarked: older }));
    const all = ask().getByRole('button', { name: 'Ja, auch 3 ältere Quartale' });
    await userEvent.hover(all);
    expect((await ask().findByRole('tooltip')).textContent).toBe('Q3/2025 bis Q1/2026');
    await userEvent.click(all);
    expect(said(seen)[0]).toEqual({ period: '2026-Q2', paid: true, older });
    expect(await screen.findByText('Q3/2025 bis Q2/2026 als bezahlt markiert')).toBeTruthy();
    // The row is gone: for a moment nothing in the card takes a second tap.
    expect(document.querySelector('.vr-card')?.hasAttribute('data-settling')).toBe(true);
    await waitFor(() => expect(document.querySelector('.vr-card')?.hasAttribute('data-settling')).toBe(false));
    cleanup();
    await open(pay({ olderUnmarked: ['2025-Q2', '2025-Q4', '2026-Q1'] }));
    await userEvent.click(ask().getByRole('button', { name: 'Ja, auch 3 ältere Quartale' }));
    expect(await screen.findByText('4 Quartale als bezahlt markiert')).toBeTruthy();
    cleanup();
    await open(pay({ olderUnmarked: ['2026-Q1'] }));
    expect(ask().getByRole('button', { name: 'Ja, auch Q1/2026' })).toBeTruthy();
  });

  it('a refused answer says so and shows no line', async () => {
    await open(pay(), () => at({ ok: false, error: 'already_marked' }, 409));
    await userEvent.click(ask().getByRole('button', { name: 'Ja' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Das wurde nicht gespeichert.');
    expect(screen.queryByText(DONE)).toBeNull();
  });
});
