/**
 * What TILL answers itself about open items (round 2412-3), against a transport whose replies change, fail and are refused
 * between opening the panel and asking: every figure is the engine's own, read when the question is asked; what is not known
 * is not said; a failed read is an error and a missing right is said as one. Invented figures.
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentDock } from '../../../app/agent/AgentDock';
import { AgentProvider, useAgentSees } from '../../../app/agent/store';
import { WorkspaceProvider } from '../../../app/workspace';
import { SurfaceHeader } from '../../../components/SurfaceHeader';
import { I18nProvider } from '../../../i18n';
import { TillClient, type Transport } from '../../../lib/client';
import { TillClientProvider } from '../../../lib/client-context';
import { PrefsProvider, PrefsStore } from '../../../lib/prefs';
import { claimsOf, debtorsOf, openedOf, waitingOf, type OpenedRow } from './answers';
import { openedAt } from './openedRow';
import type { CustomerRow, InvoiceRow } from '../views';
import worklist from '../list-open-items.worklist.fixture.json';
import { useOpenItemsAgent, type OpenQuestion } from './useOpenItemsAgent';

afterEach(cleanup);

const sum = (count = 0, baseMinor = 0, feeOnlyCount = 0, feeOnlyBaseMinor = 0) => ({ count, baseMinor, feeOnlyCount, feeOnlyBaseMinor });
const OLDEST = { number: 'R-2026-0007', documentId: 'doc-7', daysOverdue: 40, baseMinor: 100_000, feeOnly: false };
const aging = (claims: Record<string, unknown>) => ({ ok: true, asOf: '2026-06-10', baseCurrency: 'CHF', baseOverdueMinor: 0, claims: { overdue: { ...sum(), oldest: null, creditedBaseMinor: 0 }, dueOnDay: sum(), notDue: sum(), againstBaseMinor: 0, paidOutBaseMinor: 0, roundingBaseMinor: 0, ...claims } });
const LATE = aging({ overdue: { ...sum(3, 2_200_672), oldest: OLDEST, creditedBaseMinor: 21_620 }, dueOnDay: sum(2, 50_000) });
const SUMMARY = { ok: true, total: 62, visibleQueues: 4, top: [], routes: [], queues: [{ queueId: 'bank_lines_waiting', count: 28 }, { queueId: 'tasks_due', count: 34 }] };
const REFUSED = { status: 403, body: { ok: false, error: 'permission_denied', message: 'no' } };

type Reply = { status: number; body: unknown } | Error;
const ok = (body: unknown): Reply => ({ status: 200, body });
/** What each verb answers NOW: a test changes it while the panel stands open. */
let now: Record<string, Reply> = {};
const asked = vi.fn();

type Days = { from: string; to: string };
function Page({ questions, opened, revenue }: { questions: readonly OpenQuestion[]; opened: OpenedRow | null; revenue: Days | null }) {
  useOpenItemsAgent('ws-muster', questions, opened, revenue);
  useAgentSees('row', revenue !== null ? 'Umsatz' : opened === null ? null : (opened.number ?? 'Gasthof Adler'));
  return <SurfaceHeader title="Übersicht" />;
}

function show(questions: readonly OpenQuestion[], replies: Record<string, Reply>, opened: OpenedRow | null = null, revenue: Days | null = null, at = '/') {
  asked.mockClear();
  now = replies;
  const transport = (async (action: string, input: unknown) => {
    asked(action, input);
    const reply = now[action] ?? ok({ ok: true });
    if (reply instanceof Error) throw reply;
    return reply;
  }) as unknown as Transport;
  return render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws-muster">
          <PrefsProvider store={new PrefsStore(null, null, { useCache: false })}>
            <MemoryRouter initialEntries={[at]}>
              <AgentProvider dock>
                <main>
                  <Page questions={questions} opened={opened} revenue={revenue} />
                </main>
                <AgentDock />
              </AgentProvider>
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const panel = () => screen.getByRole('complementary', { name: 'Agent' });
const text = (x: Element | null) => [...(x?.childNodes ?? [])].filter((c) => !(c instanceof HTMLElement)).map((c) => c.textContent).join('');
const rows = (at: HTMLElement) =>
  [...at.querySelectorAll('.iask-fig')].map((x) => [text(x.querySelector('.iask-fig__label')), x.querySelector('.iask-fig__note')?.textContent, x.querySelector('.iask-fig__value')?.textContent].filter((p) => p !== undefined && p !== null).join(' | '));
const ask = async (q: string) => {
  await userEvent.click(await within(panel()).findByRole('button', { name: q }));
  const talk = within(panel()).getByRole('list', { name: 'Antworten' });
  await waitFor(() => expect(talk.querySelector(':scope > li > :not(.iask-me):not(.iask-dim)')).not.toBeNull());
  return talk.querySelector<HTMLElement>(':scope > li')!;
};
const open = () => userEvent.click(screen.getByRole('button', { name: 'Agent' }));

describe('the engine answers are read whole or not at all', () => {
  it('aging_report without the block, with half a number or with an oldest that contradicts the count is unreadable', () => {
    expect(claimsOf(LATE)?.overdue.count).toBe(3);
    expect(claimsOf({ ok: true, asOf: '2026-06-10', baseCurrency: 'CHF' })).toBeNull();
    expect(claimsOf(aging({ overdue: { ...sum(1.5, 10), oldest: OLDEST, creditedBaseMinor: 0 } }))).toBeNull();
    expect(claimsOf(aging({ overdue: { ...sum(1, Number.NaN), oldest: OLDEST, creditedBaseMinor: 0 } }))).toBeNull();
    expect(claimsOf(aging({ overdue: { ...sum(1, 10), oldest: null, creditedBaseMinor: 0 } }))).toBeNull();
    expect(claimsOf(aging({ overdue: { ...sum(1, 10, 2, 10), oldest: OLDEST, creditedBaseMinor: 0 } }))).toBeNull();
    expect(claimsOf({ ...LATE, ok: false })).toBeNull();
  });

  it('attention_summary: a part of the queues is no answer; a queue it does not list is not a zero', () => {
    expect(waitingOf(SUMMARY)).toEqual({ waiting: 62, bank: 28 });
    expect(waitingOf({ ...SUMMARY, queues: [] })).toEqual({ waiting: 62, bank: null });
    expect(waitingOf({ ...SUMMARY, total: null, queues: [] })).toEqual({ waiting: null, bank: null });
    expect(waitingOf({ ...SUMMARY, incomplete: true })).toBeNull();
    expect(waitingOf({ ...SUMMARY, failed: ['bank_lines_waiting'] })).toBeNull();
    expect(waitingOf({ ...SUMMARY, queues: [{ queueId: 'bank_lines_waiting', count: '28' }] })).toBeNull();
  });

  it('the work list: only rows that still owe and have a name or a number, the largest first', () => {
    const customers = [
      { customerName: 'Muster Kabel AG', baseOpenMinor: 50_000, claims: [] },
      { customerName: 'Beispiel GmbH', baseOpenMinor: 90_000, claims: [] },
      { customerName: 'Guthaben AG', baseOpenMinor: -7_000, claims: [] },
      { customerName: null, baseOpenMinor: 20_000, claims: [{ number: 'R-2026-0012' }] },
      { customerName: null, baseOpenMinor: 15_000, claims: [{ number: null }] },
    ].map((c) => ({ ...c, dueByCurrency: [{ currency: 'CHF', amountMinor: 1 }] }));
    // Nothing is asked of these: a Rappen of euro rounding, and a refund paid out that is not matched yet.
    customers.push({ customerName: 'Rappen AG', baseOpenMinor: 1, claims: [], dueByCurrency: [{ currency: 'EUR', amountMinor: 0 }] }, { customerName: 'Rückzahlung AG', baseOpenMinor: 99_000, claims: [], dueByCurrency: [] });
    const got = debtorsOf({ ok: true, asOf: '2026-06-10', baseCurrency: 'CHF', worklist: [{ customers: customers.slice(0, 2) }, { customers: customers.slice(2) }] });
    expect(got?.rows.map((x) => [x.name, x.baseMinor])).toEqual([['Beispiel GmbH', 90_000], ['Muster Kabel AG', 50_000], ['R-2026-0012', 20_000]]);
    expect(debtorsOf({ ok: true, asOf: '2026-06-10', baseCurrency: 'CHF' })).toBeNull();
    expect(debtorsOf({ ok: true, asOf: '2026-06-10', baseCurrency: 'CHF', worklist: [{ customers: [{ customerName: 'X', baseOpenMinor: 1.5, claims: [], dueByCurrency: [] }] }] })).toBeNull();
  });
});

describe('«Was ist überfällig?»', () => {
  it('reads the book\'s own today when asked, and says the engine\'s figures', async () => {
    show(['overdue'], { aging_report: ok(LATE) });
    await open();
    expect(asked).not.toHaveBeenCalledWith('aging_report', expect.anything());
    const li = await ask('Was ist überfällig?');
    expect(asked).toHaveBeenCalledWith('aging_report', { workspaceId: 'ws-muster' });
    expect(rows(li)).toEqual(["3 Rechnungen | CHF 22'006.72", "Am längsten | R-2026-0007, 40 Tage | 1'000.00", 'Gutschriften bereits abgezogen | CHF 216.20']);
    expect(within(li).getByRole('link', { name: /Am längsten/ }).getAttribute('href')).toBe('/documents/doc-7');
  });

  it('an invoice its credit note covers is not overdue: one line, and what the credit notes took off the tile\'s sum', async () => {
    show(['overdue'], { aging_report: ok(aging({ overdue: { ...sum(), oldest: null, creditedBaseMinor: 108_100 } })) });
    await open();
    expect(rows(await ask('Was ist überfällig?'))).toEqual(['Nichts ist überfällig.', "Gutschriften bereits abgezogen | CHF 1'081.00"]);
  });

  it('a difference that is not an amount taken off is not said', async () => {
    show(['overdue'], { aging_report: ok(aging({ overdue: { ...sum(), oldest: null, creditedBaseMinor: -500 } })) });
    await open();
    expect(rows(await ask('Was ist überfällig?'))).toEqual(['Nichts ist überfällig.']);
  });

  it('a paid invoice with its fee left is a fee, never an overdue invoice', async () => {
    show(['overdue'], { aging_report: ok(aging({ overdue: { ...sum(2, 110_100, 1, 2_000), oldest: { ...OLDEST, baseMinor: 2_000, feeOnly: true }, creditedBaseMinor: 0 } })) });
    await open();
    expect(rows(await ask('Was ist überfällig?'))).toEqual(["1 Rechnung | CHF 1'081.00", '1 Rechnung, nur noch Mahngebühren offen | CHF 20.00', 'Am längsten | R-2026-0007, fällig vor 40 Tagen, nur noch Mahngebühren offen | 20.00']);
  });

  it('says the figures of NOW: what changed since the panel opened is what is said', async () => {
    show(['overdue'], { aging_report: ok(LATE) });
    await open();
    now = { aging_report: ok(aging({})) };
    expect(rows(await ask('Was ist überfällig?'))).toEqual(['Nichts ist überfällig.']);
  });

  it('a right that is gone meanwhile is said as a missing right, with no figure', async () => {
    show(['overdue'], { aging_report: ok(LATE) });
    await open();
    now = { aging_report: REFUSED };
    expect(rows(await ask('Was ist überfällig?'))).toEqual(['Dafür fehlt dir das Recht.']);
  });

  it('a read that fails, throws or cannot be read is an error with its way to ask again, never a figure', async () => {
    for (const reply of [{ status: 500, body: { ok: false, error: 'unexpected_error', message: 'x' } }, new Error('offline'), ok({ ok: true, asOf: '2026-06-10', baseCurrency: 'CHF' })]) {
      show(['overdue'], { aging_report: reply });
      await open();
      const li = await ask('Was ist überfällig?');
      expect(rows(li)).toEqual([]);
      expect(within(li).getByRole('button', { name: 'Erneut versuchen' })).toBeTruthy();
      cleanup();
    }
  });
});

describe('«Was ist heute zu tun?»', () => {
  it('says what waits and what is due today, each from the engine, read when asked', async () => {
    show(['today'], { attention_summary: ok(SUMMARY), aging_report: ok(LATE) });
    await open();
    expect(rows(await ask('Was ist heute zu tun?'))).toEqual(['Pendenzen | 62', 'Bankzeilen | 28', 'Heute fällig | 2']);
  });

  it('a fee that falls due today is not an invoice due today', async () => {
    show(['today'], { attention_summary: ok(SUMMARY), aging_report: ok(aging({ dueOnDay: sum(1, 2_000, 1, 2_000) })) });
    await open();
    expect(rows(await ask('Was ist heute zu tun?'))).toEqual(['Pendenzen | 62', 'Bankzeilen | 28', 'Heute fällig | 0']);
  });

  it('never says zero for what it does not know: no bank row without its queue, no due row without the right', async () => {
    show(['today'], { attention_summary: ok({ ...SUMMARY, total: 3, queues: [{ queueId: 'tasks_due', count: 3 }] }), aging_report: REFUSED });
    await open();
    expect(rows(await ask('Was ist heute zu tun?'))).toEqual(['Pendenzen | 3']);
  });

  it('nothing the person may see: one line, no figure and no day', async () => {
    show(['today'], { attention_summary: ok({ ...SUMMARY, total: null, queues: [] }), aging_report: REFUSED });
    await open();
    expect(rows(await ask('Was ist heute zu tun?'))).toEqual(['Für heute steht nichts an, das du sehen darfst.']);
  });

  it('a part of the answer is no answer: a summary that is incomplete, or an open-items read that failed, is an error', async () => {
    for (const replies of [
      { attention_summary: ok({ ...SUMMARY, incomplete: true }), aging_report: ok(LATE) },
      { attention_summary: ok(SUMMARY), aging_report: { status: 500, body: { ok: false, error: 'unexpected_error', message: 'x' } } },
      { attention_summary: new Error('offline'), aging_report: ok(LATE) },
    ] as Record<string, Reply>[]) {
      show(['today'], replies);
      await open();
      const li = await ask('Was ist heute zu tun?');
      expect(rows(li)).toEqual([]);
      expect(within(li).getByRole('button', { name: 'Erneut versuchen' })).toBeTruthy();
      cleanup();
    }
  });
});

describe('«Wer schuldet am meisten?»', () => {
  const list = (customers: unknown[]) => ok({ ok: true, asOf: '2026-06-10', baseCurrency: 'CHF', worklist: [{ customers }] });
  const row = (customerName: string, baseOpenMinor: number) => ({ customerName, baseOpenMinor, claims: [], dueByCurrency: baseOpenMinor > 0 ? [{ currency: 'CHF', amountMinor: baseOpenMinor }] : [] });

  it('the three largest of the work list\'s own rows, after their credits', async () => {
    show(['debtors'], { list_open_items: list([row('Muster Kabel AG', 50_000), row('Beispiel GmbH', 90_000), row('Vier AG', 10_000), row('Atelier Feldmann', 70_000), row('Guthaben AG', -5_000)]) });
    await open();
    const li = await ask('Wer schuldet am meisten?');
    expect(asked).toHaveBeenCalledWith('list_open_items', { workspaceId: 'ws-muster', worklist: true });
    expect(rows(li)).toEqual(['Beispiel GmbH | 900.00', 'Atelier Feldmann | 700.00', 'Muster Kabel AG | 500.00']);
  });

  it('names the invoice and leads to it only where the figure is that one invoice, and names the currency beside another one', async () => {
    const owed = (documentId: string, number: string, dueMinor: number, currency = 'CHF') => ({ documentId, number, dueMinor, currency, reminder: { level: 0 } });
    const paper = (documentId: string, dunningFeeMinor = 0) => ({ kind: 'document', direction: 'incoming', documentId, dunningFeeMinor });
    const customers = [
      { ...row('Gasthof Adler', 90_000), claims: [owed('doc-26', 'R-2026-0026', 90_000)], credits: [] },
      { ...row('Rialto Bar GmbH', 80_000), claims: [owed('doc-1', 'R-2026-0001', 50_000), owed('doc-2', 'R-2026-0002', 30_000)], credits: [] },
      { ...row('Café Sternen', 70_000), claims: [owed('doc-3', 'R-2026-0003', 80_000), { documentId: 'doc-g', number: 'G-2026-0001', dueMinor: -10_000, currency: 'CHF', reminder: null }], credits: [{ currency: 'CHF', amountMinor: 10_000 }] },
    ];
    const reply = (rows_: unknown[]) => ok({ ok: true, asOf: '2026-06-10', baseCurrency: 'CHF', items: [paper('doc-26'), paper('doc-1'), paper('doc-2'), paper('doc-3'), paper('doc-4', 2_000), paper('doc-5')], worklist: [{ customers: rows_ }] });
    show(['debtors'], { list_open_items: reply(customers) });
    await open();
    const li = await ask('Wer schuldet am meisten?');
    expect(rows(li).map((x) => x.replace(/\s+/g, ' '))).toEqual(['Gasthof Adler | R-2026-0026 | 900.00', 'Rialto Bar GmbH | 800.00', 'Café Sternen | 700.00']);
    expect(within(li).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/documents/doc-26']);
    cleanup();
    // Only a reminder fee is left; and an invoice in euros, whose figure is in francs.
    show(['debtors'], { list_open_items: reply([{ ...row('Bistro Central', 2_000), claims: [owed('doc-4', 'R-2026-0004', 2_000)], credits: [] }, { ...row('Muster SARL', 101_744), claims: [owed('doc-5', 'R-2026-0005', 108_100, 'EUR')], credits: [] }]) });
    await open();
    const other = await ask('Wer schuldet am meisten?');
    expect(rows(other)).toEqual(["Muster SARL | CHF 1'017.44", 'Bistro Central | 20.00']);
    expect(within(other).queryByRole('link')).toBeNull();
  });

  it('a page that stands on another day says that the answer is of today', async () => {
    show(['debtors'], { list_open_items: list([row('Beispiel GmbH', 90_000)]) }, null, null, '/open-items?asOf=2026-03-31');
    await open();
    expect(rows(await ask('Wer schuldet am meisten?'))).toEqual(['Beispiel GmbH | 900.00', 'Stand heute. Die Seite zeigt den 31.03.2026.']);
  });

  it('nobody owes', async () => {
    show(['debtors'], { list_open_items: list([row('Guthaben AG', -5_000)]) });
    await open();
    expect(rows(await ask('Wer schuldet am meisten?'))).toEqual(['Nach Abzug der Guthaben schuldet niemand etwas.']);
  });

  it('a right that is gone meanwhile is said as a missing right', async () => {
    show(['debtors'], { list_open_items: list([row('Beispiel GmbH', 90_000)]) });
    await open();
    now = { list_open_items: REFUSED };
    expect(rows(await ask('Wer schuldet am meisten?'))).toEqual(['Dafür fehlt dir das Recht.']);
  });
});

describe('«Woraus entsteht der Umsatz?»', () => {
  const DAYS = { from: '2026-01-01', to: '2026-12-31' };
  const line = (number: string, name: string, amountMinor: unknown) => ({ key: number, account: { id: number, number, name, type: 'income' }, amountMinor });
  const statement = (lines: unknown[], subtotalMinor: unknown) => ok({ ok: true, baseCurrency: 'CHF', sections: [{ key: 'materialaufwand', lines: [], subtotalMinor: -5 }, { key: 'netto_erloese', lines, subtotalMinor }] });

  it('names each account and the engine’s own sum, on the days of the box', async () => {
    show(['today'], { income_statement: statement([line('3200', 'Handelserlöse', 7_140_280), line('3400', 'Dienstleistungserlöse', 2_167_625), line('3805', 'Verluste Forderungen', -10_000)], 9_297_905) }, null, DAYS);
    await open();
    expect(asked).not.toHaveBeenCalledWith('income_statement', expect.anything());
    const li = await ask('Woraus entsteht der Umsatz?');
    expect(asked).toHaveBeenCalledWith('income_statement', { workspaceId: 'ws-muster', periodStart: '2026-01-01', periodEnd: '2026-12-31' });
    expect(rows(li)).toEqual(["3200 Handelserlöse | 71'402.80", "3400 Dienstleistungserlöse | 21'676.25", '3805 Verluste Forderungen | −100.00', "Zusammen | 01.01.2026 bis 31.12.2026 | CHF 92'979.05"]);
    expect(li).toHaveTextContent('−100.00');
  });

  it('goes with the cross; a missing right and an unreadable answer are said as such', async () => {
    show(['today'], { income_statement: REFUSED }, null, DAYS);
    await open();
    expect(rows(await ask('Woraus entsteht der Umsatz?'))).toEqual(['Dafür fehlt dir das Recht.']);
    now = { income_statement: statement([line('3200', 'Handelserlöse', 1.5)], 1) };
    cleanup();
    show(['today'], { income_statement: statement([line('3200', 'Handelserlöse', 1.5)], 1) }, null, DAYS);
    await open();
    expect(await ask('Woraus entsteht der Umsatz?')).toHaveTextContent('Erneut versuchen');
    cleanup();
    show(['today'], {}, null, DAYS);
    await open();
    await userEvent.click(within(panel()).getByRole('button', { name: 'Umsatz weglassen' }));
    expect(within(panel()).queryByRole('button', { name: 'Woraus entsteht der Umsatz?' })).toBeNull();
    expect(within(panel()).getByRole('button', { name: 'Was ist heute zu tun?' })).toBeTruthy();
  });
});

describe('which questions a page offers', () => {
  it('only the ones it names, and none without a company', async () => {
    show(['today'], {});
    await open();
    expect(within(panel()).queryByRole('button', { name: 'Was ist überfällig?' })).toBeNull();
    expect(within(panel()).getByRole('button', { name: 'Was ist heute zu tun?' })).toBeTruthy();
  });
});

describe('the opened row', () => {
  const MUSTER: OpenedRow = { documentId: 'doc-26', number: 'R-2026-0026', customerId: 'c-1' };
  const item = (more: Record<string, unknown>) => ({ kind: 'document', direction: 'incoming', documentId: null, paymentId: null, issueDate: null, customerId: 'c-1', currency: 'CHF', openMinor: 0, dunningFeeMinor: 0, creditedDocumentId: null, ...more });
  const claim = (more: Record<string, unknown>) => ({ documentId: null, paymentId: null, number: null, dueDate: null, daysOverdue: 0, currency: 'CHF', dueMinor: 0, baseDueMinor: 0, runId: null, reminder: null, ...more });
  const OPEN = claim({ documentId: 'doc-26', number: 'R-2026-0026', dueDate: '2026-05-20', daysOverdue: 21, dueMinor: 1_097_215, reminder: { level: 1, on: '2026-06-05', drafted: null, next: null } });
  const NOTE = claim({ documentId: 'doc-g4', number: 'G-2026-0004', dueMinor: -80_000 });
  const PAID_IN = claim({ paymentId: 'pay-1', dueMinor: -40_000 });
  const PAID_OUT = claim({ paymentId: 'pay-2', dueMinor: 10_000 });
  const ITEMS = [
    item({ documentId: 'doc-26', issueDate: '2026-04-20' }),
    item({ documentId: 'doc-g4', issueDate: '2026-06-01' }),
    item({ kind: 'on_account', paymentId: 'pay-1', issueDate: '2026-06-02' }),
    item({ kind: 'on_account', direction: 'outgoing', paymentId: 'pay-2', issueDate: '2026-06-03' }),
  ];
  const list = (claims: unknown[], credits: unknown[] = [], more: Record<string, unknown> = {}, items: unknown[] = ITEMS) =>
    ok({ ok: true, asOf: '2026-06-10', baseCurrency: 'CHF', items, worklist: [{ step: 'reminded', customers: [{ customerId: 'c-2', customerName: 'Beispiel GmbH', claims: [claim({ documentId: 'doc-x', dueMinor: -999, number: 'G-X' })], credits: [{ currency: 'CHF', amountMinor: 999 }] }, { customerId: 'c-1', customerName: 'Gasthof Adler', claims, credits, ...more }] }] });

  it('says what happened to the invoice, with the credit of this customer that no invoice uses', async () => {
    show(['debtors', 'overdue'], { list_open_items: list([OPEN, NOTE, PAID_IN, PAID_OUT], [{ currency: 'CHF', amountMinor: 110_000 }]) }, MUSTER);
    await open();
    expect(asked).not.toHaveBeenCalledWith('list_open_items', expect.anything());
    expect(rows(await ask('Was ist mit R-2026-0026 passiert?'))).toEqual([
      'Gestellt | 20.04.2026',
      'Fällig | 20.05.2026',
      '1. Mahnung | 05.06.2026',
      "Guthaben | noch nicht zugewiesen | CHF 1'100.00",
      "Offen | seit 21 Tagen fällig | CHF 10'972.15"
    ]);
  });

  it('lists the credits with their day and the engine’s sum', async () => {
    show(['debtors'], { list_open_items: list([OPEN, NOTE, PAID_IN, PAID_OUT], [{ currency: 'CHF', amountMinor: 110_000 }]) }, MUSTER);
    await open();
    const li = await ask('Welche Guthaben gibt es?');
    expect(li).toHaveTextContent('Gutschrift G-2026-0004');
    // The number stands in a piece of its own, so that it never breaks.
    expect(rows(li)).toEqual([
      'Gutschrift  | 01.06.2026 | 800.00',
      'Zahlung, noch nicht zugewiesen | 02.06.2026 | 400.00',
      'Auszahlung, noch nicht zugewiesen | 03.06.2026 | −100.00',
      "Noch nicht zugewiesen | CHF 1'100.00"
    ]);
  });

  it('paid meanwhile, set off whole, not due yet, due today, in another currency, without a reminder day', async () => {
    const say = async (own: unknown[], more: Record<string, unknown> = {}) => {
      show(['debtors'], { list_open_items: list(own, [], more) }, MUSTER);
      await open();
      const got = rows(await ask('Was ist mit R-2026-0026 passiert?'));
      cleanup();
      return got;
    };
    expect(await say([])).toEqual(['Darauf ist nichts mehr offen.']);
    expect(await say([{ ...OPEN, dueMinor: -500 }])).toEqual(['Darauf ist nichts mehr offen.']);
    const calm = { level: 0, on: null, drafted: null, next: null };
    expect((await say([{ ...OPEN, dueDate: '2026-06-20', daysOverdue: 0, reminder: calm }])).slice(-1)).toEqual(["Offen | noch nicht fällig | CHF 10'972.15"]);
    expect((await say([{ ...OPEN, dueDate: '2026-06-10', daysOverdue: 0, reminder: calm }])).slice(-1)).toEqual(["Offen | heute fällig | CHF 10'972.15"]);
    expect(await say([{ ...OPEN, currency: 'EUR', daysOverdue: 1, reminder: { ...calm, level: 2 } }])).toEqual(['Gestellt | 20.04.2026', 'Fällig | 20.05.2026', '2. Mahnung', "Offen | seit 1 Tag fällig | EUR 10'972.15"]);
  });

  it('only a reminder fee left is no overdue invoice', async () => {
    show(['debtors'], { list_open_items: list([{ ...OPEN, dueMinor: 2_000 }], [], {}, [item({ documentId: 'doc-26', issueDate: '2026-04-20', dunningFeeMinor: 2_000 })]) }, MUSTER);
    await open();
    expect(rows(await ask('Was ist mit R-2026-0026 passiert?')).slice(-1)).toEqual(['Offen | nur noch Mahngebühren | CHF 20.00']);
  });

  it('what is left over on an invoice is no credit note and has no day', async () => {
    const released = claim({ documentId: 'doc-1', number: 'R-2026-0001', dueMinor: -500 });
    const over = claim({ documentId: 'doc-2', number: 'R-2026-0002', dueMinor: -1_000, reminder: { level: 0, on: null, drafted: null, next: null } });
    const items = [item({ kind: 'on_account', documentId: 'doc-1', issueDate: '2026-06-01' }), item({ documentId: 'doc-2', issueDate: '2026-06-02' })];
    show(['debtors'], { list_open_items: list([released, over], [{ currency: 'CHF', amountMinor: 1_500 }], {}, items) }, { documentId: null, number: null, customerId: 'c-1' });
    await open();
    const li = await ask('Welche Guthaben gibt es?');
    expect(li).toHaveTextContent('Guthaben aus R-2026-0001');
    expect(li).not.toHaveTextContent('Gutschrift');
    expect(rows(li)).toEqual(['Guthaben aus  | 5.00', 'Guthaben aus  | 10.00', 'Noch nicht zugewiesen | CHF 15.00']);
  });

  it('a credit note its open invoice has taken off is said as that, never as no credit', async () => {
    const items = [item({ documentId: 'doc-26', number: 'R-2026-0026', openMinor: 108_100 }), item({ documentId: 'doc-g1', number: 'G-2026-0001', direction: 'outgoing', openMinor: -21_620, creditedDocumentId: 'doc-26' })];
    show(['debtors'], { list_open_items: list([OPEN], [], {}, items) }, { documentId: null, number: null, customerId: 'c-1' });
    await open();
    const li = await ask('Welche Guthaben gibt es?');
    expect(li).toHaveTextContent(/^.*Kein Guthaben ist mehr frei\..*Gutschrift G-2026-0001.*bei R-2026-0026 schon abgezogen.*CHF 216\.20/);
  });

  it('an invoice credited beyond what was open names that money once', async () => {
    const items = [item({ documentId: 'doc-26', number: 'R-2026-0026', openMinor: 8_100 }), item({ documentId: 'doc-g1', number: 'G-2026-0001', direction: 'outgoing', openMinor: -108_100, creditedDocumentId: 'doc-26' })];
    show(['debtors'], { list_open_items: list([{ ...OPEN, dueMinor: -100_000 }], [{ currency: 'CHF', amountMinor: 100_000 }], {}, items) }, MUSTER);
    await open();
    expect(rows(await ask('Welche Guthaben gibt es?'))).toEqual(['Guthaben aus  | 1\'000.00', 'Noch nicht zugewiesen | CHF 1\'000.00']);
  });

  it('an invoice without a customer borrows nobody’s credit; no credit is said as none; a failed or refused read as such', async () => {
    show(['debtors'], { list_open_items: list([OPEN], [], { customerId: null, customerName: null }) }, { ...MUSTER, customerId: null });
    await open();
    expect(rows(await ask('Welche Guthaben gibt es?'))).toEqual(['Dieser Kunde hat kein Guthaben.']);
    now = { list_open_items: REFUSED };
    expect(rows(await ask('Was ist mit R-2026-0026 passiert?'))).toEqual(['Dafür fehlt dir das Recht.']);
    cleanup();
    show(['debtors'], { list_open_items: new Error('offline') }, MUSTER);
    await open();
    expect(await ask('Was ist mit R-2026-0026 passiert?')).toHaveTextContent('Erneut versuchen');
  });

  it('a customer’s row asks for the credits only, and no open row asks for neither', async () => {
    show(['debtors'], {}, { documentId: null, number: null, customerId: 'c-1' });
    await open();
    expect(within(panel()).getByRole('button', { name: 'Welche Guthaben gibt es?' })).toBeInTheDocument();
    expect(within(panel()).queryByRole('button', { name: /passiert\?$/ })).toBeNull();
    cleanup();
    show(['debtors'], {}, null);
    await open();
    expect(within(panel()).queryByRole('button', { name: 'Welche Guthaben gibt es?' })).toBeNull();
  });

  it('on the engine’s own answer: every open claim is read, and the listed credits add up to its sums per currency', () => {
    const body = worklist as unknown as { worklist: { customers: { customerId: string | null; claims: { documentId: string | null; number: string | null; dueMinor: number; reminder: unknown }[] }[] }[] };
    let read = 0;
    for (const c of body.worklist.flatMap((g) => g.customers))
      for (const x of c.claims) {
        const facts = openedOf({ documentId: x.reminder === null ? null : x.documentId, number: x.number, customerId: c.customerId })(body);
        if (x.reminder === null && c.customerId === null) continue;
        expect(facts).not.toBeNull();
        if (x.reminder !== null && x.dueMinor > 0) expect(facts!.invoice?.dueMinor).toBe(x.dueMinor);
        const sums = new Map<string, number>();
        for (const k of facts!.credits) sums.set(k.currency, (sums.get(k.currency) ?? 0) + k.minor);
        expect([...sums].filter(([, n]) => n !== 0).sort()).toEqual(facts!.creditSums.map((s) => [s.currency, s.minor]).sort());
        read += 1;
      }
    expect(read).toBeGreaterThan(3);
  });

  it('finds the row by its key: an invoice, a customer, a customer who only has credit, or none', () => {
    const invoices = [{ key: 'doc-26', documentId: 'doc-26', number: 'R-2026-0026', customerId: 'c-1' }] as unknown as InvoiceRow[];
    const customers = [{ key: 'c-1', customerId: 'c-1' }, { key: 'pay-9', customerId: null }] as unknown as CustomerRow[];
    expect(openedAt('doc-26', invoices, customers)).toEqual(MUSTER);
    expect(openedAt('c-1', invoices, customers)).toEqual({ documentId: null, number: null, customerId: 'c-1' });
    expect(openedAt('credit:c-1', invoices, customers)).toEqual({ documentId: null, number: null, customerId: 'c-1' });
    expect(openedAt('pay-9', invoices, customers)).toBeNull();
    expect(openedAt(null, invoices, customers)).toBeNull();
  });
});
