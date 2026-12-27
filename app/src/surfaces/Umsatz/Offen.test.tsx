// The card «Offen» on Umsatz (the pick «Row on the page», 23.12.2026): what a source leaves to a person, answered below its
// own row, booked in a second step. SYNTHETIC BY CONSTRUCTION: every source, number, day and amount is invented here; the
// shapes are the engine's (`settlement_readings`, `settlement_pair_questions`, `settlement_sale_questions`).
import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { I18nProvider } from '../../i18n';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { TillClientProvider } from '../../lib/client-context';
import { recordedOk } from '../../lib/test-support';
import { OpenQuestions } from './Offen';
import { answeredToBook, useQuestions, type Questions } from './questions';

const SHOP = { system: 'webshop', processor: 'kasse' };
const CARD = { system: 'kartona', processor: 'karten' };
const TABLE = 'table:1f';
const E = (events: number, amountMinor: number) => ({ events, amountMinor });
const side = (events: number, amountMinor: number) => ({ ...E(events, amountMinor), from: events === 0 ? null : '2026-10-01', to: events === 0 ? null : '2026-11-10' });
const stated = (answer: string, more: object = {}) => ({ answer, from: '2026-11-11', to: null, instead: ['producer'], reason: null, actor: 'user_1', at: '2026-12-20T09:00:00.000Z', ...more });

const readings = (answer: string | null = null, booked = false) => ({
  sources: [
    {
      ...SHOP,
      readings: [
        { reading: 'producer', door: 'producer', idColumns: null, onBooks: side(81, 605500), waiting: side(0, 0), outside: { ...E(0, 0), unseen: 0, months: [] }, counted: [{ month: '2026-10', ...E(81, 605500), toBook: E(0, 0) }], statement: null, sameAmountBefore: [] },
        {
          reading: TABLE, door: 'table', idColumns: null, onBooks: booked ? side(44, 319000) : side(0, 0), waiting: answer === null ? side(93, 687600) : side(0, 0),
          outside: answer === null ? { ...E(0, 0), unseen: 0, months: [] } : { ...E(49, 368600), unseen: 49, months: [{ month: '2026-10', ...E(49, 368600), unseen: 49 }] },
          counted: answer === null ? [] : [{ month: '2026-11', ...E(44, 319000), toBook: booked ? E(0, 0) : E(44, 319000) }],
          statement: answer === null ? null : stated(answer), sameAmountBefore: [],
        },
      ],
      asks: answer === null ? [TABLE] : [],
      toBook: answer === null || booked ? E(0, 0) : E(44, 319000),
      sharedDays: answer === null ? [{ day: '2026-11-08', sides: [{ reading: 'producer', ...E(3, 24700) }, { reading: TABLE, ...E(2, 15800) }] }, { day: '2026-11-09', sides: [{ reading: 'producer', ...E(1, 5000) }, { reading: TABLE, ...E(1, 5000) }] }] : [],
      history: [],
    },
  ],
  rows: null,
  preview: null,
});
const pairs = (answer: string | null = null, more: object = {}) => ({
  pairs: [{ source: CARD, other: SHOP, statement: answer === null ? null : stated(answer, { from: '2026-10-01' }), held: answer === null, found: { sameNumber: 70, sharedDays: 40, equalDays: 29 } }],
  waiting: answer === null ? [{ ...CARD, count: 140, list: [] }] : [],
  toBook: answer === null ? [] : [{ ...CARD, what: 'sales', ...E(140, 1032700) }, { ...CARD, what: 'invoices', ...E(1, 100000) }],
  pair: {
    source: CARD, other: SHOP, clearing: { source: '1095', other: '1096' }, sides: { source: { onBooks: side(0, 0), waiting: side(140, 1032700) }, other: { onBooks: side(81, 605500), waiting: side(0, 0) } },
    sameNumber: E(70, 533200), sharedDays: [],
    effect: { months: [{ month: '2026-10', payments: E(140, 1032700), own: { ...E(0, 0), vatMinor: 0 }, waiting: E(0, 0) }], booked: E(0, 0), noSale: [{ month: '2026-12', payments: E(1, 4000) }], bookedOtherwise: [] },
    preview: { ok: true, booked: 0 },
  },
  ...more,
});
const SALE = { eventId: 'k-inv', kind: 'sale', day: '2026-11-19', amountMinor: 100000, vatMinor: 7493, documents: [{ documentId: 'doc_1', type: 'invoice', number: 'R-2026-0047', status: 'issued', issueDate: '2026-11-02', currency: 'CHF', totalMinor: 100000, openMinor: 100000 }], paysMinor: 100000, restMinor: 0 };
const NO = { settlement_readings: { sources: [], rows: null, preview: null }, settlement_pair_questions: { pairs: [], waiting: [], toBook: [], pair: null }, settlement_sale_questions: { sources: [] }, list_drafted_actions: { actions: [] } };

type Answer = Record<string, unknown> | ((input: Record<string, unknown>) => Record<string, unknown>);
const WRITES = ['state_settlement_reading', 'state_settlement_pair', 'answer_settlement_sale', 'answer_settlement_rows', 'book_settlement_sales'];

function show(routes: Record<string, Answer>, { mayAnswer = true, phone = false } = {}) {
  const calls: { verb: string; input: Record<string, unknown> }[] = [];
  const live: Record<string, Answer> = { ...NO, ...routes };
  const transport: Transport = async (verb, input) => {
    calls.push({ verb, input });
    const a = live[verb];
    if (a === undefined) return { status: 404, body: { ok: false, error: 'not_found' } } as RestResponse;
    const body = typeof a === 'function' ? a(input) : a;
    return body['ok'] === false ? ({ status: 409, body } as RestResponse) : { status: 200, body: recordedOk({ ok: true, ...body }) };
  };
  function Page() {
    const read = useQuestions('ws_test', true, 0);
    const [open, setOpen] = useState<{ key: string; change: boolean } | null>(null);
    return <OpenQuestions workspaceId="ws_test" read={read} phone={phone} mayAnswer={mayAnswer} openKey={open} onOpenKey={setOpen} onChanged={() => undefined} onRules={() => undefined} say={() => undefined} />;
  }
  const view = render(
    <MemoryRouter>
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider initialLocale="de-CH">
          <WorkspaceProvider initialId="ws_test">
            <Page />
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>,
  );
  return { ...view, calls, live, writes: () => calls.filter((c) => WRITES.includes(c.verb)) };
}
const row = (text: RegExp) => screen.findByRole('button', { name: text, expanded: false });
const take = () => screen.getByRole('button', { name: 'Übernehmen' });

describe('Umsatz: the card «Offen»', () => {
  it('nothing left to a person: no card, no empty box', async () => {
    const { container, calls } = show({});
    await waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(4));
    expect(container.querySelector('.umsatz-open')).toBeNull();
  });

  it('which days a file counts: nothing is chosen beforehand, the answer waits for its day, shows its effect and books nothing', async () => {
    const user = userEvent.setup();
    const { writes, calls, live } = show({ settlement_readings: (i) => ({ ...readings(), preview: i['preview'] === undefined ? null : { takenIn: E(44, 319000), outside: E(49, 368600) } }) });
    await user.click(await row(/Welche Tage zählen aus dieser Datei/));
    for (const r of screen.getAllByRole('radio')) expect(r).not.toBeChecked();
    await user.click(take());
    await user.click(screen.getByRole('radio', { name: 'Diese Tage' }));
    expect(take()).toHaveAttribute('aria-disabled', 'true');
    await user.click(take());
    expect(writes()).toEqual([]);

    await user.click(screen.getByRole('radio', { name: 'Nur zum Vergleichen' }));
    await waitFor(() => expect(take()).not.toHaveAttribute('aria-disabled'));
    expect(screen.getByText("3'190.00")).toBeInTheDocument();
    expect(calls.at(-1)?.input['preview']).toMatchObject({ act: 'state_settlement_reading', reading: TABLE, answer: 'never' });
    live['state_settlement_reading'] = {};
    live['settlement_readings'] = readings('never');
    await user.click(take());
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]?.input).toMatchObject({ ...SHOP, reading: TABLE, answer: 'never', book: false });
    expect(writes()[0]?.input).not.toHaveProperty('readings');
    // The second step stands beside what it books.
    expect(await screen.findByRole('button', { name: "Buchen: 44, CHF 3'190.00" })).toBeInTheDocument();
  });

  it('«Buchen» sends exactly what stands on it; the payment of an invoice is a row of its own', async () => {
    const user = userEvent.setup();
    const { writes, live } = show({ settlement_pair_questions: pairs('payments'), book_settlement_sales: { booked: 140, refused: [] } });
    expect(await row(/Zahlungen von Rechnungen.*1 zu buchen/)).toBeInTheDocument();
    await user.click(await row(/Zeigt Kartona eigene Verkäufe/));
    expect(await screen.findByText(/Dezember 2026: 1 Zahlung, CHF 40.00, und kein gebuchter Verkauf bei Webshop/)).toBeInTheDocument();
    live['settlement_pair_questions'] = { ...pairs('payments'), toBook: [] };
    await user.click(screen.getByRole('button', { name: "Buchen: 140, CHF 10'327.00" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]?.input).toMatchObject({ ...CARD, what: 'sales', expect: E(140, 1032700) });
  });

  it('the pair: a day is asked for, and the answer goes to the source that shows payments', async () => {
    const user = userEvent.setup();
    const { writes, live } = show({ settlement_pair_questions: pairs(), state_settlement_pair: {} });
    await user.click(await row(/Zeigt Kartona eigene Verkäufe/));
    await user.click(await screen.findByRole('radio', { name: 'Webshop zeigt Zahlungen von Kartona' }));
    expect(take()).toHaveAttribute('aria-disabled', 'true');
    await user.click(screen.getByRole('radio', { name: 'Beide zeigen eigene Verkäufe' }));
    await waitFor(() => expect(take()).not.toHaveAttribute('aria-disabled'));
    live['settlement_pair_questions'] = pairs('own', { toBook: [] });
    await user.click(take());
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]?.input).toMatchObject({ ...CARD, others: [SHOP], answer: 'own', book: false });
  });

  it('a sale with the number of an invoice: said, then booked as the payment it is', async () => {
    const user = userEvent.setup();
    const { writes, live } = show({ settlement_sale_questions: { sources: [{ ...CARD, numbers: null, clearing: '1095', waiting: 1, list: [SALE], answered: [] }] }, answer_settlement_sale: {}, book_settlement_sales: { booked: 1, refused: [] } });
    await user.click(await row(/Zahlt dieser Verkauf die Rechnung R-2026-0047/));
    await user.click(screen.getByRole('radio', { name: 'Zahlt die Rechnung' }));
    expect(screen.getByText('Durchlaufkonto 1095')).toBeInTheDocument();
    live['settlement_sale_questions'] = NO.settlement_sale_questions;
    live['settlement_pair_questions'] = { ...NO.settlement_pair_questions, toBook: [{ ...CARD, what: 'invoices', ...E(1, 100000) }] };
    await user.click(take());
    await user.click(await screen.findByRole('button', { name: "Buchen: 1, CHF 1'000.00" }));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[0]?.input).toMatchObject({ ...CARD, eventIds: ['k-inv'], answer: 'pays_invoice', documentId: 'doc_1', book: false });
    expect(writes()[1]?.input).toMatchObject({ ...CARD, what: 'invoices', eventIds: ['k-inv'], expect: E(1, 100000) });
  });

  it('answered on an earlier visit and not booked: its own row, with the way to book it and the way back', async () => {
    const user = userEvent.setup();
    const { writes } = show({ settlement_sale_questions: { sources: [{ ...CARD, numbers: null, clearing: '1095', waiting: 0, list: [], answered: [SALE] }] }, settlement_pair_questions: { ...NO.settlement_pair_questions, toBook: [{ ...CARD, what: 'invoices', ...E(1, 100000) }] }, answer_settlement_sale: {} });
    await user.click(await row(/Zahlt dieser Verkauf die Rechnung R-2026-0047.*1 zu buchen/));
    expect(screen.queryByText('Zahlungen von Rechnungen')).toBeNull();
    expect(screen.getByRole('button', { name: "Buchen: 1, CHF 1'000.00" })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Antwort zurücknehmen' }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]?.input).toMatchObject({ ...CARD, eventIds: ['k-inv'], answer: 'withdraw' });
  });

  it('two sources, answered: what no number places is said at once for all, and what waits for the other file is not asked here', async () => {
    const user = userEvent.setup();
    const waits = (eventId: string, why: string, amountMinor: number) => ({ eventId, kind: 'sale', day: '2026-11-20', amountMinor, vatMinor: 0, why, others: [SHOP] });
    const { writes } = show({
      settlement_pair_questions: pairs('both', { toBook: [], waiting: [{ ...CARD, count: 3, list: [waits('k-1', 'number_is_id', 3000), waits('k-2', 'no_number', 4500), waits('k-3', 'reading_waits', 6000)] }] }),
      answer_settlement_sale: {},
    });
    await user.click(await row(/Zeigt Kartona eigene Verkäufe/));
    expect(await screen.findByText(/^1 Zahlung wartet: Der Verkauf dazu steht in einer Datei von Webshop/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: "20.11.2026, CHF 60.00: Zahlung" })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Alle 2, CHF 75.00: Zahlung' }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]?.input).toMatchObject({ ...CARD, eventIds: ['k-1', 'k-2'], answer: 'payment_of', of: SHOP, book: false });
  });

  it('two sources: what both have before the first day stands beside the answer, and a sale from before it can be said', async () => {
    const user = userEvent.setup();
    const base = pairs('payments', { toBook: [], waiting: [{ ...CARD, count: 1, list: [{ eventId: 'k-1', kind: 'sale', day: '2026-09-30', amountMinor: 3000, vatMinor: 0, number: '1002', why: 'before_day', others: [SHOP] }] }] });
    const periods = [{ period: '2026-Q3', from: '2026-07-01', to: '2026-09-30', ...E(2, 14000), vatMinor: 1049 }];
    const named = (what: string, eventIds: string[], more = {}) => ({ ...CARD, what, about: 'pair', others: [SHOP], ...E(eventIds.length, 7000 * eventIds.length), periods, eventIds, ...more });
    const bookedOtherwise = [named('own_as_payment', ['k-5', 'k-6']), named('payment_unplaced', ['k-7', 'k-8']), named('payment_numbered', ['k-9'], { about: 'invoice', others: [] }), named('booked_beside', ['z-1'], { system: 'dritte', processor: 'dritte' })];
    const effect = { ...base.pair.effect, bookedOtherwise, bothBefore: { day: '2026-10-01', source: E(12, 90000), other: E(14, 95000) } };
    const { writes } = show({ settlement_pair_questions: { ...base, pair: { ...base.pair, effect } }, answer_settlement_sale: {} });
    await user.click(await row(/Zeigt Kartona eigene Verkäufe/));
    expect(await screen.findByText("Vor dem 01.10.2026 haben beide Umsatz, und er bleibt so gebucht: 12 Verkäufe über CHF 900.00 von Kartona, 14 über CHF 950.00 von Webshop. Ist es dasselbe Geld, wähle einen früheren Tag.")).toBeInTheDocument();
    expect(screen.getByText(/^Schon als Zahlungen von Webshop gebucht, und nach der Antwort sind es eigene Verkäufe von Kartona\./)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '30.09.2026, CHF 30.00: Zahlung' }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]?.input).toMatchObject({ ...CARD, eventIds: ['k-1'], answer: 'payment_of', of: SHOP });
    // Booked as payments and open what they are: one word for all of them. What is named for an invoice or for another pair is not shown here.
    expect(screen.queryByText(/^Schon als Umsatz von/)).toBeNull();
    expect(screen.getAllByRole('button', { name: /^Alle 2, CHF 140\.00: / })).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Alle 2, CHF 140.00: Zahlung' }));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]?.input).toMatchObject({ ...CARD, eventIds: ['k-7', 'k-8'], answer: 'payment_of', of: SHOP, book: false });
  });

  it('what the booking refused is said in words', async () => {
    const user = userEvent.setup();
    show({ settlement_pair_questions: pairs('both', { toBook: [{ ...CARD, what: 'sales', ...E(140, 1032700) }] }), book_settlement_sales: { booked: 139, refused: [{ eventId: 'k-9', day: '2026-11-20', code: 'period_locked' }] } });
    await user.click(await row(/Zeigt Kartona eigene Verkäufe/));
    await user.click(await screen.findByRole('button', { name: "Buchen: 140, CHF 10'327.00" }));
    expect(await screen.findByText(/^1 Verkauf ist nicht gebucht: /)).toBeInTheDocument();
  });

  it('what a locked month refused keeps its line, with number, sum and button, until its own click books it', async () => {
    const user = userEvent.setup();
    const line = (events: number, minor: number) => pairs('both', { toBook: events === 0 ? [] : [{ ...CARD, what: 'sales', ...E(events, minor) }] });
    const left = [line(140, 1032700), line(1, 7300), line(1, 7300)];
    let n = 0;
    const { writes } = show({
      settlement_pair_questions: () => left[Math.min(n, 2)],
      book_settlement_sales: () => ((n += 1) === 1 ? { booked: 139, refused: [{ eventId: 'k-9', day: '2026-11-20', code: 'period_locked' }] } : { booked: 0, refused: [{ eventId: 'k-9', day: '2026-11-20', code: 'refs_truncated' }] }),
    });
    await user.click(await row(/Zeigt Kartona eigene Verkäufe/));
    await user.click(await screen.findByRole('button', { name: "Buchen: 140, CHF 10'327.00" }));
    await user.click(await screen.findByRole('button', { name: 'Buchen: 1, CHF 73.00' }));
    expect(await screen.findByText(/Wird mit der nächsten Datei gebucht/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Buchen: 1, CHF 73.00' })).toBeEnabled();
    expect(writes().map((w) => w.input.expect)).toEqual([E(140, 1032700), E(1, 7300)]);
  });

  it.each([
    ['vat_return_ready', 'Die MWST-Abrechnung dieser Zeit ist schon exportiert oder eingereicht'],
    ['a_code_of_tomorrow', null],
  ])('a refusal is never a raw key: %s', async (code, sentence) => {
    const user = userEvent.setup();
    show({ settlement_pair_questions: pairs('both', { toBook: [{ ...CARD, what: 'sales', ...E(140, 1032700) }] }), book_settlement_sales: { booked: 139, refused: [{ eventId: 'k-9', day: '2026-11-20', code }] } });
    await user.click(await row(/Zeigt Kartona eigene Verkäufe/));
    await user.click(await screen.findByRole('button', { name: "Buchen: 140, CHF 10'327.00" }));
    const said = await screen.findByText(/^1 Verkauf ist nicht gebucht: /);
    if (sentence !== null) expect(said).toHaveTextContent(sentence);
    expect(said.textContent).not.toContain('umsatz.why');
  });

  it('fees a locked month refused are a row of their own, with number and sum, and booked by their own click', async () => {
    const user = userEvent.setup();
    const fees = { ...CARD, what: 'fees', ...E(2, -1200) };
    const { writes } = show({ settlement_pair_questions: pairs('both', { toBook: [{ ...CARD, what: 'sales', ...E(140, 1032700) }, fees] }), book_settlement_sales: { booked: 1, refused: [{ eventId: 'x-fee', day: '2026-11-20', code: 'period_locked' }] } });
    await user.click(await row(/Gebühren und übrige Ereignisse/));
    await user.click(await screen.findByRole('button', { name: 'Buchen: 2, CHF -12.00' }));
    expect(writes()[0]?.input).toMatchObject({ ...CARD, what: 'fees', expect: { events: 2, amountMinor: -1200 } });
    expect(await screen.findByText(/^1 Ereignis ist nicht gebucht: /)).toBeInTheDocument();
  });

  it.each([
    ['the row is gone, the boxes stay above', true],
    ['the row stays, and a refused next try clears them', false],
  ])('refunds beyond what the customer had are booked, and the page says each: %s', async (_, gone) => {
    const user = userEvent.setup();
    const over = { code: 'refund_over_credit', customerId: 'c-1', currency: 'CHF', refundMinor: 10810, creditMinor: 0, overMinor: 10810 };
    const open = pairs('both', { toBook: [{ ...CARD, what: 'sales', ...E(140, 1032700) }] });
    let n = 0;
    show({
      settlement_pair_questions: () => (gone && n === 1 ? { ...open, pairs: [], toBook: [] } : open),
      book_settlement_sales: () => ((n += 1) === 1 ? { booked: 140, refused: [], refundOverCredit: [over, { ...over, overMinor: 500 }] } : { ok: false, error: 'period_locked' }),
    });
    await user.click(await row(/Zeigt Kartona eigene Verkäufe/));
    await user.click(await screen.findByRole('button', { name: "Buchen: 140, CHF 10'327.00" }));
    const boxes = () => screen.queryAllByRole('alert').flatMap((a) => (a.classList.contains('refund-over') ? [a.getAttribute('aria-label')] : []));
    await waitFor(() => expect(boxes()).toEqual(['CHF 108.10 zu viel', 'CHF 5.00 zu viel']));
    if (gone) return expect(screen.queryByRole('button', { name: /Zeigt Kartona/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: "Buchen: 140, CHF 10'327.00" }));
    await waitFor(() => expect(boxes()).toEqual([]));
  });

  it('no answer came back: the same click again is the same write; after an answer the next one is new', async () => {
    const user = userEvent.setup();
    let n = 0;
    const { writes } = show({ settlement_pair_questions: pairs('payments'), book_settlement_sales: () => ((n += 1) === 1 ? { ok: false, error: 'transport_error' } : n === 2 ? { ok: false, error: 'sales_changed', now: E(139, 1030000) } : { booked: 140, refused: [] }) });
    await user.click(await row(/Zeigt Kartona eigene Verkäufe/));
    const book = await screen.findByRole('button', { name: "Buchen: 140, CHF 10'327.00" });
    for (const k of [1, 2, 3]) {
      await user.click(book);
      await waitFor(() => expect(writes()).toHaveLength(k));
      await waitFor(() => expect(book).toBeEnabled());
      if (k < 3) expect(screen.getByRole('alert')).toBeInTheDocument();
    }
    const keys = writes().map((w) => w.input['idempotencyKey']);
    expect([keys[0] === keys[1], keys[1] === keys[2]]).toEqual([true, false]);
  });

  it('sales that are booked with their payout are never called booked by the answer', async () => {
    const user = userEvent.setup();
    const { live } = show({ settlement_readings: { ...NO.settlement_readings, withPayout: true }, settlement_pair_questions: pairs(), state_settlement_pair: {} });
    await user.click(await row(/Zeigt Kartona eigene Verkäufe/));
    await user.click(await screen.findByRole('radio', { name: 'Beide zeigen eigene Verkäufe' }));
    await waitFor(() => expect(take()).not.toHaveAttribute('aria-disabled'));
    live['settlement_pair_questions'] = pairs('own', { toBook: [] });
    await user.click(take());
    expect(await screen.findByText("140 zählen, CHF 10'327.00, gebucht mit der Auszahlung")).toBeInTheDocument();
    expect(screen.queryByText(/140 gebucht/)).toBeNull();
  });

  it('who may not book reads the facts and writes nothing', async () => {
    const user = userEvent.setup();
    const { writes } = show({ settlement_pair_questions: pairs('payments') }, { mayAnswer: false });
    await user.click(await row(/Zeigt Kartona eigene Verkäufe/));
    const book = await screen.findByRole('button', { name: "Buchen: 140, CHF 10'327.00" });
    for (const b of [book, screen.getByRole('button', { name: 'Antwort zurücknehmen' })]) {
      expect(b).toHaveAttribute('aria-disabled', 'true');
      await user.click(b);
    }
    expect((await screen.findAllByRole('tooltip')).length).toBeGreaterThan(0);
    expect(writes()).toEqual([]);
  });

  it('on a phone the name of a row stands above its figures', async () => {
    const user = userEvent.setup();
    const { container } = show({ settlement_readings: readings() }, { phone: true });
    await user.click(await row(/Welche Tage zählen aus dieser Datei/));
    const table = await screen.findByRole('table', { name: 'Tage, die beide zeigen' });
    expect(within(table).getByRole('rowheader', { name: '08.11.2026' })).toHaveAttribute('colspan', '4');
    expect(container.querySelectorAll('.is-name').length).toBeGreaterThan(0);
  });

  it('«Zu buchen» counts what was answered, without the source the review shows already', () => {
    const q = { readings: readings('days').sources, pairs: pairs('payments'), sales: [], proposals: [], withPayout: false } as unknown as Questions;
    expect(answeredToBook(q, null).map((a) => [a.source.system, a.n.events])).toEqual([['webshop', 44], ['kartona', 140], ['kartona', 1]]);
    expect(answeredToBook(q, CARD).map((a) => a.source.system)).toEqual(['webshop']);
    expect(answeredToBook(null, null)).toEqual([]);
  });
});
