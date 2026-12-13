/**
 * D254 item 5: a reminder letter the person mailed themselves is marked "Als versandt per Post markieren".
 *
 * The control is the shared `IconButton` (the Markieren flag, named for the act) beside the letter's download, on an
 * issued run's letter that has not left (an email whose outcome is unknown included, owner answer A), for someone who
 * may operate dunning and send. It asks for the day (the Swiss today by default, the shared `DateField`, bounded by
 * the letter date and today) and names the
 * engine's consequence sentence before it writes; the posted letter then says when it went out. The canned payloads
 * mirror the engine's real shapes, exercised end to end by `test/dunning/d254-posted-letter.test.mjs`.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesContext, CAP, type Capabilities } from '../../lib/capabilities';
import Dunning from './index';
import { bookTodayIso, parsePostingRefusal } from './model';
import { resetBookZones, setActiveBook } from '../../lib/bookDay';
import accountsFixture from '../Accounts/list-accounts.fixture.json';

type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;

const ok = (data: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function fakeTransport(canned: Canned): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
}

const LEVELS = [1, 2, 3].map((level) => ({
  level,
  daysOverdue: level * 10,
  minIntervalDays: 10,
  deadlineDays: 10,
  feeMinor: 0,
  bookFee: false,
  feeIncomeAccountId: null,
  taxCode: null,
  showInterest: false,
  interestBp: 500,
  templateKey: 'standard',
}));

const ITEM = {
  documentId: 'doc_1',
  debtorId: 'c_1',
  debtorName: 'Beispiel Kunde AG',
  number: 'R-2026-0001',
  level: 1,
  currency: 'CHF',
  overdueMinor: 108100,
  feeMinor: 0,
  feeBooked: false,
  demandedFeeMinor: 0,
  interestMinor: null,
  daysOverdue: 45,
  dueDate: '2026-06-01',
  sentAt: null,
  sendError: null,
};

function group(extra: Record<string, unknown> = {}) {
  return {
    debtorId: 'c_1',
    debtorName: 'Beispiel Kunde AG',
    itemCount: 1,
    maxLevel: 1,
    totalsByCurrency: { CHF: 108100 },
    sent: false,
    sendError: null,
    postedOn: null,
    letterDate: '2026-07-16',
    ...extra,
  };
}

function canned(status: string, g: Record<string, unknown>, extra: Canned = {}): Canned {
  const run = {
    runId: 'run_1',
    runDate: '2026-07-16',
    status,
    feeEntryId: null,
    feeSkippedReason: null,
    createdAt: '2026-07-16T00:00:00.000Z',
    issuedAt: status === 'proposed' ? null : '2026-07-16T00:00:00.000Z',
    sentAt: null,
    items: [ITEM],
    debtors: [g],
  };
  return {
    list_saved_views: ok({ entityKind: 'dunning_run', savedViews: [] }),
    list_accounts: ok(accountsFixture),
    vat_codes: ok({ taxCodes: [] }),
    get_dunning_config: ok({ levels: LEVELS, configured: true, interestFloorBp: 500 }),
    list_dunning_runs: ok({
      runs: [{ runId: 'run_1', runDate: '2026-07-16', status, itemCount: 1, debtorCount: 1, maxLevel: 1, feeEntryId: null, feeSkippedReason: null, issuedAt: null, sentAt: null }],
      truncated: false,
    }),
    get_dunning_run: ok(run),
    ...extra,
  };
}

function caps(held: readonly string[]): Capabilities {
  return {
    whoami: { actor: 'studio', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'custom', capabilities: [...held] },
    can: (capability) => held.includes(capability),
    refresh: () => undefined,
  };
}

function renderDunning(c: Canned, held: readonly string[] = [CAP.readSales, CAP.dun, CAP.send]) {
  const client = new TillClient(fakeTransport(c));
  return render(
    <CapabilitiesContext.Provider value={caps(held)}>
      <MemoryRouter initialEntries={['/dunning?runId=run_1']}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <TillClientProvider client={client}>
              <Dunning />
            </TillClientProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </MemoryRouter>
    </CapabilitiesContext.Provider>,
  );
}


// Critic r2 minor 4: the participle before its verb, "Als per Post versandt markieren".
const MARK = 'Als per Post versandt markieren';

describe('Dunning: a letter sent by post (D254 item 5)', () => {
  it('the flag beside the letter asks for the day and the consequence, then marks it with a key', async () => {
    const post = vi.fn((input: Record<string, unknown>) =>
      ok({ runId: 'run_1', debtorId: 'c_1', postedOn: input.postedOn, letterDate: '2026-07-16', itemIds: ['di_1'], runStatus: 'sent' }),
    );
    const { container } = renderDunning(canned('issued', group(), { mark_dunning_letter_posted: post as unknown as Canned[string] }));
    const current = await screen.findByTestId('dunning-current');
    const flag = await within(current).findByRole('button', { name: MARK });
    // The tooltip's second line names the letter (the IconButton description), never a caption on the page.
    expect(flag).toHaveAccessibleDescription('Mahnbrief an Beispiel Kunde AG');
    expect(post).not.toHaveBeenCalled();
    await userEvent.click(flag);
    const dialog = await screen.findByRole('dialog', { name: MARK });
    // The engine's own sentence, the same an approver reads.
    expect(within(dialog).getByText(/Hält fest, dass dieser Mahnbrief am gewählten Tag per Post versandt wurde/)).toBeInTheDocument();
    expect(within(dialog).getByRole('textbox', { name: 'Versandt am' })).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Als versandt markieren' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const input = post.mock.calls[0]?.[0] ?? {};
    expect(input).toMatchObject({ workspaceId: 'ws_test', runId: 'run_1', debtorId: 'c_1', postedOn: bookTodayIso('Europe/Zurich') });
    expect(typeof input.idempotencyKey).toBe('string');
    expect(await screen.findByText('Der Brief ist als per Post versandt markiert.')).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('Abbrechen writes nothing', async () => {
    const post = vi.fn(() => ok({}));
    renderDunning(canned('issued', group(), { mark_dunning_letter_posted: post as unknown as Canned[string] }));
    await userEvent.click(await screen.findByRole('button', { name: MARK }));
    const dialog = await screen.findByRole('dialog', { name: MARK });
    await userEvent.click(within(dialog).getAllByRole('button', { name: 'Abbrechen' })[0] as HTMLElement);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: MARK })).toBeNull());
    expect(post).not.toHaveBeenCalled();
  });

  it('a posted letter says when it went out, and offers the flag no more', async () => {
    renderDunning(canned('sent', group({ sent: true, postedOn: '2026-07-18' })));
    expect(await screen.findByText(/per Post versandt am 18\.07\.2026/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: MARK })).toBeNull();
    expect(screen.queryByText(/^\s*versendet\s*$/)).toBeNull();
  });

  it('no flag on a proposed run or without the send right', async () => {
    const { unmount } = renderDunning(canned('proposed', group()));
    await screen.findByTestId('dunning-current');
    expect(screen.queryByRole('button', { name: MARK })).toBeNull();
    unmount();
    renderDunning(canned('issued', group()), [CAP.readSales, CAP.dun]);
    await screen.findByRole('button', { name: 'Mahnbrief für Beispiel Kunde AG herunterladen' });
    expect(screen.queryByRole('button', { name: MARK })).toBeNull();
  });

  it('an emailed letter keeps its plain sent marker', async () => {
    renderDunning(canned('sent', group({ sent: true })));
    await screen.findByRole('button', { name: 'Mahnbrief für Beispiel Kunde AG herunterladen' });
    expect(screen.queryByText(/per Post versandt/)).toBeNull();
    expect(screen.queryByRole('button', { name: MARK })).toBeNull();
  });

  it('owner answer A: a letter whose email outcome is unknown (dispatching) offers the flag too', async () => {
    const post = vi.fn((input: Record<string, unknown>) =>
      ok({ runId: 'run_1', debtorId: 'c_1', postedOn: input.postedOn, letterDate: '2026-07-16', itemIds: ['di_1'], runStatus: 'sent' }),
    );
    renderDunning(canned('issued', group({ sendError: 'dispatching' }), { mark_dunning_letter_posted: post as unknown as Canned[string] }));
    await userEvent.click(await screen.findByRole('button', { name: MARK }));
    const dialog = await screen.findByRole('dialog', { name: MARK });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Als versandt markieren' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  });

  it.each([
    ['already_posted', 'Dieser Brief ist bereits versandt.'],
    ['already_sent', 'Dieser Brief ist bereits versandt.'],
    ['invalid_input', 'Das Datum liegt vor dem Briefdatum oder in der Zukunft.'],
    ['human_only', 'Die Aktion ist fehlgeschlagen. Versuche es noch einmal.'],
  ])('a refusal %s says so in the note, and the run is read again', async (error, note) => {
    const post = vi.fn((): RestResponse => ({ status: 422, body: { ok: false, error } }));
    let reads = 0;
    const read = (): RestResponse => {
      reads += 1;
      return (canned('issued', group()).get_dunning_run as RestResponse);
    };
    renderDunning(canned('issued', group(), { mark_dunning_letter_posted: post as unknown as Canned[string], get_dunning_run: read }));
    await userEvent.click(await screen.findByRole('button', { name: MARK }));
    const dialog = await screen.findByRole('dialog', { name: MARK });
    const before = reads;
    await userEvent.click(within(dialog).getByRole('button', { name: 'Als versandt markieren' }));
    expect(await screen.findByText(note)).toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(reads).toBeGreaterThan(before));
  });
});

describe('bookTodayIso (D254 critic minor 4, r2 minor 5)', () => {
  afterEach(() => {
    vi.useRealTimers();
    resetBookZones();
  });

  it('is the Zurich calendar day, not the UTC date, across midnight in summer and winter time', () => {
    expect(bookTodayIso('Europe/Zurich', new Date('2026-10-14T21:59:00.000Z'))).toBe('2026-10-14');
    expect(bookTodayIso('Europe/Zurich', new Date('2026-10-14T22:15:00.000Z'))).toBe('2026-10-15');
    expect(bookTodayIso('Europe/Zurich', new Date('2026-12-31T22:59:00.000Z'))).toBe('2026-12-31');
    expect(bookTodayIso('Europe/Zurich', new Date('2026-12-31T23:00:00.000Z'))).toBe('2027-01-01');
  });

  it('is the UTC day for a book whose time.zone is UTC', () => {
    expect(bookTodayIso('UTC', new Date('2026-10-14T23:30:00.000Z'))).toBe('2026-10-14');
  });

  // The zone seam re-cut (paper critic change 2): the surface keeps no zone of its own. Its config answer still
  // carries `settings.timeZone`, and that copy is IGNORED: the day is cut in the zone the engine stated on its answers
  // for the active book (the stamp `TillClient.call` stores), so a zone changed while the screen is open is followed.
  it('the dialog cuts today in the zone the engine stated for the book (UTC), not in the config\'s stale copy', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-14T23:30:00.000Z') });
    setActiveBook('ws_test');
    const post = vi.fn((input: Record<string, unknown>) =>
      ok({ runId: 'run_1', debtorId: 'c_1', postedOn: input.postedOn, letterDate: '2026-07-16', itemIds: ['di_1'], runStatus: 'sent' }),
    );
    const base = canned('issued', group(), { mark_dunning_letter_posted: post as unknown as Canned[string] });
    renderDunning({
      ...base,
      // The config's own copy says Zurich (stale); the engine's stamp on the run answer says UTC (current).
      get_dunning_config: { ...ok({ levels: LEVELS, configured: true, interestFloorBp: 500, settings: { timeZone: 'Europe/Zurich' } }), bookZone: 'Europe/Zurich' },
      get_dunning_run: { ...(base.get_dunning_run as RestResponse), bookZone: 'UTC' },
    });
    await userEvent.click(await screen.findByRole('button', { name: MARK }));
    const dialog = await screen.findByRole('dialog', { name: MARK });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Als versandt markieren' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]?.[0]).toMatchObject({ postedOn: '2026-10-14' });
  });

  it('a config copy that says UTC does not move the day when the engine states Zurich', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-14T23:30:00.000Z') });
    setActiveBook('ws_test');
    const post = vi.fn((input: Record<string, unknown>) =>
      ok({ runId: 'run_1', debtorId: 'c_1', postedOn: input.postedOn, letterDate: '2026-07-16', itemIds: ['di_1'], runStatus: 'sent' }),
    );
    const base = canned('issued', group(), { mark_dunning_letter_posted: post as unknown as Canned[string] });
    renderDunning({
      ...base,
      get_dunning_config: { ...ok({ levels: LEVELS, configured: true, interestFloorBp: 500, settings: { timeZone: 'UTC' } }), bookZone: 'Europe/Zurich' },
    });
    await userEvent.click(await screen.findByRole('button', { name: MARK }));
    const dialog = await screen.findByRole('dialog', { name: MARK });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Als versandt markieren' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]?.[0]).toMatchObject({ postedOn: '2026-10-15' });
  });

  it('the dialog offers the Swiss today and sends it, whatever the UTC date says', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-14T23:30:00.000Z') });
    const post = vi.fn((input: Record<string, unknown>) =>
      ok({ runId: 'run_1', debtorId: 'c_1', postedOn: input.postedOn, letterDate: '2026-07-16', itemIds: ['di_1'], runStatus: 'sent' }),
    );
    renderDunning(canned('issued', group(), { mark_dunning_letter_posted: post as unknown as Canned[string] }));
    await userEvent.click(await screen.findByRole('button', { name: MARK }));
    const dialog = await screen.findByRole('dialog', { name: MARK });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Als versandt markieren' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]?.[0]).toMatchObject({ postedOn: '2026-10-15' });
  });
});

describe('Dunning: the owner\'s answers of 28.11.2026', () => {
  it('A: a letter posted and then also emailed shows both days', async () => {
    renderDunning(canned('sent', group({ sent: true, postedOn: '2026-07-18', emailedOn: '2026-07-19' })));
    expect(await screen.findByText(/per Post versandt am 18\.07\.2026/)).toBeInTheDocument();
    expect(screen.getByText(/E-Mail zugestellt am 19\.07\.2026/)).toBeInTheDocument();
  });

  it('A: a posted letter with no delivered email shows the posting alone', async () => {
    renderDunning(canned('sent', group({ sent: true, postedOn: '2026-07-18', emailedOn: null })));
    expect(await screen.findByText(/per Post versandt am 18\.07\.2026/)).toBeInTheDocument();
    expect(screen.queryByText(/E-Mail zugestellt/)).toBeNull();
  });

  it('C: a letter whose invoice changed is refused in the dialog, which names the change and asks for a reason', async () => {
    const post = vi.fn((input: Record<string, unknown>): RestResponse =>
      input.reason === undefined
        ? { status: 422, body: { ok: false, error: 'changed_since_issue', changedItems: [{ documentId: 'doc_1', reason: 'paid' }], needs: 'reason' } }
        : ok({ runId: 'run_1', debtorId: 'c_1', postedOn: input.postedOn, letterDate: '2026-07-16', itemIds: ['di_1'], runStatus: 'sent', changedItems: [{ documentId: 'doc_1', reason: 'paid' }], reason: input.reason }),
    );
    const { container } = renderDunning(canned('issued', group(), { mark_dunning_letter_posted: post as unknown as Canned[string] }));
    await userEvent.click(await screen.findByRole('button', { name: MARK }));
    const dialog = await screen.findByRole('dialog', { name: MARK });
    expect(within(dialog).queryByRole('textbox', { name: 'Begründung' })).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Als versandt markieren' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    // The dialog stays, names the invoice and what changed, and asks for the reason.
    expect(await within(dialog).findByText(/Seit dem Ausstellen geändert: R-2026-0001 bezahlt/)).toBeInTheDocument();
    const reason = within(dialog).getByRole('textbox', { name: 'Begründung' });
    const confirm = within(dialog).getByRole('button', { name: 'Als versandt markieren' });
    expect(confirm).toBeDisabled();
    await userEvent.type(reason, '   ');
    expect(confirm).toBeDisabled();
    await userEvent.clear(reason);
    await userEvent.type(reason, 'Lag schon im Briefkasten');
    expect(confirm).toBeEnabled();
    expect(await axe(container)).toHaveNoViolations();
    await userEvent.click(confirm);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    const second = post.mock.calls[1]?.[0] ?? {};
    expect(second).toMatchObject({ runId: 'run_1', debtorId: 'c_1', reason: 'Lag schon im Briefkasten' });
    expect(second.idempotencyKey).not.toBe(post.mock.calls[0]?.[0]?.idempotencyKey);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: MARK })).toBeNull());
    expect(await screen.findByText('Der Brief ist als per Post versandt markiert.')).toBeInTheDocument();
  });

  it('C: cancelling the refused dialog writes nothing more, and a new dialog asks no reason first', async () => {
    const post = vi.fn((): RestResponse => ({
      status: 422,
      body: { ok: false, error: 'changed_since_issue', changedItems: [{ documentId: 'doc_1', reason: 'credited' }], needs: 'reason' },
    }));
    renderDunning(canned('issued', group(), { mark_dunning_letter_posted: post as unknown as Canned[string] }));
    await userEvent.click(await screen.findByRole('button', { name: MARK }));
    let dialog = await screen.findByRole('dialog', { name: MARK });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Als versandt markieren' }));
    expect(await within(dialog).findByText(/R-2026-0001 gutgeschrieben/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getAllByRole('button', { name: 'Abbrechen' })[0] as HTMLElement);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: MARK })).toBeNull());
    expect(post).toHaveBeenCalledTimes(1);
    await userEvent.click(await screen.findByRole('button', { name: MARK }));
    dialog = await screen.findByRole('dialog', { name: MARK });
    expect(within(dialog).queryByRole('textbox', { name: 'Begründung' })).toBeNull();
  });
});

describe('Dunning: the critic r3 minors', () => {
  it('a posted letter whose in-flight email never settled says the email may have arrived too', async () => {
    renderDunning(canned('sent', group({ sent: true, postedOn: '2026-07-18', emailedOn: null, emailUnsettled: true })));
    expect(await screen.findByText(/per Post versandt am 18\.07\.2026/)).toBeInTheDocument();
    expect(screen.getByText(/die E-Mail ist vielleicht auch angekommen/)).toBeInTheDocument();
  });

  it('a posted letter whose email settled (or was never on the wire) says nothing more', async () => {
    renderDunning(canned('sent', group({ sent: true, postedOn: '2026-07-18', emailedOn: null, emailUnsettled: false })));
    expect(await screen.findByText(/per Post versandt am 18\.07\.2026/)).toBeInTheDocument();
    expect(screen.queryByText(/vielleicht auch angekommen/)).toBeNull();
  });

  it('parsePostingRefusal keeps an empty list for a refusal whose entries cannot be read', () => {
    expect(parsePostingRefusal({ ok: false, error: 'changed_since_issue', changedItems: [{ documentId: 7 }, 'x'], needs: 'reason' })).toEqual([]);
    expect(parsePostingRefusal({ ok: false, error: 'already_sent' })).toBeNull();
  });

  it('a refusal with no readable entry still names that the invoices changed, and asks for a reason', async () => {
    const post = vi.fn((): RestResponse => ({
      status: 422,
      body: { ok: false, error: 'changed_since_issue', changedItems: [{ documentId: 7, reason: 'unknown_cause' }], needs: 'reason' },
    }));
    renderDunning(canned('issued', group(), { mark_dunning_letter_posted: post as unknown as Canned[string] }));
    await userEvent.click(await screen.findByRole('button', { name: MARK }));
    const dialog = await screen.findByRole('dialog', { name: MARK });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Als versandt markieren' }));
    expect(await within(dialog).findByText('Rechnungen dieser Mahnung wurden seit dem Ausstellen geändert.')).toBeInTheDocument();
    expect(within(dialog).queryByText(/Seit dem Ausstellen geändert:/)).toBeNull();
    expect(within(dialog).getByRole('textbox', { name: 'Begründung' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Als versandt markieren' })).toBeDisabled();
  });
});

describe('Dunning: D254 owner\'s answer 2 after the landing (08.12.2026), a letter posted before its re-freeze', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a day before the re-issued letter date but not before the run date can be chosen; the refusal names the re-freeze and asks for a reason', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-07-25T09:00:00.000Z') });
    const post = vi.fn((input: Record<string, unknown>): RestResponse =>
      input.reason === undefined
        ? { status: 422, body: { ok: false, error: 'changed_since_issue', changedItems: [{ documentId: 'doc_1', reason: 'letter_refrozen' }], needs: 'reason' } }
        : ok({ runId: 'run_1', debtorId: 'c_1', postedOn: input.postedOn, letterDate: '2026-07-23', itemIds: ['di_1'], runStatus: 'sent', changedItems: [{ documentId: 'doc_1', reason: 'letter_refrozen' }], reason: input.reason }),
    );
    // The fee was reversed on 23.07 under dunning.letter_date = today: the letter now carries 23.07, the run 16.07.
    const { container } = renderDunning(canned('issued', group({ letterDate: '2026-07-23' }), { mark_dunning_letter_posted: post as unknown as Canned[string] }));
    await userEvent.click(await screen.findByRole('button', { name: MARK }));
    const dialog = await screen.findByRole('dialog', { name: MARK });
    const day = within(dialog).getByRole('textbox', { name: 'Versandt am' });
    await userEvent.clear(day);
    await userEvent.type(day, '20.07.2026{Enter}');
    const confirm = within(dialog).getByRole('button', { name: 'Als versandt markieren' });
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]?.[0]).toMatchObject({ postedOn: '2026-07-20' });
    expect(await within(dialog).findByText('Nach diesem Tag ohne Gebühr neu ausgestellt. Der versandte Brief enthielt die Gebühr noch.')).toBeInTheDocument();
    // Only the re-freeze: no "changed since issue" line for an invoice.
    expect(within(dialog).queryByText(/Seit dem Ausstellen geändert/)).toBeNull();
    const reason = within(dialog).getByRole('textbox', { name: 'Begründung' });
    expect(confirm).toBeDisabled();
    await userEvent.type(reason, 'Originalbrief am 20.07. eingeworfen');
    expect(confirm).toBeEnabled();
    expect(await axe(container)).toHaveNoViolations();
    await userEvent.click(confirm);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1]?.[0]).toMatchObject({ postedOn: '2026-07-20', reason: 'Originalbrief am 20.07. eingeworfen' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: MARK })).toBeNull());
  });

  it('a day before the run date stays out of reach', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-07-25T09:00:00.000Z') });
    const post = vi.fn(() => ok({}));
    renderDunning(canned('issued', group({ letterDate: '2026-07-23' }), { mark_dunning_letter_posted: post as unknown as Canned[string] }));
    await userEvent.click(await screen.findByRole('button', { name: MARK }));
    const dialog = await screen.findByRole('dialog', { name: MARK });
    const day = within(dialog).getByRole('textbox', { name: 'Versandt am' });
    await userEvent.clear(day);
    await userEvent.type(day, '15.07.2026{Enter}');
    expect(within(dialog).getByRole('button', { name: 'Als versandt markieren' })).toBeDisabled();
    expect(post).not.toHaveBeenCalled();
  });

  it('a re-freeze beside a paid invoice names both', async () => {
    const post = vi.fn((): RestResponse => ({
      status: 422,
      body: { ok: false, error: 'changed_since_issue', changedItems: [{ documentId: 'doc_1', reason: 'paid' }, { documentId: 'doc_1', reason: 'letter_refrozen' }], needs: 'reason' },
    }));
    renderDunning(canned('issued', group(), { mark_dunning_letter_posted: post as unknown as Canned[string] }));
    await userEvent.click(await screen.findByRole('button', { name: MARK }));
    const dialog = await screen.findByRole('dialog', { name: MARK });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Als versandt markieren' }));
    expect(await within(dialog).findByText('Seit dem Ausstellen geändert: R-2026-0001 bezahlt')).toBeInTheDocument();
    expect(within(dialog).getByText(/Nach diesem Tag ohne Gebühr neu ausgestellt/)).toBeInTheDocument();
  });

  it('parsePostingRefusal reads the new cause', () => {
    expect(parsePostingRefusal({ ok: false, error: 'changed_since_issue', changedItems: [{ documentId: 'doc_1', reason: 'letter_refrozen' }], needs: 'reason' })).toEqual([
      { documentId: 'doc_1', reason: 'letter_refrozen' },
    ]);
  });
});
