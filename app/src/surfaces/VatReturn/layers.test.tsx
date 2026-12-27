/**
 * The layers of `/mwst`, its focus, its unit and its late files (docs/planning/design/vat-return-layers-paper.md, section 6).
 * Invented data.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient, type RestResponse } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { VatReturn } from './VatReturn';
import { companyProfile } from './steps.testkit';

import periodsFixture from './vat-periods.fixture.json';
import filedFixture from './vat-periods.filed.fixture.json';
import returnFixture from './vat-return.fixture.json';
import driftFixture from './vat-return.drift.fixture.json';
import settlementFixture from './vat-settlement.fixture.json';

const vatReturnCss = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'VatReturn.css'), 'utf8');

/** What the page hands to the agent's panel, as marks a test can read. */
vi.mock('../../components/PageExplain', () => ({ PageExplain: ({ of, quiet }: { of: string; quiet?: boolean }) => <i hidden data-explain={of} data-quiet={quiet === true} /> }));
const explains = () => [...document.querySelectorAll('[data-explain^="vat"]')].map((el) => el.getAttribute('data-explain'));

type Input = Record<string, unknown>;
type Mode = 'panel' | 'overlay' | 'inline';
const at = (body: unknown, status = 200): RestResponse => ({ status, body: body as RestResponse['body'] });
const ASKS = { ok: false, error: 'receipt_already_booked', holders: [{ entityKind: 'journal_entry', entityId: 'entry_9' }], override: 'bookAgain' };
const REFUSED = { ok: false, error: 'file_too_large' };
const MISSING: Record<string, string[]> = { '383': ['entry_6'], '400': ['entry_6', 'entry_4'] };
const LIST = ['b_1', 'b_2', 'b_3'];
const booking = (id: string, receiptCount = 1) => ({ id, date: '2026-05-04', ref: `R-${id}`, description: `Buchung ${id}`, receiptCount, baseMinor: 10000, taxMinor: 810 });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-08-15T09:00:00.000Z'));
});
afterEach(() => vi.useRealTimers());

const gate = () => {
  let open = () => {};
  const until = new Promise<void>((r) => (open = r));
  return { until, open: async () => { await act(async () => open()); await rest(); } };
};
const rest = () => act(async () => void (await new Promise((r) => setTimeout(r, 60))));

async function show({ filed = false, mode = 'panel', drift = false, answer, hold, whole = true }: { filed?: boolean; whole?: boolean; mode?: Mode; drift?: boolean; answer?: (action: string, input: Input, nth: number) => unknown; hold?: (action: string, input: Input) => Promise<void> | undefined } = {}) {
  const attached = new Set<string>();
  const times: Record<string, number> = {};
  const client = new TillClient(async (action, raw) => {
    const input = (raw ?? {}) as Input;
    const nth = (times[action] = (times[action] ?? 0) + 1);
    await hold?.(action, input);
    const own = answer?.(action, input, nth);
    if (own !== undefined) return at(own, (own as { ok?: boolean }).ok === false ? 409 : 200);
    if (action === 'vat_periods') {
      const all = JSON.parse(JSON.stringify(periodsFixture.periods).replaceAll('2026', String(input.year))) as object[];
      return at({ ...periodsFixture, year: input.year, periods: filed ? all.map((p) => ({ ...p, recordId: 'vat_period_1', fileCount: 0 })) : all });
    }
    if (action === 'vat_return') return at({ ...(drift ? driftFixture : returnFixture), periodStart: input.periodStart, periodEnd: input.periodEnd });
    if (action === 'vat_period_checks') {
      const open = ['entry_4', 'entry_6'].filter((id) => !attached.has(id));
      const rows = input.withoutReceiptOnly === true ? (MISSING[String(input.code)] ?? []).filter((id) => !attached.has(id)).map((id) => booking(id, 0)) : LIST.map((id) => booking(id));
      return at({
        ok: true, periodStart: input.periodStart, periodEnd: input.periodEnd, bookings: 60, withoutReceipt: { count: open.length, entryIds: open }, openBankLines: { count: 2 },
        difference: drift ? { account: '2200', rows: [{ id: 'd_1', date: '2026-05-04', ref: 'D-1', description: 'Buchung ohne Code', amountMinor: 1200 }], restMinor: 0, count: 1 } : null,
        drill: input.code === undefined ? null : { code: input.code, total: rows.length, offset: 0, limit: 50, rows, sum: { baseMinor: 10000 * rows.length, taxMinor: 810 * rows.length } },
      });
    }
    if (action === 'files_link') attached.add(String(input.entityId));
    const reads: Input = { get_company_profile: companyProfile(), vat_settlement_preview: settlementFixture, files_list_linked: { ok: true, files: [] }, files_upload: { ok: true, file: { id: 'file_1' } }, files_link: { ok: true } };
    return action in reads ? at(reads[action]) : at({ ok: false, error: 'unknown_action' }, 404);
  });
  const prefs = new PrefsStore(null, null, { useCache: false });
  prefs.seed('vat.return_receipt_open', mode);
  const view = render(
    <TillClientProvider client={client}>
      <I18nProvider initialLocale="de-CH">
        <WorkspaceProvider initialId="ws_1">
          <PrefsProvider store={prefs}>
            <MemoryRouter initialEntries={['/mwst']}>
              <VatReturn />
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  if (whole) await screen.findByRole('rowheader', { name: '303' });
  await rest();
  return { ...view, times, attached };
}

const receipt = () => document.querySelector<HTMLElement>('.vr-receipt[data-entry]');
const openId = () => receipt()?.getAttribute('data-entry') ?? null;
const bookingRow = (id: string) => document.querySelector<HTMLElement>(`.vr-drill-entry[data-entry="${id}"]`)!;
const key = (k: string) => userEvent.keyboard(`{${k}}`);
const openBooking = async (id = 'b_1') => {
  await userEvent.click(within(screen.getByRole('rowheader', { name: '303' }).closest('tr') as HTMLElement).getByRole('button'));
  await rest();
  bookingRow(id).focus();
  await key('Enter');
  await waitFor(() => expect(openId()).toBe(id));
};
const pdf = (name = 'beleg.pdf') => new File(['%PDF-1.4 synthetic'], name, { type: 'application/pdf' });
const drop = async (...files: File[]) => userEvent.upload(receipt()!.querySelector('input[type="file"]') as HTMLInputElement, files);
const missing = async () => {
  await userEvent.click(screen.getByRole('button', { name: /Buchungen der Periode ohne Beleg/ }));
  await waitFor(() => expect(openId()).toBe('entry_6'));
};
const page = () => document.body.textContent ?? '';

describe('one layer has the keyboard', () => {
  it('window: the booking opens over it; each Escape closes one layer and the focus goes back step by step', async () => {
    await show({ mode: 'overlay' });
    await openBooking();
    const open = within(receipt()!).getByRole('button', { name: /^Buchung öffnen/ });
    await userEvent.click(open);
    const window_ = document.querySelector('.vr-receipt-window')!;
    const drawer = [...document.querySelectorAll('[aria-modal="true"]')].find((el) => el !== window_)!;
    expect(drawer).toBeDefined();
    // Same tier, so the order in the document decides which one is on top.
    expect(window_.compareDocumentPosition(drawer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await key('Escape');
    expect(document.contains(drawer)).toBe(false);
    expect(openId()).toBe('b_1');
    expect(within(receipt()!).getByRole('button', { name: /^Buchung öffnen/ })).toHaveFocus();
    await key('Escape');
    expect(receipt()).toBeNull();
    expect(bookingRow('b_1')).toHaveFocus();
  });

  it('window: Tab stays inside, the arrows walk, and closing goes back to the booking shown last', async () => {
    await show({ mode: 'overlay' });
    await openBooking();
    for (let i = 0; i < 12; i += 1) {
      await userEvent.tab();
      expect(document.querySelector('.vr-receipt-window')!.contains(document.activeElement)).toBe(true);
    }
    await key('ArrowDown');
    await waitFor(() => expect(openId()).toBe('b_2'));
    await rest();
    expect(document.querySelector('.vr-receipt-window')!.contains(document.activeElement)).toBe(true);
    await key('Escape');
    expect(bookingRow('b_2')).toHaveFocus();
  });

  it('window: a press closes it only when it began and ended beside it', async () => {
    await show({ mode: 'overlay' });
    await openBooking();
    const scrim = document.querySelector('.vr-receipt-scrim') as HTMLElement;
    const head = receipt()!.querySelector('.vr-receipt-head') as HTMLElement;
    await userEvent.pointer([{ keys: '[MouseLeft>]', target: head }, { keys: '[/MouseLeft]', target: scrim }]);
    expect(openId()).toBe('b_1');
    await userEvent.pointer([{ keys: '[MouseLeft>]', target: scrim }, { keys: '[/MouseLeft]', target: head }]);
    expect(openId()).toBe('b_1');
    await userEvent.click(scrim);
    expect(receipt()).toBeNull();
  });

  it.each(['panel', 'overlay', 'inline'] as const)('%s: a receipt opened from a difference row closes on Escape and the focus goes to the Differenz chip', async (mode) => {
    await show({ mode, drift: true });
    await userEvent.click(screen.getByRole('button', { name: /weichen um/ }));
    await userEvent.click(await screen.findByRole('button', { name: /Buchung ohne Code/ }));
    await waitFor(() => expect(openId()).toBe('d_1'));
    if (mode !== 'overlay') act(() => within(receipt()!).getByRole('button', { name: /^Buchung öffnen/ }).focus());
    await key('Escape');
    expect(receipt()).toBeNull();
    expect(document.querySelector('.vr-chip[data-chip="diff"]')).toHaveFocus();
  });

  it.each(['panel', 'inline'] as const)('%s: the booking over the receipt has the keys; nothing walks or closes under it', async (mode) => {
    await show({ mode });
    await openBooking();
    await userEvent.click(within(receipt()!).getByRole('button', { name: /^Buchung öffnen/ }));
    expect(document.querySelector('[aria-modal="true"]')).not.toBeNull();
    await key('ArrowDown');
    expect(openId()).toBe('b_1');
    await key('Escape');
    expect(document.querySelector('[aria-modal="true"]')).toBeNull();
    expect(openId()).toBe('b_1');
    await key('Escape');
    expect(receipt()).toBeNull();
  });

  it.each(['panel', 'overlay', 'inline'] as const)('%s: a question about a file keeps the keyboard, also after a press on its ground', async (mode) => {
    await show({ mode, answer: (action) => (action === 'files_link' ? ASKS : undefined) });
    await openBooking();
    await drop(pdf());
    const question = await screen.findByRole('alertdialog');
    await userEvent.click(document.querySelector('.modal-scrim') as HTMLElement);
    await key('ArrowDown');
    expect(openId()).toBe('b_1');
    expect(document.contains(question)).toBe(true);
    await key('Escape');
    expect(openId()).toBe('b_1');
    // Leaving with it open frees the keyboard for the next receipt.
    const close = screen.queryByRole('alertdialog');
    if (close !== null) await userEvent.click(within(close).getByRole('button', { name: 'Abbrechen' }));
    await rest();
    await key('Escape');
    expect(receipt()).toBeNull();
  });

  it('panel: an open popup of the page takes the first Escape, the receipt the second', async () => {
    await show();
    await openBooking();
    await userEvent.click(screen.getByRole('button', { name: /^Zeitraum/ }));
    await key('Escape');
    expect(document.querySelector('.vr-picker-pop')).toBeNull();
    expect(openId()).toBe('b_1');
    await rest();
    await key('Escape');
    expect(receipt()).toBeNull();
  });

  it('panel: a menu open outside the page, in the rail, keeps the receipt open', async () => {
    await show();
    await openBooking();
    const rail = document.createElement('button');
    rail.setAttribute('aria-haspopup', 'menu');
    rail.setAttribute('aria-expanded', 'true');
    document.body.append(rail);
    await key('Escape');
    expect(openId()).toBe('b_1');
    rail.remove();
    await key('Escape');
    expect(receipt()).toBeNull();
  });

  it('a chip panel closes on Escape, as its close button says, and hands the focus to its chip', async () => {
    await show({ drift: true });
    await userEvent.click(screen.getByRole('button', { name: /weichen um/ }));
    expect(document.querySelector('.vr-side')).not.toBeNull();
    await key('Escape');
    await rest();
    expect(document.querySelector('.vr-side')).toBeNull();
    expect(document.querySelector('.vr-chip[data-chip="diff"]')).toHaveFocus();
  });
});

describe('a file that did not arrive', () => {
  const AWAY = 'beleg.pdf ist gespeichert, hängt aber nicht an der Buchung.';
  const closing: Record<string, () => Promise<unknown>> = {
    X: () => userEvent.click(within(receipt()!).getByRole('button', { name: /^Schliessen/ })),
    Escape: () => key('Escape'),
    beside: () => userEvent.click(document.querySelector('.vr-receipt-scrim') as HTMLElement),
  };
  it.each(['X', 'Escape', 'beside'])('window closed by %s while the link is on its way: said on the page, gone with its X', async (way) => {
    const link = gate();
    await show({ mode: 'overlay', answer: (action) => (action === 'files_link' ? REFUSED : undefined), hold: (action) => (action === 'files_link' ? link.until : undefined) });
    await openBooking();
    await drop(pdf());
    await closing[way]!();
    expect(receipt()).toBeNull();
    await link.open();
    expect(page()).toContain(AWAY);
    expect(document.querySelectorAll('.vr-away')).toHaveLength(1);
    const line = document.querySelector('.vr-away') as HTMLElement;
    await userEvent.click(within(line).getByRole('button', { name: /^Schliessen/ }));
    expect(page()).not.toContain(AWAY);
  });

  it('goes once a file did arrive at that booking', async () => {
    const link = gate();
    await show({ answer: (action, _i, nth) => (action === 'files_link' && nth === 1 ? REFUSED : undefined), hold: (action) => (action === 'files_link' ? link.until : undefined) });
    await openBooking();
    await drop(pdf());
    await key('Escape');
    await link.open();
    expect(page()).toContain(AWAY);
    await key('Enter');
    await waitFor(() => expect(openId()).toBe('b_1'));
    await drop(pdf('neu.pdf'));
    await rest();
    expect(page()).not.toContain(AWAY);
  });

  it('a file of the period itself, its panel closed meanwhile, has its own sentence and no booking to open', async () => {
    const link = gate();
    await show({ filed: true, answer: (action) => (action === 'files_link' ? REFUSED : undefined), hold: (action) => (action === 'files_link' ? link.until : undefined) });
    await userEvent.click(document.querySelector('.vr-proof--none') as HTMLElement);
    await userEvent.upload(document.querySelector('.vr-side input[type="file"]') as HTMLInputElement, pdf());
    await key('Escape');
    await rest();
    expect(document.querySelector('.vr-side')).toBeNull();
    expect(document.querySelector('.vr-proof--none')).toHaveFocus();
    await link.open();
    const line = document.querySelector('.vr-away') as HTMLElement;
    expect(line).toHaveTextContent('beleg.pdf ist gespeichert, hängt aber nicht an der Periode.');
    expect(within(line).queryByRole('button', { name: /^Buchung öffnen/ })).toBeNull();
  });

  it('stays with its period: not under another one, there again on the way back', async () => {
    const link = gate();
    await show({ answer: (action) => (action === 'files_link' ? REFUSED : undefined), hold: (action) => (action === 'files_link' ? link.until : undefined) });
    await openBooking();
    await drop(pdf());
    await userEvent.click(document.querySelector('[data-period="2026-Q1"]') as HTMLElement);
    await link.open();
    expect(page()).not.toContain(AWAY);
    await userEvent.click(document.querySelector('[data-period="2026-Q2"]') as HTMLElement);
    await rest();
    expect(page()).toContain(AWAY);
  });

  it('a question left open, and the one queued behind it, are both said; the other sentence for a file never stored', async () => {
    await show({ answer: (action, _input, nth) => (action === 'files_link' ? ASKS : action === 'files_upload' && nth === 3 ? REFUSED : undefined) });
    await openBooking();
    await drop(pdf('eins.pdf'), pdf('zwei.pdf'), pdf('drei.pdf'));
    await screen.findByRole('alertdialog');
    await userEvent.click(document.querySelector('[data-period="2026-Q1"]') as HTMLElement);
    await rest();
    await userEvent.click(document.querySelector('[data-period="2026-Q2"]') as HTMLElement);
    await rest();
    expect(page()).toContain('eins.pdf ist gespeichert, hängt aber nicht an der Buchung.');
    expect(page()).toContain('zwei.pdf ist gespeichert, hängt aber nicht an der Buchung.');
    // Its refusal stood in the receipt and was read there.
    expect(page()).not.toContain('drei.pdf');
    // The next receipt has the keyboard: nothing still waits.
    await openBooking();
    await key('Escape');
    expect(receipt()).toBeNull();
  });

  it('an upload refused behind a closed receipt says that nothing was stored', async () => {
    const up = gate();
    await show({ answer: (action) => (action === 'files_upload' ? REFUSED : undefined), hold: (action) => (action === 'files_upload' ? up.until : undefined) });
    await openBooking();
    await drop(pdf());
    await key('Escape');
    await up.open();
    expect(page()).toContain('beleg.pdf wurde nicht gespeichert.');
    expect(page()).not.toContain('hängt aber');
  });

  it('a confirmation on its way when the receipt closes: a yes says nothing, a no is said', async () => {
    for (const end of [{ ok: true }, REFUSED]) {
      const second = gate();
      const { unmount } = await show({ answer: (action, _i, nth) => (action === 'files_link' ? (nth === 1 ? ASKS : end) : undefined), hold: (action, input) => (action === 'files_link' && input.bookAgain === true ? second.until : undefined) });
      await openBooking();
      await drop(pdf());
      const question = await screen.findByRole('alertdialog');
      await userEvent.click(within(question).getAllByRole('button').at(-1)!);
      await userEvent.click(document.querySelector('[data-period="2026-Q1"]') as HTMLElement);
      // Nothing is claimed while the answer is on its way.
      await userEvent.click(document.querySelector('[data-period="2026-Q2"]') as HTMLElement);
      await rest();
      expect(page()).not.toContain(AWAY);
      await second.open();
      await userEvent.click(document.querySelector('[data-period="2026-Q2"]') as HTMLElement);
      await rest();
      expect(page().includes(AWAY)).toBe('error' in end);
      unmount();
    }
  });
});

describe('«ohne Beleg»: a late answer opens nothing', () => {
  it('attached: the next booking opens', async () => {
    await show();
    await missing();
    await drop(pdf());
    await waitFor(() => expect(openId()).toBe('entry_4'));
  });

  it('closed meanwhile: it recounts and stays closed', async () => {
    const link = gate();
    await show({ hold: (action) => (action === 'files_link' ? link.until : undefined) });
    await missing();
    await drop(pdf());
    await key('Escape');
    await link.open();
    await rest();
    expect(receipt()).toBeNull();
    expect(screen.getByRole('button', { name: '1 von 60 Buchungen der Periode ohne Beleg' })).toBeInTheDocument();
  });

  it('closed meanwhile with the focus on its row: the next row takes the focus, the sum is the list’s again', async () => {
    const link = gate();
    await show({ hold: (action) => (action === 'files_link' ? link.until : undefined) });
    await missing();
    await key('ArrowDown');
    await waitFor(() => expect(openId()).toBe('entry_4'));
    await drop(pdf());
    await key('Escape');
    expect(bookingRow('entry_4')).toHaveFocus();
    await link.open();
    await rest();
    expect(bookingRow('entry_4')).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
  });

  it('walked on meanwhile: the booking on screen stays', async () => {
    const link = gate();
    await show({ hold: (action) => (action === 'files_link' ? link.until : undefined) });
    await missing();
    await drop(pdf());
    await key('ArrowDown');
    await waitFor(() => expect(openId()).toBe('entry_4'));
    await link.open();
    await rest();
    expect(openId()).toBe('entry_4');
  });

  it.each(['panel', 'inline'] as const)('%s: two files, the second one asks: the question stays, and after the yes it goes on', async (mode) => {
    await show({ mode, answer: (action, _i, nth) => (action === 'files_link' && nth === 2 ? ASKS : undefined) });
    await missing();
    await drop(pdf('eins.pdf'), pdf('zwei.pdf'));
    const question = await screen.findByRole('alertdialog');
    await rest();
    expect(openId()).toBe('entry_6');
    expect(document.contains(question)).toBe(true);
    await userEvent.click(within(question).getAllByRole('button').at(-1)!);
    await waitFor(() => expect(openId()).toBe('entry_4'));
  });

  it.each(['panel', 'inline'] as const)('%s: two files, the second one refused: the booking stays so that the reason is read', async (mode) => {
    await show({ mode, answer: (action, _i, nth) => (action === 'files_link' && nth === 2 ? REFUSED : undefined) });
    await missing();
    await drop(pdf('eins.pdf'), pdf('zwei.pdf'));
    await rest();
    expect(openId()).toBe('entry_6');
    expect(receipt()!).toHaveTextContent(/zwei\.pdf: Die Datei überschreitet/);
    await key('Escape');
    await rest();
    expect(bookingRow('entry_6')).toBeNull();
  });

  it('the last one arrives behind a closed receipt: the filter goes, the form is whole', async () => {
    const link = gate();
    const { attached } = await show({ hold: (action) => (action === 'files_link' ? link.until : undefined) });
    attached.add('entry_4');
    await missing();
    await drop(pdf());
    await key('Escape');
    await link.open();
    await rest();
    expect(screen.getByRole('rowheader', { name: '303' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /ohne Beleg/ })).toBeNull();
  });
});

describe('the period menu gives the focus back', () => {
  const trigger = () => screen.getByRole('button', { name: /^Zeitraum/ });
  const arrow = (year: number) => within(document.querySelector('.vr-picker-pop') as HTMLElement).getByRole('button', { name: new RegExp(`${year}`) });

  it('to the arrow that was pressed, or the other one when that is off; Escape and a pick to the button', async () => {
    await show();
    await userEvent.click(trigger());
    await userEvent.click(arrow(2025));
    await rest();
    expect(arrow(2024)).toHaveFocus();
    await key('Enter');
    await rest();
    expect(arrow(2023)).toHaveFocus();
    await userEvent.click(arrow(2025));
    await rest();
    expect(arrow(2026)).toHaveFocus();
    await key('Enter');
    await rest();
    expect(arrow(2025)).toHaveFocus();
    await key('Escape');
    await rest();
    expect(document.querySelector('.vr-picker-pop')).toBeNull();
    expect(trigger()).toHaveFocus();
    await key('Enter');
    await userEvent.click(screen.getByRole('menuitemradio', { name: /Q1/ }));
    await rest();
    expect(trigger().getAttribute('aria-label')).toMatch(/Q1/);
    expect(trigger()).toHaveFocus();
  });

  it('a pick of the period on screen closes the panel, and the button of the head that stands then has the focus', async () => {
    await show();
    await openBooking();
    await userEvent.click(trigger());
    await userEvent.click(screen.getByRole('menuitemradio', { name: /Q2/ }));
    await rest();
    expect(document.querySelector('.vr-minihead')).toBeNull();
    expect(trigger()).toHaveFocus();
  });

  it('the year switch of the list on the left opens no menu', async () => {
    await show();
    await userEvent.click(within(document.querySelector('.vr-periods') as HTMLElement).getByRole('button', { name: /2025/ }));
    await rest();
    expect(document.querySelector('.vr-picker-pop')).toBeNull();
  });
});

describe('the unit is the book’s, or none', () => {
  const heads = () => document.querySelector('.vr-drill-head')?.textContent ?? '';

  it('EUR everywhere, CHF nowhere', async () => {
    await show({ drift: true, answer: (action) => (action === 'get_company_profile' ? companyProfile({ baseCurrency: 'EUR' }) : undefined) });
    expect(document.querySelector('.vr-card .vr-head-amount')).toHaveTextContent(/^EUR /);
    await openBooking();
    expect(heads()).toMatch(/Betrag EUR.*Steuer EUR/);
    expect(receipt()!).toHaveTextContent('EUR 100.00');
    expect(document.querySelector('.vr-minihead')).toHaveTextContent('EUR');
    expect(page()).not.toContain('CHF');
    await key('Escape');
    await userEvent.click(screen.getByRole('button', { name: /weichen um/ }));
    expect(document.querySelector('.vr-recon-row--sum')).toHaveTextContent('EUR');
    await key('Escape');
    await userEvent.click(screen.getByRole('button', { name: 'Weitere Aktionen zur Abrechnung' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Als eingereicht markieren' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('EUR');
    expect(page()).not.toContain('CHF');
  });

  it('refused: no unit and no gap in its place, and the next read of a return brings it', async () => {
    await show({ answer: (action, _i, nth) => (action === 'get_company_profile' ? (nth < 3 ? { ok: false, error: 'unexpected_error' } : companyProfile({ baseCurrency: 'EUR' })) : undefined) });
    const amount = () => document.querySelector('.vr-card .vr-head-amount')?.textContent ?? '';
    expect(page()).not.toMatch(/CHF|EUR/);
    expect(amount()).toMatch(/^\d/);
    await userEvent.click(document.querySelector('[data-period="2026-Q1"]') as HTMLElement);
    await rest();
    if (!amount().startsWith('EUR')) {
      await userEvent.click(document.querySelector('[data-period="2026-Q2"]') as HTMLElement);
      await rest();
    }
    expect(amount()).toMatch(/^EUR/);
  });

  it('on its way: the figures wait, nothing is printed in a guessed unit', async () => {
    const profile = gate();
    await show({ whole: false, hold: (action) => (action === 'get_company_profile' ? profile.until : undefined) });
    expect(document.querySelector('.vr-card')).not.toBeNull();
    expect(document.querySelector('.vr-head-amount')).toBeNull();
    expect(screen.queryByRole('rowheader', { name: '303' })).toBeNull();
    expect(page()).not.toContain('CHF');
    await profile.open();
    expect(document.querySelector('.vr-head-amount')).toHaveTextContent('CHF');
  });
});

it('the one-line head: from three problems on the state is its glyph, its word still read', async () => {
  await show({ drift: true });
  await userEvent.click(screen.getByRole('button', { name: /weichen um/ }));
  const line = document.querySelector('.vr-minihead') as HTMLElement;
  expect(line.querySelectorAll('.vr-chip')).toHaveLength(3);
  expect(line).toHaveAttribute('data-full');
  expect(line.querySelector('.vr-state-word')?.textContent).not.toBe('');
});

it('the narrow panel lies one tier below the drawers and dialogs, which stand before it in the document', () => {
  const docks = [...vatReturnCss.matchAll(/\.vr-dock\s*\{([^}]*position: fixed[^}]*)\}/g)];
  expect(docks).toHaveLength(1);
  expect(docks[0]![1]).toContain('z-index: calc(var(--t-z-overlay) - 1);');
});

it('a part whose own rows are hidden keeps its head on the ESTV form', async () => {
  // Only Ziffer 400 misses a receipt: it stands under «Vorsteuer», whose part begins with rows that are not shown.
  const { attached } = await show();
  attached.add('entry_6');
  await userEvent.click(document.querySelector('[data-period="2026-Q1"]') as HTMLElement);
  await rest();
  await userEvent.click(document.querySelector('[data-period="2026-Q2"]') as HTMLElement);
  await rest();
  await userEvent.click(screen.getByRole('button', { name: /Buchungen der Periode ohne Beleg/ }));
  await waitFor(() => expect(openId()).toBe('entry_4'));
  expect(screen.queryByRole('rowheader', { name: '383' })).toBeNull();
  expect(document.querySelector('.vr-estv-table tbody tr')).toHaveClass('vr-estv-part');
});

describe('what the agent’s panel can explain goes with the state of the period', () => {
  const to = async (period: string) => {
    await userEvent.click(document.querySelector(`[data-period="${period}"]`) as HTMLElement);
    await rest();
  };
  it('a period to file: its step and the match; none of it as a mark on the page', async () => {
    await show();
    await to('2026-Q2');
    expect(explains()).toEqual(['vatStep3', 'vatReconMatch']);
    expect(document.querySelectorAll('[data-explain^="vat"][data-quiet="false"]')).toHaveLength(0);
  });
  it('a running period, exported or not: the export step and that it runs', async () => {
    await show();
    await to('2026-Q3');
    expect(explains()).toEqual(['vatStep3', 'vatRunning', 'vatReconMatch']);
  });
  it('a difference whose bookings the panel names is not said to have no cause', async () => {
    await show({ drift: true });
    expect(explains()).not.toContain('vatReconOpen');
    expect(explains()).not.toContain('vatReconMatch');
  });
  const FILED = (action: string) => (action === 'vat_periods' ? filedFixture : undefined);
  it('a filed period: that it is filed, not that it runs', async () => {
    await show({ whole: false, answer: FILED });
    await to('2026-Q2');
    expect(explains()).toContain('vatFiled');
    expect(explains()).not.toContain('vatRunning');
  });
  it('a filed period whose return is refused has no figures to explain', async () => {
    await show({ whole: false, answer: (action) => FILED(action) ?? (action === 'vat_return' ? { ok: false, error: 'needs_vat_config' } : undefined) });
    await to('2026-Q2');
    expect(explains()).toEqual([]);
  });
});
