/**
 * «Bank per 31.12.» of a year (G22 §12): every state of a line, both layouts and both sizes, what a figure, a
 * confirmation and their way back send, and what stands when nobody may write. Every company, bank and amount is invented.
 */
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { axe } from 'jest-axe';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CAP, CapabilitiesContext } from '../../lib/capabilities';
import { TillClient, type Err } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { installMemoryStorage } from '../../lib/test-support';
import type { ClosingActs, ItemWrite } from './acts';
import { BankBalances } from './BankBalances';
import { checklist, item, step, year } from './fixtures';
import { parsePeriodView, type PeriodView, type StepView } from './model';

installMemoryStorage();
afterEach(() => vi.unstubAllGlobals());

type Line = Record<string, unknown>;

const main: Line = { account: '1020', name: 'Geschäftskonto', currency: 'CHF', banks: [{ bankAccountId: 'ba_1', name: 'Bank Aarewil', iban: 'CH8599999900000412790' }], booksMinor: 4821035, bankMinor: 4821035, from: 'statement', status: 'equal' };
const euro: Line = { account: '1025', name: 'Eurokonto', currency: 'EUR', banks: [{ bankAccountId: 'ba_2', name: 'Bank Aarewil', iban: null }], booksMinor: 648020, status: 'missing' };
/** Typed while another bank account stood on the line. */
const lapsed: Line = { ...euro, proposal: { minor: 648020, by: 'u_1', byKind: 'member', byName: 'Lea Muster', at: '2026-03-14T09:00:00.000Z' } };
const typed: Line = { ...euro, bankMinor: 648020, from: 'typed', status: 'equal', by: 'u_1', byKind: 'member', byName: 'Lea Muster', at: '2026-03-14T09:00:00.000Z' };
const dollar: Line = { account: '1026', name: 'Dollarkonto', currency: 'USD', banks: [{ bankAccountId: 'ba_3', name: 'Sparkasse Lindental', iban: null }], bankMinor: 215000, from: 'statement', status: 'unclear' };
const confirmed: Line = { ...dollar, status: 'confirmed', by: 'u_1', byKind: 'member', byName: 'Lea Muster', at: '2026-03-14T09:00:00.000Z', note: 'Auszug liegt bei' };
const differs: Line = { ...euro, bankMinor: 636020, from: 'statement', status: 'differs', typedMinor: 648020, openBankLines: 1 };
const quiet: Line = { account: '1029', name: 'Depotkonto', currency: 'CHF', banks: [], booksMinor: 0, status: 'missing', quiet: true };

/** What the engine does with the words of one line, enough of it to answer the page. */
function say(lines: Line[], ref: string): Line[] {
  const [account, currency, word, ...more] = ref.split(' ');
  return lines.map((l) => {
    if (l.account !== account || l.currency !== currency) return l;
    if (word === 'ok') return { ...l, status: 'confirmed', by: 'studio', byKind: 'studio', byName: null, at: '2026-12-22T09:00:00.000Z' };
    if (word === 'open') return { ...l, status: 'unclear' };
    if (word === 'empty') return { ...l, proposal: undefined, bankMinor: undefined, from: undefined, status: l.booksMinor === undefined ? 'unclear' : 'missing' };
    const minor = Math.round(Number(word) * 100);
    return { ...l, proposal: undefined, bankMinor: minor, from: 'typed', status: l.booksMinor === undefined ? (more[0] === 'ok' ? 'confirmed' : 'unclear') : minor === l.booksMinor ? 'equal' : 'differs' };
  });
}

interface Options {
  layout?: 'row' | 'panel';
  phone?: boolean;
  can?: boolean;
  sealed?: boolean;
  waiting?: boolean;
  skipped?: boolean;
  /** The engine found no line to compare. */
  none?: boolean;
  refuse?: (w: ItemWrite) => Err | null;
  locale?: 'en' | 'de-CH';
}

function Where() {
  const l = useLocation();
  return <span data-testid="where">{`${l.pathname}${l.search}`}</span>;
}

function show(first: Line[], o: Options = {}) {
  if (o.phone) vi.stubGlobal('matchMedia', (query: string) => ({ matches: /767|1199/.test(query), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  const written: ItemWrite[] = [];
  const store = new PrefsStore(null, null, { useCache: false });
  store.seed('closing.bank_check_layout', o.layout ?? 'row');

  function Page() {
    const [lines, setLines] = useState(first);
    const [skipped, setSkipped] = useState(o.skipped === true);
    const [dock, setDock] = useState<HTMLElement | null>(null);
    const done = !skipped && o.none !== true && lines.every((l) => l.quiet === true || l.status === 'equal' || l.status === 'confirmed');
    const view = parsePeriodView(year('2025', {
      today: '2026-12-22', phase: o.sealed ? 'hard' : 'open',
      lock: o.sealed ? { scope: 'year', kind: 'hard', reason: 'year_close', lockedAt: '2026-04-01T09:00:00.000Z', by: { kind: 'studio', name: null } } : null,
      steps: [step('bank_balance', o.waiting ? 'waiting' : done ? 'done' : 'open', done ? 'complete' : 'items_open', { itemIds: ['bank_balance_matches', 'bank_balance_typed'] })],
      checklist: checklist('2025', [item('bank_balance_matches', { ownerKind: 'system', evidenceKind: 'validation', status: skipped ? 'skipped' : done ? 'done' : 'open', validationResult: { key: 'bank_balance_matches', result: done ? 'pass' : 'unavailable', formula: 'f', figures: { asOf: '2025-12-31', lines }, explanation: '', hash: 'h' } })]),
    })) as PeriodView;
    const acts: ClosingActs = {
      working: false, refusal: null, complete: () => undefined, skip: () => undefined, reopen: () => undefined, run: () => undefined, changed: () => undefined,
      write: async (w) => {
        written.push(w);
        const no = o.refuse?.(w) ?? null;
        if (no !== null) return no;
        if (w.verb === 'checklist_item_complete') setLines((x) => say(x, (w.input.evidence as { ref: string }).ref));
        else setSkipped(w.verb === 'checklist_item_skip');
        return null;
      },
    };
    return (
      <>
        <BankBalances workspaceId="ws_a" view={view} step={view.steps[0] as StepView} locked={null} here="/abschluss?period=2025&step=bank_balance" acts={acts} dock={dock} />
        <div ref={setDock} />
        <Where />
      </>
    );
  }
  const utils = render(
    <MemoryRouter initialEntries={['/abschluss']}>
      <TillClientProvider client={new TillClient(async () => ({ status: 404, body: { ok: false, error: 'unknown_action' } }))}>
        <WorkspaceProvider initialId="ws_a"><PrefsProvider store={store}>
          <I18nProvider initialLocale={o.locale ?? 'en'}>
            <CapabilitiesContext.Provider value={{ whoami: null, can: (c) => c !== CAP.manageChecklists || o.can !== false, refresh: () => undefined }}>
              <Page />
            </CapabilitiesContext.Provider>
          </I18nProvider>
        </PrefsProvider></WorkspaceProvider>
      </TillClientProvider>
    </MemoryRouter>,
  );
  const refs = () => written.map((w) => (w.verb === 'checklist_item_complete' ? (w.input.evidence as { ref: string }).ref : w.verb));
  return { ...utils, written, refs, user: userEvent.setup() };
}

const point = () => screen.getByRole('button', { name: /Bank statement at the period end matches/ });
const field = (name = /1025 Eurokonto, EUR/) => screen.getByRole<HTMLInputElement>('textbox', { name });
const row = (account: string) => screen.getByRole('rowheader', { name: new RegExp(`^${account}`) }).closest('tr') as HTMLElement;
const heads = () => [...document.querySelectorAll('.clo-bank__lines .hf-sort__label')].map((h) => h.textContent);

describe('the bank balances of a year, what a line says', () => {
  it('an open one: the point counts it, its field waits in its currency, no difference column', () => {
    show([main, euro]);
    expect(point()).toHaveTextContent('1 of 2 open');
    expect(point()).toHaveAttribute('aria-expanded', 'true');
    expect(within(row('1020')).getByText('matches')).toBeInTheDocument();
    expect(row('1020')).toHaveTextContent('Bank Aarewil · CH85 9999 9900 0004 1279 0');
    expect(within(row('1020')).queryByRole('textbox')).toBeNull();
    expect(within(row('1025')).getByText('open')).toBeInTheDocument();
    expect(field()).toHaveValue('');
    expect(screen.queryByRole('columnheader', { name: /Difference/ })).toBeNull();
  });

  it('a typed one that agrees: met, and closed until somebody opens it', async () => {
    const { user } = show([main, typed]);
    expect(point()).toHaveTextContent('met');
    expect(point()).toHaveAttribute('aria-expanded', 'false');
    await user.click(point());
    expect(field()).toHaveValue("6'480.20");
  });

  it('a contradicted one: the statement stands, the typed figure is named, and the line leads to the open bank lines up to the day', async () => {
    const { user } = show([main, differs]);
    expect(point()).toHaveTextContent('1 differs');
    const line = within(row('1025'));
    expect(line.getByText("typed 6'480.20")).toBeInTheDocument();
    expect(line.queryByRole('textbox')).toBeNull();
    expect(row('1025')).toHaveTextContent('120.00');
    expect(line.getByRole('link', { name: /differs/ })).toHaveAttribute('href', '/bank?tab=open&account=ba_2&to=2025-12-31');
    await user.click(line.getByText('Eurokonto'));
    expect(screen.getByTestId('where')).toHaveTextContent('/bank?tab=open&account=ba_2&to=2025-12-31');
  });

  it('a difference with every bank line booked leads nowhere', () => {
    show([main, { ...differs, openBankLines: undefined }]);
    expect(within(row('1025')).queryByRole('link')).toBeNull();
  });

  it('an unclear one says why, and is confirmed only when the bank says a figure', () => {
    show([main, dollar, { ...dollar, account: '1027', bankMinor: undefined, from: undefined }]);
    expect(screen.getAllByText('The USD balance cannot be read from the bookings').length).toBeGreaterThan(0);
    expect(within(row('1026')).getByRole('button', { name: 'Confirm, 1026 Dollarkonto, USD' })).toBeEnabled();
    expect(within(row('1027')).queryByRole('button', { name: /^Confirm/ })).toBeNull();
    expect(within(row('1027')).getByRole('textbox')).toHaveValue('');
  });

  it('a line without a bank account in a foreign currency is typed in that currency', () => {
    show([main, { account: '1050', name: 'Zahlfix-Guthaben', currency: 'USD', banks: [], booksMinor: 90000, status: 'missing' }]);
    expect(within(row('1050')).getByRole('textbox', { name: 'Balance per bank, 1050 Zahlfix-Guthaben, USD' })).toHaveValue('');
  });

  it('one without a bank account says so behind its «?» and leads to linking it; a card provider names its own statement', async () => {
    const { user } = show([
      { account: '1050', name: 'Zahlfix-Guthaben', currency: 'USD', banks: [], booksMinor: 90000, status: 'missing', hint: 'link' },
      { account: '1045', name: 'Kartenzahlungen', currency: 'CHF', banks: [], booksMinor: 34000, status: 'missing', hint: 'card_provider' },
    ]);
    const link = within(row('1050')).getByRole('link', { name: 'Link bank account' });
    expect(within(row('1045')).queryByRole('link')).toBeNull();
    expect(within(row('1045')).getByText('open')).toHaveAccessibleDescription('What the provider still owes you');
    await user.click(link);
    expect(screen.getByTestId('where')).toHaveTextContent('/bank-accounts?new=1');
  });

  it('a changed bank account asks for its balance, 0.00 too', async () => {
    const { user, refs } = show([main, { ...main, account: '1026', name: 'Zweitkonto', booksMinor: 0, bankMinor: undefined, from: undefined, status: 'missing', hint: 'bank_account_changed' }], { locale: 'de-CH' });
    expect(within(row('1026')).getByText('offen')).toHaveAccessibleDescription('Bankkonto geändert, Saldo eintippen, auch 0.00');
    await user.type(within(row('1026')).getByRole('textbox'), '0{Enter}');
    expect(refs()).toEqual(['1026 CHF 0.00']);
  });

  it('a statement that does not tell the day says so, and asks', async () => {
    show([main, { ...main, account: '1026', name: 'Zweitkonto', bankMinor: undefined, from: undefined, status: 'missing', reason: 'statement_silent' }], { locale: 'de-CH' });
    expect(within(row('1026')).getByText('offen')).toHaveAccessibleDescription('Der Auszug nennt den Saldo von diesem Tag nicht: eintippen, auch 0.00');
    expect(within(row('1026')).getByRole('textbox')).toBeInTheDocument();
  });

  it('a confirmed one: who and when, and its way back; an empty account that is shown asks for nothing', async () => {
    const { user } = show([main, confirmed, quiet]);
    expect(point()).toHaveTextContent('met');
    await user.click(point());
    expect(row('1026')).toHaveTextContent('14.03.2026 · Lea Muster');
    expect(within(row('1029')).getByText('no movement')).toBeInTheDocument();
    expect(within(row('1029')).queryByRole('textbox')).toBeNull();
  });

  it('few lines sort; more than five are filtered by their state too', () => {
    const { unmount } = show([main, euro]);
    expect(screen.queryByRole('button', { name: /Filter/ })).toBeNull();
    unmount();
    show([main, euro, ...['1030', '1031', '1032', '1033'].map((account) => ({ ...main, account }))]);
    expect(screen.getByRole('button', { name: /State: filter|Filter.*State/ })).toBeInTheDocument();
  });

  it('the state sorts by what needs a hand', async () => {
    const { user } = show([main, confirmed, dollar, euro].map((l, i) => ({ ...l, account: `103${i}` })));
    await user.click(screen.getByRole('button', { name: /^State/ }));
    expect(screen.getAllByRole('rowheader').map((h) => h.textContent?.slice(0, 4))).toEqual(['1033', '1032', '1031', '1030']);
  });

  it('no line in the book: the point stays open and leads to the first bank account', async () => {
    const { user } = show([], { none: true });
    expect(point()).toHaveTextContent('no bank account');
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByRole('button', { name: 'Not applicable' })).toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: 'Add bank account' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/bank-accounts?new=1');
  });

  it('every account empty: met, without a line', async () => {
    const { user } = show([]);
    expect(point()).toHaveTextContent('met');
    await user.click(point());
    expect(screen.queryByRole('link')).toBeNull();
  });
});

describe('the bank balances of a year, what is written', () => {
  it('Enter stores the figure and goes to what waits next; the line agrees and can be taken back', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here is the line that says what was saved, not a skeleton; the figure was sent first.
    const { user, refs } = show([main, euro, { ...euro, account: '1030', name: 'Zweitkonto' }]);
    await user.type(field(), "6480,2{Enter}");
    expect(refs()).toEqual(['1025 EUR 6480.20']);
    expect(field(/1030 Zweitkonto/)).toHaveFocus();
    expect(field()).toHaveValue("6'480.20");
    expect(await screen.findByRole('status')).toHaveTextContent('Saved');
    await waitFor(() => expect(within(row('1025')).getByText('matches')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(refs()).toEqual(['1025 EUR 6480.20', '1025 EUR empty']));
    await waitFor(() => expect(field()).toHaveValue(''));
  });

  it('leaving the field stores it too; the same figure again and an unreadable one send nothing', async () => {
    const { user, refs } = show([main, euro]);
    await user.type(field(), 'zwölf');
    await user.tab();
    expect(field()).toBeInvalid();
    expect(screen.getByRole('alert')).toHaveTextContent("A number like 6'480.20");
    expect(refs()).toEqual([]);
    await user.clear(field());
    await user.type(field(), "6'360.20");
    await user.tab();
    expect(refs()).toEqual(['1025 EUR 6360.20']);
    expect(await screen.findByRole('columnheader', { name: /Difference/ })).toBeInTheDocument();
    await user.click(field());
    await user.tab();
    expect(refs()).toHaveLength(1);
  });

  it('a figure typed for other bank accounts stands in the field; passing through sends nothing, Enter takes it over', async () => {
    const { user, refs } = show([main, lapsed]);
    expect(field()).toHaveValue("6'480.20");
    expect(screen.getByRole('button', { name: 'use it, 1025 Eurokonto, EUR' })).toHaveAccessibleDescription('Typed on 14.03.2026 for other bank accounts');
    await user.click(field());
    await user.tab();
    expect(refs()).toEqual([]);
    await user.click(field());
    await user.keyboard('{Enter}');
    expect(refs()).toEqual(['1025 EUR 6480.20']);
    await waitFor(() => expect(within(row('1025')).getByText('matches')).toBeInTheDocument());
  });

  it('one press takes it over too, and confirms it where the books cannot say the amount', async () => {
    const { user, refs } = show([main, lapsed, { ...lapsed, account: '1027', currency: 'USD', booksMinor: undefined, status: 'unclear' }]);
    await user.click(screen.getByRole('button', { name: 'use it, 1025 Eurokonto, EUR' }));
    await user.click(screen.getByRole('button', { name: 'use it, 1027 Eurokonto, USD' }));
    await waitFor(() => expect(refs()).toEqual(['1025 EUR 6480.20', '1027 USD 6480.20 ok']));
    await waitFor(() => expect(within(row('1027')).getByText('confirmed')).toBeInTheDocument());
  });

  it('clearing it drops it', async () => {
    const { user, refs } = show([main, lapsed]);
    await user.clear(field());
    await user.tab();
    expect(refs()).toEqual(['1025 EUR empty']);
  });

  it('Escape brings the figure back and sends nothing; an emptied one is taken away', async () => {
    const { user, refs } = show([main, typed, dollar]);
    await user.clear(field());
    await user.type(field(), '12{Escape}');
    expect(field()).toHaveValue("6'480.20");
    expect(refs()).toEqual([]);
    await user.clear(field());
    await user.tab();
    expect(refs()).toEqual(['1025 EUR empty']);
  });

  it('confirms, takes back and undoes with the keyboard; the note of a confirmation is kept', async () => {
    const { user, refs } = show([main, euro, confirmed]);
    await user.click(screen.getByRole('button', { name: /Take the confirmation back/ }));
    const confirm = await screen.findByRole('button', { name: 'Confirm, 1026 Dollarkonto, USD' });
    await waitFor(() => expect(confirm).toHaveFocus());
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByRole('button', { name: /Take the confirmation back/ })).toHaveFocus());
    await user.keyboard('{Control>}z{/Control}');
    await waitFor(() => expect(refs()).toEqual(['1026 USD open', '1026 USD ok Auszug liegt bei', '1026 USD open']));
  });

  it('a changed figure of a confirmed line is typed alone, and its undo confirms it again', async () => {
    const { user, refs } = show([main, euro, { ...confirmed, from: 'typed' }]);
    const usd = field(/1026 Dollarkonto/);
    await user.clear(usd);
    await user.type(usd, '2000');
    await user.tab();
    await user.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(refs()).toEqual(['1026 USD 2000.00', '1026 USD 2150.00 ok Auszug liegt bei']));
  });

  it('a refusal is said in words and leaves the figure to be corrected', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here is the line that says what was saved, not a skeleton; the figure was sent first.
    const { user, refs } = show([main, euro], { refuse: () => ({ ok: false, error: 'year_already_closed' }) as Err });
    await user.type(field(), '5');
    await user.tab();
    expect(await screen.findByRole('alert')).not.toBeEmptyDOMElement();
    expect(screen.queryByRole('status')).toBeNull();
    expect(field()).toHaveValue('5.00');
    await user.click(field());
    await user.tab();
    expect(refs()).toEqual(['1025 EUR 5.00', '1025 EUR 5.00']);
  });

  it('two lines typed one after the other are written one after the other', async () => {
    const { user, refs } = show([main, euro, { ...euro, account: '1030', name: 'Zweitkonto' }]);
    await user.type(field(), '1{Enter}');
    await user.type(field(/1030 Zweitkonto/), '2{Enter}');
    await waitFor(() => expect(refs()).toEqual(['1025 EUR 1.00', '1030 EUR 2.00']));
  });

  it('sets the point aside and opens it again, without a reason', async () => {
    const { user, written } = show([main, euro]);
    await user.click(screen.getByRole('button', { name: 'Not applicable' }));
    await waitFor(() => expect(point()).toHaveTextContent('not applicable'));
    expect(screen.queryByRole('table')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Open again' }));
    await waitFor(() => expect(point()).toHaveTextContent('1 of 2 open'));
    expect(written.map((w) => [w.verb, w.itemId])).toEqual([['checklist_item_skip', 'bank_balance_matches'], ['checklist_item_reopen', 'bank_balance_matches']]);
  });
});

describe('the bank balances of a year, when nobody writes', () => {
  it('without the right the fields and the acts stand behind a padlock that says which right it takes', async () => {
    const { user, refs } = show([main, euro, dollar], { can: false });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('group', { name: 'Balance per bank, 1025 Eurokonto, EUR' })).toBeInTheDocument();
    const confirm = screen.getByRole('button', { name: /^Confirm/ });
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    await user.click(confirm);
    await user.click(screen.getByRole('button', { name: 'Not applicable' }));
    expect(refs()).toEqual([]);
    expect(screen.getAllByText('Needs the right "Run checklists"').length).toBeGreaterThan(0);
  });

  it.each([['sealed', { sealed: true }], ['not over yet', { waiting: true }]])('a year that is %s shows its figures and nothing to press', async (_name, o) => {
    const { user } = show([main, typed, confirmed], o);
    await user.click(point());
    expect(row('1025')).toHaveTextContent("6'480.20");
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /Not applicable|Take the confirmation back/ })).toBeNull();
  });
});

describe('the bank balances of a year, the other layout and the other size', () => {
  it('beside the page: the panel is open, a line pressed again closes it, Escape gives the focus back', async () => {
    const { user, refs } = show([main, euro], { layout: 'panel' });
    const panel = () => screen.queryByRole('complementary', { name: 'Bank statement at 31.12.2025' });
    expect(panel()).not.toBeNull();
    expect(document.body).toHaveFocus();
    await user.click(point());
    expect(panel()).toBeNull();
    await waitFor(() => expect(point()).toHaveFocus());
    await act(async () => new Promise((done) => requestAnimationFrame(() => done(undefined))));
    await user.click(point());
    expect(field()).toHaveFocus();
    await user.keyboard('5{Escape}');
    expect(panel()).not.toBeNull();
    expect(field()).toHaveValue('');
    await user.keyboard('{Escape}');
    expect(panel()).toBeNull();
    await waitFor(() => expect(point()).toHaveFocus());
    expect(refs()).toEqual([]);
  });

  it('on a phone the lines keep the currency beside the name, no filter is offered and the sheet waits for a tap', async () => {
    const inRow = show([main, euro, ...['1030', '1031', '1032', '1033'].map((account) => ({ ...main, account }))], { phone: true });
    expect(document.querySelector('.clo-bank__lines--narrow')).not.toBeNull();
    expect(row('1025')).toHaveTextContent('1025EurokontoEUR');
    expect(screen.queryByRole('button', { name: /filter/i })).toBeNull();
    inRow.unmount();
    const { user } = show([main, euro], { phone: true, layout: 'panel' });
    expect(screen.queryByRole('table')).toBeNull();
    await user.click(point());
    expect(screen.getByRole('table')).toBeInTheDocument();
  });

  it.each(['row', 'panel'] as const)('reads well to a screen reader in the layout «%s», in both languages without a key', async (layout) => {
    const { container, unmount } = show([main, differs, dollar, { ...confirmed, account: '1027' }, quiet], { layout });
    expect(await axe(container)).toHaveNoViolations();
    expect(heads()).toEqual(['Account', 'Currency', 'Books', 'Bank', 'Difference', 'State']);
    unmount();
    show([main, differs, dollar, { ...confirmed, account: '1027' }, quiet], { layout, locale: 'de-CH' });
    await act(async () => undefined);
    expect(document.body.textContent).toContain('getippt 6\'480.20');
    expect(document.body.textContent).not.toMatch(/ß|closing\.|checklists\./);
  });
});
