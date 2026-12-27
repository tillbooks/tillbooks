/**
 * What the opened booking DOES: post, delete and take back a draft, reverse, attach, page on, follow an address. Each
 * case names the id, the day and the key the engine is sent, because a wrong one here books or files something wrong.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useNavigate } from 'react-router-dom';

import Journal from './index';
import { summaryOf } from './journal-answer.fixture';
import type { JournalEntry } from './types';
import { bookToday } from '../../lib/bookDay';
import { TillClient, type RestResponse } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider } from '../../lib/prefs';
import listAccounts from '../Accounts/list-accounts.fixture.json';
import { composeEngine } from '../../../test-support/composeEngine';

const COMPOSE = composeEngine();

type Input = Record<string, unknown>;
type Answer = RestResponse | ((input: Input) => RestResponse | Promise<RestResponse>);
const ok = (body: Input): RestResponse => ({ status: 200, body: { ok: true, ...body } });
const no = (error: string, facts: Input = {}): RestResponse => ({ status: 422, body: { ok: false, error, ...facts } });

/** The ids the composer's engine carries for 6000 and 1020. */
const RENT = 'acc_51';
const BANK = 'acc_2';
/** The engine's own chart, with 6000 archived: an old booking still names its account. */
const ACCOUNTS = listAccounts.accounts.map((a) => (a.id === RENT ? { ...a, archived: true } : a));
const row = (id: string, over: Input = {}): JournalEntry =>
  ({ id, date: '2026-12-21', ref: null, description: `Miete ${id}`, status: 'posted', source: 'manual', kind: 'manual', reversesEntryId: null, number: id.slice(1), total: 5000, currency: 'CHF', receipt: { state: 'missing', count: 0 }, noteCount: 0, ...over }) as unknown as JournalEntry;
const lines = (minor: number, over: Input = {}) => [
  { id: 'l1', account: RENT, debit: minor, credit: null, currency: 'CHF', ...over },
  { id: 'l2', account: BANK, debit: null, credit: minor, currency: 'CHF' },
];
const stored = (entry: JournalEntry, minor: number, over: Input = {}): RestResponse => ok({ entry, lines: lines(minor, over), notes: [], reversalOwner: null, receiptRecords: [{ kind: 'journal_entry', id: entry.id }] });

let go: (to: string) => void = () => {};
function Go() {
  const navigate = useNavigate();
  go = (to) => void navigate(to);
  return null;
}
function page(handlers: Record<string, Answer>, path = '/journal') {
  const calls: { action: string; input: Input }[] = [];
  const base: Record<string, Answer> = {
    list_journal: ok({ entries: [] }),
    prefs_list: ok({ prefs: [] }),
    compose_entry: COMPOSE,
    list_accounts: ok({ accounts: ACCOUNTS }),
    vat_codes: ok({ taxCodes: [{ code: 'V81', kind: 'input', rateBp: 810, formLine: '400', label: 'Vorsteuer 8.1%', active: false }] }),
    list_cost_centers: ok({ costCenters: [] }),
    files_list_linked: ok({ files: [] }),
  };
  const client = new TillClient(async (action, input) => {
    calls.push({ action, input });
    const h = handlers[action] ?? base[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof h === 'function' ? await h(input) : h;
  });
  render(
    <TillClientProvider client={client}>
      <I18nProvider initialLocale="en">
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider>
          <MemoryRouter initialEntries={[path]}>
            <Journal />
            <Go />
          </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { asked: (action: string) => calls.filter((c) => c.action === action).map((c) => c.input) };
}
const open = async (id: string): Promise<HTMLElement> => {
  await userEvent.click(await screen.findByRole('button', { name: `Miete ${id}` }));
  await waitFor(() => expect(document.querySelectorAll('.jl-legs tbody tr').length).toBeGreaterThan(0));
  return document.querySelector('.jl-open') as HTMLElement;
};
const DRAFT = row('e9', { status: 'draft', number: null });
const withDraft = (over: Record<string, Answer>): Record<string, Answer> => ({ journal_summary: { status: 200, body: summaryOf([row('e1')]) }, list_journal: () => ok({ entries: [structuredClone(DRAFT)] }), ...over });

afterEach(() => localStorage.clear());

describe('Buchen on an opened draft', () => {
  it('books the lines on screen, once however often it is pressed, and with the same key after a failed answer', async () => {
    let tries = 0;
    const { asked } = page(withDraft({ get_entry: stored(DRAFT, 5000), post_entry: () => (++tries === 1 ? no('transport_error') : ok({ entryId: 'e9' })) }));
    const opened = await open('e9');
    const post = within(opened).getByRole('button', { name: 'Post' });
    act(() => {
      post.click();
      post.click();
    });
    await screen.findByRole('alert');
    expect(asked('post_entry')).toHaveLength(1);
    await userEvent.click(within(opened).getByRole('button', { name: 'Post' }));
    await waitFor(() => expect(asked('post_entry')).toHaveLength(2));
    const [first, second] = asked('post_entry');
    expect(first).toMatchObject({ entryId: 'e9', date: '2026-12-21', description: 'Miete e9', source: 'manual' });
    expect((first!.lines as Input[]).map((l) => [l.account, l.debit ?? 0, l.credit ?? 0])).toEqual([[RENT, 5000, 0], [BANK, 0, 5000]]);
    expect(second!.idempotencyKey).toBe(first!.idempotencyKey);
  });

  it('act-draft-two: booking and deleting a draft name the version that was read; the refusal shows the newer draft', async () => {
    let minor = 5000;
    let version = 'v1';
    const { asked } = page(
      withDraft({
        get_entry: () => ok({ ...(stored(DRAFT, minor).body as Input), draftVersion: version }),
        post_entry: () => {
          minor = 7000;
          version = 'v2';
          return no('draft_changed');
        },
        delete_draft: ok({ entryId: 'e9' }),
      }),
    );
    const opened = await open('e9');
    await userEvent.click(within(opened).getByRole('button', { name: 'Post' }));
    expect(await screen.findByText(/has changed in the meantime/)).toBeInTheDocument();
    expect(asked('post_entry')[0]).toMatchObject({ draftVersion: 'v1' });
    await waitFor(() => expect(document.querySelector('.jl-legs')).toHaveTextContent('70.00'));
    await userEvent.click(within(opened).getByRole('button', { name: 'More' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: /Delete/ }));
    await waitFor(() => expect(asked('delete_draft')[0]).toMatchObject({ draftVersion: 'v2' }));
  });

  it('a draft changed since it was opened is shown, not booked; the next press books what is shown', async () => {
    let minor = 5000;
    const { asked } = page(withDraft({ get_entry: () => stored(DRAFT, minor), post_entry: ok({ entryId: 'e9' }) }));
    const opened = await open('e9');
    minor = 7000;
    await userEvent.click(within(opened).getByRole('button', { name: 'Post' }));
    expect(await screen.findByText(/has changed in the meantime/)).toBeInTheDocument();
    expect(asked('post_entry')).toHaveLength(0);
    expect(document.querySelector('.jl-legs')).toHaveTextContent('70.00');
    await userEvent.click(within(opened).getByRole('button', { name: 'Post' }));
    await waitFor(() => expect(asked('post_entry')).toHaveLength(1));
    expect((asked('post_entry')[0]!.lines as Input[])[0]).toMatchObject({ debit: 7000 });
  });

  it('a draft that is booked already (the answer got lost) is said to be booked, not changed', async () => {
    let entry = DRAFT;
    const { asked } = page(withDraft({ get_entry: () => stored(entry, 5000), post_entry: () => { entry = row('e9', { number: '9' }); return no('transport_error'); } }));
    const opened = await open('e9');
    await userEvent.click(within(opened).getByRole('button', { name: 'Post' }));
    await screen.findByRole('alert');
    await userEvent.click(within(opened).getByRole('button', { name: 'Post' }));
    expect(await screen.findByText(/^Booked as 9/)).toBeInTheDocument();
    expect(asked('post_entry')).toHaveLength(1);
  });

  it('reads the opened booking again whenever the list is read again', async () => {
    let minor = 5000;
    const { asked } = page(withDraft({ get_entry: () => stored(DRAFT, minor), delete_draft: no('not_found') }));
    await open('e9');
    minor = 7000;
    // Any new question reads the list again; the opened draft must not keep what it held.
    await userEvent.click(document.querySelector('[data-icon="search"]') as HTMLElement);
    await userEvent.type(screen.getByRole('searchbox'), 'Miete');
    await waitFor(() => expect(asked('journal_summary').length).toBeGreaterThan(1));
    await waitFor(() => expect(document.querySelector('.jl-legs')).toHaveTextContent('70.00'));
  });

  it('deletes THAT draft, and undo saves it again as it stood', async () => {
    const { asked } = page(withDraft({ get_entry: stored(DRAFT, 5000), delete_draft: ok({}), save_draft: ok({ entryId: 'e10' }) }));
    const opened = await open('e9');
    await userEvent.click(within(opened).getByRole('button', { name: 'More' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: /Delete/ }));
    await waitFor(() => expect(asked('delete_draft')).toHaveLength(1));
    expect(asked('delete_draft')[0]).toMatchObject({ entryId: 'e9' });
    const reads = asked('journal_summary').length;
    await userEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(asked('save_draft')).toHaveLength(1));
    expect(asked('save_draft')[0]).toMatchObject({ date: '2026-12-21', description: 'Miete e9' });
    expect((asked('save_draft')[0]!.lines as Input[])[0]).toMatchObject({ account: RENT, debit: 5000 });
    await waitFor(() => expect(asked('journal_summary').length).toBeGreaterThan(reads));
    // It never had a receipt: nothing is linked, and none is said to be missing.
    expect(asked('files_link')).toHaveLength(0);
    expect(await screen.findByText(/^Draft restored/)).not.toHaveTextContent('receipt');
  });

  describe('use-receipt-after-draft: undo brings the receipts back', () => {
    const withReceipt = (over: Record<string, Answer>) => {
      const draft = { ...DRAFT, receipt: { state: 'attached', count: 2 } } as JournalEntry;
      return page(withDraft({ list_journal: () => ok({ entries: [structuredClone(draft)] }), get_entry: stored(draft, 5000), delete_draft: ok({}), save_draft: ok({ entryId: 'e10' }), files_list_linked: (i) => ok({ files: i.entityId === 'e9' ? [{ id: 'f1' }, { id: 'f2' }] : [] }), files_link: ok({}), ...over }));
    };
    const undo = async () => {
      const opened = await open('e9');
      await userEvent.click(within(opened).getByRole('button', { name: 'More' }));
      await userEvent.click(await screen.findByRole('menuitem', { name: /Delete/ }));
      await userEvent.click(await screen.findByRole('button', { name: 'Undo' }));
      return screen.findByText(/^Draft restored|did not work/);
    };
    it('each file of the deleted draft is linked to the one that came back', async () => {
      const { asked } = withReceipt({});
      expect(await undo()).toHaveTextContent(/^Draft restored$/);
      expect(asked('files_list_linked')).toContainEqual({ workspaceId: 'ws_test', entityKind: 'journal_entry', entityId: 'e9' });
      expect(asked('files_link').map((i) => [i.fileId, i.entityKind, i.entityId])).toEqual([['f1', 'journal_entry', 'e10'], ['f2', 'journal_entry', 'e10']]);
      expect(new Set(asked('files_link').map((i) => i.idempotencyKey)).size).toBe(2);
    });
    it('one that is refused is said', async () => {
      withReceipt({ files_link: (i) => (i.fileId === 'f2' ? no('receipt_already_booked') : ok({})) });
      expect(await undo()).toHaveTextContent('Draft restored without its receipt.');
    });
    it('a list that cannot be read is said', async () => {
      const { asked } = withReceipt({ files_list_linked: no('transport_error') });
      expect(await undo()).toHaveTextContent('Draft restored without its receipt.');
      expect(asked('files_link')).toHaveLength(0);
    });
    it('a file somebody linked elsewhere in the meantime is said, and the other one still comes back', async () => {
      const { asked } = withReceipt({ files_list_linked: (i) => ok({ files: i.entityId === 'e9' ? [{ id: 'f1' }] : [] }) });
      expect(await undo()).toHaveTextContent('Draft restored without its receipt.');
      expect(asked('files_link').map((i) => i.fileId)).toEqual(['f1']);
    });
    it('a draft that cannot be saved again moves no file', async () => {
      const { asked } = withReceipt({ save_draft: no('transport_error') });
      expect(await undo()).toHaveTextContent('did not work');
      expect(asked('files_link')).toHaveLength(0);
    });
  });

  it('act-warning-seen: what the engine said about a booking it took stands in the notice', async () => {
    let entry = DRAFT;
    page(
      withDraft({
        get_entry: () => stored(entry, 5000),
        post_entry: () => {
          entry = row('e9', { number: '9' });
          return ok({ entryId: 'e9', missingCostCentre: [{ line: 0, accountNumber: '6000' }, { line: 2, accountNumber: '6000' }], icWarnings: [{ code: 'partner_missing', line: 1, account: '1140' }, { code: 'manual_posting', line: 1, account: '1140' }] });
        },
      }),
    );
    const opened = await open('e9');
    await userEvent.click(within(opened).getByRole('button', { name: 'Post' }));
    expect(await screen.findByText(/^Booked as 9/)).toHaveTextContent(
      'Booked as 9. Booked without a cost centre: 6000. Booked without a partner company: 1140. Booked by hand on a group account: 1140.',
    );
  });
});

describe('an opened booking', () => {
  const POSTED = { journal_summary: { status: 200, body: summaryOf([row('e1')]) } as RestResponse };
  it('reverses THAT booking, today by default, with one key over a retry, and reads the list again', async () => {
    let tries = 0;
    const { asked } = page({ ...POSTED, get_entry: (i) => stored(row(String(i.entryId)), 5000), reverse_entry: () => (++tries === 1 ? no('transport_error') : ok({ reversalId: 'e2' })) });
    const opened = await open('e1');
    await userEvent.click(within(opened).getByRole('button', { name: 'More' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Reverse' }));
    const commit = (await screen.findAllByRole('button', { name: 'Reverse' })).find((b) => b.dataset.moneyCommit === 'reverse_entry')!;
    await userEvent.click(commit);
    await screen.findByRole('alert');
    await userEvent.click(commit);
    await waitFor(() => expect(asked('reverse_entry')).toHaveLength(2));
    const [first, second] = asked('reverse_entry');
    expect(first).toMatchObject({ entryId: 'e1', date: bookToday() });
    expect(second!.idempotencyKey).toBe(first!.idempotencyKey);
    await waitFor(() => expect(asked('journal_summary').length).toBeGreaterThan(1));
    expect(await screen.findByText('1 reversed by 2')).toBeInTheDocument();
  });

  it('fix-reverse-early: a booking dated ahead is reversed on its own day, and a refused day is said in words', async () => {
    const ahead = row('e1', { date: '2099-12-31' });
    const { asked } = page({ journal_summary: { status: 200, body: summaryOf([ahead]) }, get_entry: stored(ahead, 5000), reverse_entry: no('reversal_before_entry', { field: 'date', entryDate: '2099-12-31', setting: 'ledger.reverse_before_entry' }) });
    const opened = await open('e1');
    await userEvent.click(within(opened).getByRole('button', { name: 'More' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Reverse' }));
    await userEvent.click((await screen.findAllByRole('button', { name: 'Reverse' })).find((b) => b.dataset.moneyCommit === 'reverse_entry')!);
    expect(await screen.findByText(/cannot be dated before the entry it takes back/)).toBeInTheDocument();
    expect(asked('reverse_entry')).toEqual([expect.objectContaining({ entryId: 'e1', date: '2099-12-31' })]);
  });

  it('attaches the picked file to THAT booking', async () => {
    const { asked } = page({ ...POSTED, get_entry: stored(row('e1'), 5000), files_upload: ok({ file: { id: 'f7' } }), files_link: ok({}) });
    const opened = await open('e1');
    const input = await waitFor(() => {
      const found = opened.querySelector<HTMLInputElement>('input[type="file"]');
      expect(found).not.toBeNull();
      return found!;
    });
    await userEvent.upload(input, new File(['x'], 'quittung.pdf', { type: 'application/pdf' }));
    await waitFor(() => expect(asked('files_link')).toHaveLength(1));
    expect(asked('files_link')[0]).toMatchObject({ fileId: 'f7', entityKind: 'journal_entry', entityId: 'e1' });
  });

  it('names an archived account and shows the rate of an archived VAT code', async () => {
    const { asked } = page({ ...POSTED, get_entry: stored(row('e1'), 5000, { taxCode: 'V81' }) });
    await open('e1');
    expect(document.querySelector('.jl-legs')).toHaveTextContent('6000 Miete und Nebenkosten Geschäftsräume');
    expect(document.querySelector('.jl-legs')).toHaveTextContent('8.1 %');
    expect(asked('list_accounts')[0]).toMatchObject({ includeArchived: true });
    expect(asked('vat_codes')[0]).toMatchObject({ includeArchived: true });
  });

  it('shows what is debited first, however the lines were stored', async () => {
    const swapped = stored(row('e1'), 5000);
    page({ ...POSTED, get_entry: { ...swapped, body: { ...swapped.body, lines: [...lines(5000)].reverse() } } as RestResponse });
    await open('e1');
    const legs = [...document.querySelectorAll('.jl-legs tbody tr')].map((r) => r.textContent);
    expect(legs[0]).toContain('6000');
    expect(legs[1]).toContain('1020');
  });

  it('a chart that cannot be read is said, never lines without an account, and can be asked again', async () => {
    let fails = true;
    page({ ...POSTED, get_entry: stored(row('e1'), 5000), list_accounts: () => (fails ? no('transport_error') : ok({ accounts: ACCOUNTS })) });
    await userEvent.click(await screen.findByRole('button', { name: 'Miete e1' }));
    const alert = await screen.findByRole('alert');
    expect(document.querySelector('.jl-legs')).toBeNull();
    fails = false;
    await userEvent.click(within(alert.closest('.jl-open') as HTMLElement).getByRole('button', { name: /again|retry/i }));
    await waitFor(() => expect(document.querySelector('.jl-legs')).toHaveTextContent('6000 Miete und Nebenkosten Geschäftsräume'));
  });

  it('jumps from a reversed booking to its reversal', async () => {
    const pair = [row('e2', { reverses: { entryId: 'e1', number: '1', date: '2026-12-21' } }), row('e1', { reversedBy: { entryId: 'e2', number: '2', date: '2026-12-21' } })];
    page({ journal_summary: { status: 200, body: summaryOf(pair) }, get_entry: (i) => stored(pair.find((p) => p.id === i.entryId)!, 5000) });
    const opened = await open('e1');
    await userEvent.click(within(opened).getByRole('button', { name: /reversed by|reversal/i }));
    await waitFor(() => expect(document.querySelector('.jl-row--open')).toHaveAttribute('data-entry', 'e2'));
  });
});

describe('more of the list', () => {
  const first = summaryOf([row('e1'), row('e2')], { count: 4, total: 4, itemCount: 4, nextCursor: 'c2' });
  const rows = () => [...document.querySelectorAll('[data-entry]')].map((r) => r.getAttribute('data-entry'));
  it('the same press twice adds a page once, and the rest stays reachable', async () => {
    const { asked } = page({
      journal_summary: async (i) => {
        if (i.cursor === undefined) return { status: 200, body: first };
        await new Promise((r) => setTimeout(r, 20));
        return i.cursor === 'c2' ? { status: 200, body: summaryOf([row('e3')], { itemCount: 4, nextCursor: 'c3' }) } : { status: 200, body: summaryOf([row('e4')], { itemCount: 4 }) };
      },
    });
    await screen.findByRole('button', { name: 'Miete e1' });
    const more = document.querySelector<HTMLElement>('.jl-more button')!;
    act(() => {
      more.click();
      more.click();
    });
    await waitFor(() => expect(rows()).toEqual(['e1', 'e2', 'e3']));
    await new Promise((r) => setTimeout(r, 40));
    expect(rows()).toEqual(['e1', 'e2', 'e3']);
    await userEvent.click(document.querySelector<HTMLElement>('.jl-more button')!);
    await waitFor(() => expect(rows()).toEqual(['e1', 'e2', 'e3', 'e4']));
    expect(asked('journal_summary').at(-1)).toMatchObject({ cursor: 'c3' });
    expect(document.querySelector('.jl-more')).toBeNull();
  });
  it('a moved place reads the list again; any other failure is said', async () => {
    let answer: RestResponse = no('stale_cursor');
    const { asked } = page({ journal_summary: (i) => (i.cursor === undefined ? { status: 200, body: first } : answer) });
    await screen.findByRole('button', { name: 'Miete e1' });
    await userEvent.click(document.querySelector<HTMLElement>('.jl-more button')!);
    await waitFor(() => expect(asked('journal_summary').filter((i) => i.cursor === undefined)).toHaveLength(2));
    answer = no('transport_error');
    await userEvent.click(document.querySelector<HTMLElement>('.jl-more button')!);
    expect(await screen.findByText(/could not be loaded/)).toBeInTheDocument();
  });
  describe('inside a fold', () => {
    const FOLD = { key: 'manual|a|b', kind: 'manual', debitAccount: null, creditAccount: null, count: 3, sum: 15000, from: '2026-12-21', to: '2026-12-21', missingReceipts: 0 };
    const folded = (answer: Answer) => {
      return page({ prefs_list: ok({ prefs: [{ key: 'journal.layout', value: 'folded', source: 'user' }] }), journal_summary: { status: 200, body: summaryOf([{ fold: FOLD }]) }, list_journal: (i) => (i.status === 'draft' ? ok({ entries: [] }) : i.cursor === undefined ? ok({ entries: [row('e1'), row('e2')], nextCursor: 'c2' }) : typeof answer === 'function' ? answer(i) : answer) });
    };
    const openFold = async (asked: ReturnType<typeof page>['asked']) => {
      // The layout is a person's preference: the list is asked again once it is read.
      await waitFor(() => expect(asked('journal_summary').at(-1)).toMatchObject({ foldFrom: 3 }));
      await act(() => new Promise((r) => setTimeout(r, 0)));
      await userEvent.click(await waitFor(() => document.querySelector<HTMLElement>('.jl-row--fold .jl-text')!));
      return waitFor(() => {
        const found = document.querySelector<HTMLElement>('.jl-more button');
        expect(found).not.toBeNull();
        return found!;
      });
    };
    it('the same press twice adds its next page once', async () => {
      const { asked } = folded(async () => {
        await new Promise((r) => setTimeout(r, 20));
        return ok({ entries: [row('e3')], nextCursor: null });
      });
      const more = await openFold(asked);
      act(() => {
        more.click();
        more.click();
      });
      await waitFor(() => expect(rows()).toEqual(['e1', 'e2', 'e3']));
      await act(() => new Promise((r) => setTimeout(r, 40)));
      expect(rows()).toEqual(['e1', 'e2', 'e3']);
      expect(asked('list_journal').at(-1)).toMatchObject({ fold: FOLD.key, cursor: 'c2' });
    });
    it('a moved place reads the list again', async () => {
      const { asked } = folded(no('stale_cursor'));
      await userEvent.click(await openFold(asked));
      await waitFor(() => expect(asked('journal_summary').filter((i) => i.foldFrom === 3)).toHaveLength(2));
    });
  });
  it('a page that arrives after the question changed is dropped, and the header says how many of all match', async () => {
    let release: () => void = () => {};
    const slow = new Promise<void>((r) => (release = r));
    page({
      journal_summary: async (i) => {
        if (i.cursor !== undefined) {
          await slow;
          return { status: 200, body: summaryOf([row('e3')]) };
        }
        // The new answer pages on from a place spelled the same, so only the question tells the two apart.
        return { status: 200, body: i.q === undefined ? first : summaryOf([row('e5')], { count: 2, total: 1234, itemCount: 2, nextCursor: 'c2' }) };
      },
    });
    await screen.findByRole('button', { name: 'Miete e1' });
    await userEvent.click(document.querySelector<HTMLElement>('.jl-more button')!);
    await userEvent.click(document.querySelector('[data-icon="search"]') as HTMLElement);
    await userEvent.type(screen.getByRole('searchbox'), 'x');
    await waitFor(() => expect(rows()).toEqual(['e5']));
    expect(document.querySelector('.surface-header-count')).toHaveTextContent("2 of 1'234");
    release();
    await act(() => new Promise((r) => setTimeout(r, 30)));
    expect(rows()).toEqual(['e5']);
  });
  it('a period that ends before it starts is not asked for', async () => {
    const { asked } = page({ journal_summary: { status: 200, body: first } });
    await screen.findByRole('button', { name: 'Miete e1' });
    await userEvent.click(document.querySelector<HTMLElement>('.jl-chip')!);
    const [from, to] = [...document.querySelectorAll<HTMLInputElement>('.jl-pop input:not([type=date])')];
    const before = asked('journal_summary').length;
    await userEvent.clear(to!);
    await userEvent.type(to!, '01.01.2020{Tab}');
    await userEvent.clear(from!);
    await userEvent.type(from!, '01.02.2020{Tab}');
    for (const i of asked('journal_summary').slice(before)) expect(String(i.from) <= String(i.to)).toBe(true);
    expect(asked('journal_summary').some((i) => i.from === '2020-02-01')).toBe(false);
  });
  it('a slow answer to an older question never replaces a newer one', async () => {
    let release: () => void = () => {};
    const slow = new Promise<void>((r) => (release = r));
    page({
      journal_summary: async (i) => {
        if (i.q === undefined) {
          await slow;
          return { status: 200, body: summaryOf([row('e1')]) };
        }
        return { status: 200, body: summaryOf([row('e5')]) };
      },
    });
    await userEvent.click(document.querySelector('[data-icon="search"]') as HTMLElement);
    await userEvent.type(screen.getByRole('searchbox'), 'x');
    await waitFor(() => expect(rows()).toEqual(['e5']));
    release();
    await new Promise((r) => setTimeout(r, 30));
    expect(rows()).toEqual(['e5']);
  });
});

describe('an address that arrives while the page is open', () => {
  it('opens the booking it names, and the composer', async () => {
    const { asked } = page({ journal_summary: { status: 200, body: summaryOf([row('e1'), row('e7')]) }, get_entry: (i) => stored(row(String(i.entryId)), 5000) });
    await screen.findByRole('button', { name: 'Miete e1' });
    await act(async () => go('/journal?entry=e7'));
    await waitFor(() => expect(document.querySelector('.jl-row--open')).toHaveAttribute('data-entry', 'e7'));
    expect(asked('get_entry')[0]).toMatchObject({ entryId: 'e7' });
    await act(async () => go('/journal?new=1'));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });
  it('a draft open in the drawer is never saved over the one an address names: typed input is asked about, and stays', async () => {
    const OTHER = row('e8', { status: 'draft', number: null });
    const { asked } = page(withDraft({ get_entry: (i) => (i.entryId === 'e8' ? stored(OTHER, 8000) : stored(DRAFT, 5000)), save_draft: (i) => ok({ entryId: i.entryId }) }), '/journal?focus=e9');
    const drawer = await screen.findByRole('dialog');
    const text = await within(drawer).findByDisplayValue('Miete e9');
    fireEvent.change(text, { target: { value: 'Miete e9 neu' } });
    await act(async () => go('/journal?focus=e8'));
    await userEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    const save = await waitFor(() => {
      const button = within(screen.getByRole('dialog')).getByRole('button', { name: /Save draft/ });
      expect(button).toBeEnabled();
      return button;
    });
    await userEvent.click(save);
    await waitFor(() => expect(asked('save_draft')).toHaveLength(1));
    expect(asked('save_draft')[0]).toMatchObject({ entryId: 'e9', description: 'Miete e9 neu' });
  });
  it('an untouched drawer makes room, and the next one shows and holds its own draft', async () => {
    const OTHER = row('e8', { status: 'draft', number: null });
    page(withDraft({ get_entry: (i) => (i.entryId === 'e8' ? stored(OTHER, 8000) : stored(DRAFT, 5000)) }), '/journal?focus=e9');
    await screen.findByDisplayValue('Miete e9');
    await act(async () => go('/journal?focus=e8'));
    expect(await screen.findByDisplayValue('Miete e8')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Miete e9')).toBeNull();
  });
  it('a save that answers late never closes the drawer that stands there by then', async () => {
    const OTHER = row('e8', { status: 'draft', number: null });
    let answer: () => void = () => {};
    const slow = new Promise<void>((r) => (answer = r));
    page(withDraft({ get_entry: (i) => (i.entryId === 'e8' ? stored(OTHER, 8000) : stored(DRAFT, 5000)), save_draft: async () => { await slow; return ok({ entryId: 'e9' }); } }), '/journal?focus=e9');
    fireEvent.change(await screen.findByDisplayValue('Miete e9'), { target: { value: 'Miete e9 neu' } });
    await waitFor(() => expect(screen.getByRole('button', { name: /Save draft/ })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: /Save draft/ }));
    await act(async () => go('/journal?focus=e8'));
    await userEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    expect(await screen.findByDisplayValue('Miete e8')).toBeInTheDocument();
    await act(async () => {
      answer();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(screen.getByDisplayValue('Miete e8')).toBeInTheDocument();
  });
  it('of two addresses in a row the last one counts, whichever answers first', async () => {
    let answer: () => void = () => {};
    const slow = new Promise<void>((r) => (answer = r));
    page({ journal_summary: { status: 200, body: summaryOf([row('e1'), row('e7'), row('e8')]) }, get_entry: async (i) => { if (i.entryId === 'e8') await slow; return stored(row(String(i.entryId)), 5000); } });
    await screen.findByRole('button', { name: 'Miete e1' });
    await act(async () => go('/journal?entry=e8'));
    await act(async () => go('/journal?entry=e7'));
    await waitFor(() => expect(document.querySelector('.jl-row--open')).toHaveAttribute('data-entry', 'e7'));
    await act(async () => {
      answer();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(document.querySelector('.jl-row--open')).toHaveAttribute('data-entry', 'e7');
  });
  it('an entry of the closing is taken back on the page Abschluss, in its month and at its step', async () => {
    const entry = row('e1', { date: '2026-11-30' });
    page({
      journal_summary: { status: 200, body: summaryOf([entry]) },
      get_entry: ok({ entry, lines: lines(5000), notes: [], reversalOwner: { verb: 'accrual_reverse' }, receiptRecords: [] }),
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Miete e1' }));
    const opened = document.querySelector('.jl-row--open') as HTMLElement;
    await waitFor(() => expect(within(opened.closest('.jl-card') as HTMLElement).getAllByRole('button', { name: /More/ }).length).toBeGreaterThan(0));
    await userEvent.click(within(opened.closest('.jl-card') as HTMLElement).getAllByRole('button', { name: /More/ }).at(-1) as HTMLElement);
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Reverse' }));
    expect(await screen.findByRole('link', { name: 'Go to closing' })).toHaveAttribute('href', '/abschluss?period=2026-11&step=accruals');
  });
  it('leaves the archive for the booking it names', async () => {
    page({ journal_summary: { status: 200, body: summaryOf([row('e1')]) }, get_entry: stored(row('e1'), 5000), legacy_archive_query: ok({ rows: [] }) });
    await screen.findByRole('button', { name: 'Miete e1' });
    await userEvent.click(screen.getByRole('button', { name: 'More' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: /Archive/ }));
    await waitFor(() => expect(document.querySelector('.jl-card')).toBeNull());
    await act(async () => go('/journal?entry=e1'));
    await waitFor(() => expect(document.querySelector('.jl-row--open')).toHaveAttribute('data-entry', 'e1'));
  });
  it('an account without a booking says nothing matches, never that the period is empty', async () => {
    page({ journal_summary: { status: 200, body: summaryOf() } }, '/journal?account=1100');
    expect(await screen.findByRole('heading', { name: 'No entry matches.' })).toBeInTheDocument();
  });
});
