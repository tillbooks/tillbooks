/**
 * The page «Abschluss» (G22 §11): what it asks the engine, what it sends, and when it sends nothing. The behaviour of
 * the retired pages Perioden and Checklisten that guards money is kept here: padlocks, one key per write, the lock
 * refusals in words, and a year that is only closed directly after a readable answer that no guided year-end is open.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { axe } from 'jest-axe';

import listAccountsFixture from '../Accounts/list-accounts.fixture.json';
import { useWorkspace, WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { consequenceSentence } from '../../lib/approval-tiers';
import { CAP, CapabilitiesContext } from '../../lib/capabilities';
import { TillClient, type RestResponse } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { installMemoryStorage } from '../../lib/test-support';
import { watchReads } from '../../test-transport';
import { Closing } from './Closing';
import { checklist, item, lock, month, ok, overview, refuse, step, year, PERSON } from './fixtures';

installMemoryStorage();

type Input = Record<string, unknown>;
type Handler = RestResponse | ((input: Input) => RestResponse | Promise<RestResponse>);
type Handlers = Record<string, Handler>;
interface Sent {
  action: string;
  input: Input;
}

const WRITES = /^(close_|reopen_|unlock_|checklist_(start|item|abandon)|closing_assign|accrual_(create|post|reverse)|post_|record_|approve_|book_|settings_set)/;
const NONE = ok({ runs: [] });
const NOVEMBER = month('2026-11');
/** The PINNED recording of `list_accounts`, never a literal. */
const ACCOUNTS = ok(listAccountsFixture);

const BASE: Handlers = {
  closing_overview: ok(overview('2026', [month('2026-12', { phase: 'running', openSteps: null }), NOVEMBER, month('2026-10', { phase: 'soft', lock: lock(), openSteps: 0 }), month('2026-09', { phase: 'hard', lock: lock({ kind: 'hard', reason: 'vat_filed' }), openSteps: 0 })])),
  closing_get: (input) => ok(input.period === '2026-11' ? NOVEMBER : String(input.period).length === 4 ? year(String(input.period)) : month(String(input.period))),
  checklist_list: NONE,
  settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'closing.due_days' ? 10 : 'hide' } }),
};

function Where() {
  const l = useLocation();
  return <output data-testid="where">{`${l.pathname}${l.search}`}</output>;
}
let switchTo: (id: string | null) => void = () => undefined;
function Switch() {
  switchTo = useWorkspace().setWorkspaceId;
  return null;
}

function show(handlers: Handlers = {}, opts: { path?: string; can?: (c: string) => boolean; locale?: 'en' | 'de-CH'; workspaceId?: string | null } = {}) {
  const sent: Sent[] = [];
  const all: Handlers = { ...BASE, ...handlers };
  const transport = watchReads(async (action, input) => {
    sent.push({ action, input: input as Input });
    const h = all[action];
    if (h === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof h === 'function' ? h(input as Input) : h;
  });
  const utils = render(
    <MemoryRouter initialEntries={[opts.path ?? '/abschluss']}>
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider initialLocale={opts.locale ?? 'en'}>
          <CapabilitiesContext.Provider value={{ whoami: null, can: opts.can ?? (() => true), refresh: () => undefined }}>
            <WorkspaceProvider initialId={opts.workspaceId === undefined ? 'ws_a' : opts.workspaceId}>
              <Switch />
              <Closing />
              <Where />
            </WorkspaceProvider>
          </CapabilitiesContext.Provider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>,
  );
  const writes = () => sent.filter((s) => WRITES.test(s.action));
  return { ...utils, sent, writes, transport, user: userEvent.setup() };
}

const card = async (period: string): Promise<HTMLElement> => waitFor(() => {
  const el = document.querySelector<HTMLElement>(`.clo-card[data-period="${period}"]`);
  if (el === null) throw new Error(`no card for ${period}`);
  return el;
});
const at = (period: string, view: Input): Handlers => ({ closing_get: ok({ ...view, period }) });
async function openMore(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole('button', { name: 'More' }));
  return screen.findByRole('menuitem', { name });
}

describe('Abschluss, the states', () => {
  it('LOADING: skeletons while the reads are in flight', async () => {
    const { transport } = show({ closing_overview: () => new Promise<RestResponse>(() => {}), closing_get: () => new Promise<RestResponse>(() => {}) });
    await transport.started('closing_overview');
    expect(screen.getAllByText(/Loading the closing/).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /^Close/ })).toBeNull();
  });

  it('ERROR: the banner, and its retry asks again', async () => {
    let n = 0;
    const { user } = show({ closing_overview: () => ((n += 1) === 1 ? refuse('unexpected_error') : (BASE.closing_overview as RestResponse)) });
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    await card('2026-11');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('DENIED: a seat that may not read the books gets the permission page, no list and no act', async () => {
    show({ closing_overview: refuse('permission_denied'), closing_get: refuse('permission_denied') });
    await waitFor(() => expect(document.querySelector('.clo-two')).toBeNull());
    expect(screen.queryByRole('button', { name: /^Close/ })).toBeNull();
  });

  it('NO WORKSPACE: the way to the setup, and nothing is read', () => {
    const { sent } = show({}, { workspaceId: null });
    expect(screen.getByRole('link')).toHaveAttribute('href', '/setup');
    expect(sent).toEqual([]);
  });

  it('an answer it cannot read is an error, never a month without its lock', async () => {
    show({ closing_get: ok({ ...month('2026-11'), phase: 'hard', lock: null }) });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(document.querySelector('.clo-card[data-period]')).toBeNull();
  });
});

describe('Abschluss, months left and steps right', () => {
  it('opens on the newest month that waits, with one fact per period and no axe violation', async () => {
    const { container } = show();
    await card('2026-11');
    const list = screen.getByRole('navigation', { name: 'Periods' });
    const said = [...list.querySelectorAll('button[data-period]')].map((b) => `${b.getAttribute('data-period')}: ${b.querySelector('.clo-period__fact')?.textContent}`);
    expect(said).toEqual(['2026: 10 of 12', '2026-12: running', '2026-11: 1 open', '2026-10: soft', '2026-09: hard']);
    expect(list.querySelector('[data-period="2026-11"]')).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('heading', { name: 'November 2026' })).toBeInTheDocument();
    expect(screen.getByText('by 10.12.2026')).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('a step names who settled it: the books, or the person who ticked it', async () => {
    show();
    const rows = within(await card('2026-11'));
    expect(rows.getByRole('row', { name: /Bank lines/ })).toHaveTextContent('TILL');
    const answered = rows.getByRole('row', { name: /Accruals/ });
    expect(answered).toHaveTextContent('Lea Muster');
    expect(answered).toHaveTextContent('04.12.');
    expect(rows.getByRole('row', { name: /Unfinished entries/ })).not.toHaveTextContent('TILL');
  });

  it('a click picks the period and a step opens in the address; the link away knows this step as its way back', async () => {
    const { user } = show();
    await card('2026-11');
    await user.click(screen.getByText('October'));
    expect(screen.getByTestId('where')).toHaveTextContent('/abschluss?period=2026-10');
    await user.click(screen.getByText('November'));
    await user.click(within(await card('2026-11')).getByText('Unfinished entries'));
    expect(screen.getByTestId('where')).toHaveTextContent('/abschluss?period=2026-11&step=entries');
    await user.click(await screen.findByRole('link', { name: 'Open in Journal' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/journal?status=draft&to=2026-11-30');
  });

  it('browsing the year keeps the chosen month and reads only the list', async () => {
    const { user, sent } = show({ closing_overview: (i) => ok(i.year === '2025' ? overview('2025', [month('2025-12')]) : overview('2026', [NOVEMBER])) });
    await card('2026-11');
    await user.click(screen.getByRole('button', { name: /^2025/ }));
    expect(await screen.findByText('Year 2025')).toBeInTheDocument();
    expect(document.querySelector('.clo-card')).toHaveAttribute('data-period', '2026-11');
    expect(sent.filter((s) => s.action === 'closing_get').map((s) => s.input.period)).toEqual(['2026-11']);
  });

  it('the audit trail and the other checklists are one click away', async () => {
    const { user } = show({ get_audit_log: ok({ rows: [], chainVerified: true }) });
    await card('2026-11');
    await user.click(await openMore(user, 'Audit log'));
    expect(await screen.findByText('Chain verified')).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/abschluss?view=log');
  });
});

describe('Abschluss, a date gone by', () => {
  const late = (over: Record<string, unknown>) =>
    month('2026-10', { today: '2026-12-22', dueAt: '2026-11-10', openSteps: 2, steps: [step('accruals', 'open', 'unanswered', { dueAt: '2026-11-10' }), step('vat', 'open', 'not_filed', { dueAt: '2026-11-30' })], ...over });
  it('is said once in the head, a step names only a day of its own, and a locked month names none', async () => {
    const open = show({ ...at('2026-10', late({})) }, { path: '/abschluss?period=2026-10' });
    expect(await screen.findByText('by 10.11.2026', { selector: '.clo-late' })).toBeInTheDocument();
    expect(screen.queryByText('10.11.')).toBeNull();
    expect(screen.getByText('30.11.', { selector: '.clo-late' })).toBeInTheDocument();
    open.unmount();
    show({ ...at('2026-10', late({ phase: 'hard', lock: lock({ kind: 'hard' }) })) }, { path: '/abschluss?period=2026-10' });
    const locked = await card('2026-10');
    expect(within(locked).queryByText('30.11.')).toBeNull();
    expect(within(locked).queryByRole('columnheader', { name: /^Until|^By|^Due/ })).toBeNull();
  });

  it('the head of a running period says from when; its steps say nothing yet', async () => {
    show({ ...at('2026-12', month('2026-12', { phase: 'running', openSteps: null, dueAt: null, steps: [step('bank', 'waiting', 'period_running')] })) }, { path: '/abschluss?period=2026-12' });
    const running = await card('2026-12');
    expect(within(running).getAllByText(/01\.01\./)).toHaveLength(1);
    expect(within(running).queryByRole('columnheader', { name: /Who/ })).toBeNull();
  });

  it('the bank step says on hover which lines it counts', async () => {
    show({ ...at('2026-10', month('2026-10', { steps: [step('bank', 'open', 'lines_open', { count: 51 })] })) }, { path: '/abschluss?period=2026-10' });
    await userEvent.hover(within(await card('2026-10')).getByText('51 not booked'));
    expect((await screen.findAllByRole('tooltip')).map((x) => x.textContent).join('\n')).toMatch(/from .*10.* to 31.* that is not booked/);
  });

  it('a difference is named with its amount, and «Who» stands once a person settled a step', async () => {
    show({ ...at('2026-10', month('2026-10', { steps: [step('debtors', 'open', 'differs', { detail: { differenceMinor: -123450 } }), step('accruals', 'not_needed', 'answered_no', { by: PERSON, at: '2026-12-04T08:00:00.000Z' })] })) }, { path: '/abschluss?period=2026-10' });
    const shown = await card('2026-10');
    expect(within(shown).getByRole('row', { name: /Customer invoices/ })).toHaveTextContent(/difference to 1100: CHF.*1'234\.50/);
    expect(within(shown).getByRole('columnheader', { name: /Who/ })).toBeInTheDocument();
    expect(within(shown).getByText('Lea Muster')).toBeInTheDocument();
  });

  it('an agent that settled a step is named too', async () => {
    show({ ...at('2026-10', month('2026-10', { steps: [step('accruals', 'not_needed', 'answered_no', { by: { kind: 'agent', name: null } })] })) }, { path: '/abschluss?period=2026-10' });
    expect(within(await card('2026-10')).getByText('Agent')).toBeInTheDocument();
  });

  it('a difference below zero keeps its sign', async () => {
    show({ ...at('2026-10', month('2026-10', { steps: [step('debtors', 'open', 'differs', { detail: { differenceMinor: -123450 } }), step('creditors', 'open', 'differs', { detail: { differenceMinor: 500 } })] })) }, { path: '/abschluss?period=2026-10' });
    const shown = await card('2026-10');
    const [below, above] = [/Customer invoices/, /Vendor bills|Supplier/].map((name) => within(shown).getByRole('row', { name }));
    expect(below).toHaveTextContent(/CHF −1'234\.50/);
    expect(below?.querySelector('.clo-below')).not.toBeNull();
    expect(above).toHaveTextContent(/difference to 2000: CHF \+?5\.00/);
    expect(above?.querySelector('.clo-below')).toBeNull();
  });

  describe('a filter kept from another day', () => {
    const TWO = month('2026-10', { steps: [step('debtors', 'open', 'differs', { detail: { differenceMinor: 500 } }), step('fx', 'not_needed', 'no_positions')] });
    const keep = (filters: Record<string, string>) => window.localStorage.setItem('till.head.closing-steps', JSON.stringify({ filters, sort: null }));
    const names = async () => [...(await card('2026-10')).querySelectorAll('.clo-step__name')].map((e) => e.textContent);
    afterEach(() => {
      window.localStorage.removeItem('till.head.closing-steps');
      vi.unstubAllGlobals();
    });

    it('works on a column that stands, and hides nothing by one that does not', async () => {
      keep({ state: 'difference' });
      const first = show({ ...at('2026-10', TWO) }, { path: '/abschluss?period=2026-10' });
      expect(await names()).toEqual(['Customer invoices']);
      first.unmount();
      keep({ who: 'Lea', due: '2020' });
      show({ ...at('2026-10', TWO) }, { path: '/abschluss?period=2026-10' });
      expect(await names()).toHaveLength(2);
    });

    it('on a phone, where no filter is shown, hides no step; the state stands below the name', async () => {
      vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('1199'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
      keep({ state: 'difference' });
      show({ ...at('2026-10', TWO) }, { path: '/abschluss?period=2026-10' });
      expect(await names()).toHaveLength(2);
      const shown = await card('2026-10');
      expect(within(shown).getByRole('rowheader', { name: /Customer invoices.*difference to 1100: CHF/ })).toBeInTheDocument();
      expect(within(shown).queryByRole('columnheader', { name: /Status/ })).toBeNull();
    });
  });
});

describe('Abschluss, who does a step and by when', () => {
  const LEA = { userId: 'u_lea', name: 'Lea Muster', kind: 'human', carried: true, dueAt: null };
  const MEMBERS = ok({ members: [
    { userId: 'u_lea', displayName: 'Lea Muster', email: 'lea@example.ch', kind: 'human', status: 'active', suspendedAt: null },
    { userId: 'user_1', actorId: 'user_1', displayName: null, email: null, kind: 'human', status: 'active', suspendedAt: null },
    { userId: 'u_bot', displayName: 'Monatsagent', email: null, kind: 'agent', status: 'active', suspendedAt: null },
    { userId: 'u_out', displayName: 'Ernst Beispiel', email: null, kind: 'human', status: 'active', suspendedAt: '2026-12-01T00:00:00.000Z' },
  ] });
  const planned = (assignment: unknown, over: Input = {}) => month('2026-11', { steps: [step('bank', 'open', 'lines_open', { count: 2, assignment, ...over }), step('debtors', 'done', 'matches', { assignment })] });
  const open = { path: '/abschluss?period=2026-11&step=bank' };

  it('a person is stored when picked, without a save button, and «Undo» names who it was before', async () => {
    const { user, writes } = show({ ...at('2026-11', planned(LEA)), list_members: MEMBERS, closing_assign: ok({}) }, open);
    const rows = within(await card('2026-11'));
    // The open step shows the person in its field, and its own line does not say the name a second time.
    expect(rows.getByRole('row', { name: /Bank lines/ })).not.toHaveTextContent('Lea Muster');
    expect(rows.getByRole('combobox', { name: 'Who' })).toHaveTextContent('Lea Muster');
    // What the books settled stays theirs, whoever was named for it.
    expect(rows.getByRole('row', { name: /Customer invoices/ })).toHaveTextContent('TILL');
    await user.click(rows.getByRole('combobox', { name: 'Who' }));
    // Somebody who can no longer act is not offered; a seat without a name is, by the seat's own words, never by its id.
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['Nobody', 'Lea Muster', 'This installation', 'Monatsagent']);
    await user.click(screen.getByRole('option', { name: 'Monatsagent' }));
    expect(await screen.findByText('Assigned to Monatsagent')).toBeInTheDocument();
    expect(writes()).toEqual([{ action: 'closing_assign', input: { workspaceId: 'ws_a', period: '2026-11', stepId: 'bank', assigneeUserId: 'u_bot', idempotencyKey: expect.any(String) } }]);
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]?.input).toMatchObject({ assigneeUserId: 'u_lea' });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull());
  });

  it('a date is stored when it is read; emptied it gives the period\'s day back, and an empty default writes nothing', async () => {
    const { user, writes } = show({ ...at('2026-11', planned(null)), list_members: MEMBERS, closing_assign: ok({}) }, open);
    const field = within(await card('2026-11')).getByRole('textbox', { name: 'Due' });
    expect(field).toHaveValue('10.12.2026');
    await user.clear(field);
    await user.tab();
    expect(writes()).toEqual([]);
    const again = screen.getByRole('textbox', { name: 'Due' });
    expect(again).toHaveValue('10.12.2026');
    await user.clear(again);
    await user.type(again, '05.12.2026{Enter}');
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]?.input).toMatchObject({ stepId: 'bank', dueAt: '2026-12-05' });
    expect(writes()[0]?.input).not.toHaveProperty('assigneeUserId');
  });

  it('the VAT step names a month and a year as the return does (US-A07.18)', async () => {
    for (const [period, words] of [['2026-M12', '12/2026'], ['2026-Y', '2026']] as const) {
      const vat = month('2026-12', { steps: [step('vat', 'open', 'not_filed', { dueAt: '2027-02-28', detail: { period, dueAt: '2027-02-28' } })] });
      const { container, unmount } = show({ ...at('2026-12', vat), list_members: MEMBERS }, { path: '/abschluss?period=2026-12&step=vat' });
      await waitFor(() => expect(container.querySelector('.clo-line')?.textContent).toMatch(new RegExp(`(^|\\s)${words}(,|\\s|$)`)));
      expect(container.textContent).not.toContain(period);
      unmount();
    }
  });

  it('a day after the law\'s own for the VAT return is refused before it is sent', async () => {
    const vat = month('2026-12', { steps: [step('vat', 'open', 'not_filed', { dueAt: '2027-02-28', detail: { period: '2026-Q4', dueAt: '2027-02-28' } })] });
    const { user, writes } = show({ ...at('2026-12', vat), list_members: MEMBERS }, { path: '/abschluss?period=2026-12&step=vat' });
    const field = within(await card('2026-12')).getByRole('textbox', { name: 'Due' });
    await user.clear(field);
    await user.type(field, '15.03.2027{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('VAT is due on 28.02.2027 at the latest.');
    expect(writes()).toEqual([]);
  });

  it('PADLOCK: without the right the person and the date are text; a settled step and a locked month have no field', async () => {
    const { container, unmount } = show({ ...at('2026-11', planned(LEA)) }, { ...open, can: (c) => c !== 'manage_checklists' });
    const plan = within(await card('2026-11')).getByText('Lea Muster, by 10.12.2026').closest('p') as HTMLElement;
    expect(within(plan).getByRole('img')).toBeInTheDocument();
    expect(container.querySelector('.clo-plan [role="combobox"], .clo-plan input')).toBeNull();
    unmount();
    const done = show({ ...at('2026-11', planned(LEA)), list_members: MEMBERS }, { path: '/abschluss?period=2026-11&step=debtors' });
    await card('2026-11');
    expect(document.querySelector('.clo-plan')).toBeNull();
    done.unmount();
    show({ ...at('2026-11', { ...planned(LEA), phase: 'soft', lock: lock() }), list_members: MEMBERS }, open);
    await card('2026-11');
    expect(document.querySelector('.clo-plan')).toBeNull();
  });

  it('a filed month that still takes closing entries is planned like an open one (D327)', async () => {
    const filed = lock({ kind: 'hard', reason: 'vat_filed', takesClosingEntries: true });
    show({ ...at('2026-11', { ...planned(LEA), phase: 'hard', lock: filed }), list_members: MEMBERS }, open);
    expect(within(await card('2026-11')).getByRole('combobox', { name: 'Who' })).toBeInTheDocument();
  });

  it('a step\'s own day stands in the table of such a month without opening the step (D327)', async () => {
    const own = (l: ReturnType<typeof lock>) => ({ ...month('2026-11', { dueAt: '2026-12-10', steps: [step('bank', 'open', 'lines_open', { dueAt: '2026-12-05' })] }), phase: 'hard', lock: l });
    const page = show(at('2026-11', own(lock({ kind: 'hard', reason: 'vat_filed', takesClosingEntries: true }))), { path: '/abschluss?period=2026-11' });
    expect(within(await card('2026-11')).getByText('05.12.')).toBeInTheDocument();
    page.unmount();
    show(at('2026-11', own(lock({ kind: 'hard', reason: 'vat_filed' }))), { path: '/abschluss?period=2026-11' });
    expect(within(await card('2026-11')).queryByText('05.12.')).toBeNull();
  });

  it('a way back that is refused says so, and every ask has its own key', async () => {
    let asked = 0;
    const { user, writes } = show({ ...at('2026-11', planned(LEA)), list_members: MEMBERS, closing_assign: () => ((asked += 1) === 2 ? refuse('period_locked') : ok({})) }, open);
    const pick = async (name: string) => {
      await user.click(within(await card('2026-11')).getByRole('combobox', { name: 'Who' }));
      await user.click(await screen.findByRole('option', { name }));
    };
    await pick('Monatsagent');
    await user.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Not stored. Try again.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    await pick('Monatsagent');
    await waitFor(() => expect(writes()).toHaveLength(3));
    expect(new Set(writes().map((w) => w.input.idempotencyKey)).size).toBe(3);
    await screen.findByText('Assigned to Monatsagent');
  });

  it('a refused person says why and changes nothing', async () => {
    const { user } = show({ ...at('2026-11', planned(null)), list_members: MEMBERS, closing_assign: refuse('invalid_assignee') }, open);
    await user.click(within(await card('2026-11')).getByRole('combobox', { name: 'Who' }));
    await user.click(await screen.findByRole('option', { name: 'Lea Muster' }));
    expect(await screen.findByText('This person no longer works here. Pick somebody else.')).toHaveAttribute('role', 'alert');
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });
});

describe('Abschluss, closing and reopening a month', () => {
  it('says what happens and what is still open, closes once with its key, and reads the books again', async () => {
    let closed = false;
    const { user, writes } = show({
      closing_get: () => ok(closed ? month('2026-11', { phase: 'soft', lock: lock() }) : NOVEMBER),
      close_month: () => ((closed = true), ok({ lockId: 'l1' })),
    });
    await card('2026-11');
    await user.click(screen.getByRole('button', { name: 'Close November' }));
    const strip = screen.getByRole('group', { name: 'Close November 2026?' });
    expect(strip).toHaveTextContent('1 step is still open.');
    expect(strip).toHaveTextContent(consequenceSentence('close_month', 'en') ?? 'missing');
    expect(writes()).toEqual([]);
    await user.click(within(strip).getByRole('button', { name: 'Close anyway' }));
    expect(await screen.findByText(/^Month .*2026 closed\.$/)).toBeInTheDocument();
    expect(writes()).toHaveLength(1);
    expect(writes()[0]).toEqual({ action: 'close_month', input: { workspaceId: 'ws_a', period: '2026-11', idempotencyKey: expect.stringMatching(/.{8,}/) } });
    expect(await screen.findByRole('button', { name: 'Reopen November' })).toBeInTheDocument();
  });

  it('cancelling sends nothing', async () => {
    const { user, writes } = show();
    await card('2026-11');
    await user.click(screen.getByRole('button', { name: 'Close November' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('group', { name: /Close November/ })).toBeNull();
    expect(writes()).toEqual([]);
  });

  it('a running month waits: the act is off with the day it opens, and sends nothing', async () => {
    const { user, writes } = show(at('2026-12', month('2026-12', { phase: 'running' })), { path: '/abschluss?period=2026-12' });
    await card('2026-12');
    const close = screen.getByRole('button', { name: 'Close December' });
    expect(close).toHaveAttribute('aria-disabled', 'true');
    expect(close).toHaveAccessibleDescription('From 01.01.2027');
    await user.click(close);
    expect(screen.queryByRole('group', { name: /Close December/ })).toBeNull();
    expect(writes()).toEqual([]);
  });

  it('a soft month opens again with reopen_month; a hard one with unlock_period', async () => {
    const soft = show({ ...at('2026-10', month('2026-10', { phase: 'soft', lock: lock() })), reopen_month: ok({}) }, { path: '/abschluss?period=2026-10' });
    await card('2026-10');
    await soft.user.click(screen.getByRole('button', { name: 'Reopen October' }));
    await waitFor(() => expect(soft.writes()).toEqual([{ action: 'reopen_month', input: { workspaceId: 'ws_a', period: '2026-10', idempotencyKey: expect.any(String) } }]));
    soft.unmount();
    const hard = show({ ...at('2026-10', month('2026-10', { phase: 'hard', lock: lock({ kind: 'hard' }) })), unlock_period: ok({}) }, { path: '/abschluss?period=2026-10' });
    await card('2026-10');
    await hard.user.click(screen.getByRole('button', { name: 'Reopen October' }));
    await waitFor(() => expect(hard.writes()).toEqual([{ action: 'unlock_period', input: { workspaceId: 'ws_a', period: '2026-10', idempotencyKey: expect.any(String) } }]));
  });

  it.each([
    ['soft', 'reopen_month'],
    ['hard', 'unlock_period'],
  ])('a month closed by a person and filed as well: their own %s lock comes off with %s (D327)', async (kind, verb) => {
    const own = lock({ kind: 'hard', reason: 'vat_filed', ownLock: { kind, reason: null } });
    const page = show({ ...at('2026-10', month('2026-10', { phase: 'hard', lock: own })), [verb]: ok({}) }, { path: '/abschluss?period=2026-10' });
    await card('2026-10');
    await page.user.click(screen.getByRole('button', { name: 'Reopen October' }));
    await waitFor(() => expect(page.writes()).toEqual([{ action: verb, input: { workspaceId: 'ws_a', period: '2026-10', idempotencyKey: expect.any(String) } }]));
  });

  it('a filed month that still takes closing entries can be closed to the rest, and its steps act (D327)', async () => {
    const filed = lock({ kind: 'hard', reason: 'vat_filed', takesClosingEntries: true });
    const { user, writes } = show({ ...at('2026-10', month('2026-10', { phase: 'hard', lock: filed })), close_month: ok({}) }, { path: '/abschluss?period=2026-10' });
    await card('2026-10');
    await user.click(screen.getByRole('button', { name: 'Close October' }));
    await user.click(within(screen.getByRole('group', { name: 'Close October 2026?' })).getByRole('button', { name: /^Close/ }));
    await waitFor(() => expect(writes().map((w) => w.action)).toEqual(['close_month']));
  });

  it.each([
    ['vat_filed', lock({ kind: 'hard', reason: 'vat_filed' })],
    ['year_close', lock({ kind: 'hard', reason: 'year_close' })],
    ["the year's own lock", lock({ kind: 'soft', scope: 'year' })],
  ])('a month sealed by %s offers no way to open it', async (_n, l) => {
    show(at('2026-09', month('2026-09', { phase: l.kind, lock: l })), { path: '/abschluss?period=2026-09' });
    await card('2026-09');
    expect(screen.queryByRole('button', { name: /^(Close|Reopen) / })).toBeNull();
  });

  it.each([
    ['period_locked', /Period .* is locked, so nothing was posted\./],
    ['hard_lock_sealed', /legally sealed and cannot be reopened/],
  ])('the refusal %s is a sentence, not a code', async (code, words) => {
    const { user } = show({ ...at('2026-10', month('2026-10', { phase: 'soft', lock: lock() })), reopen_month: refuse(code, { period: '2026-10' }) }, { path: '/abschluss?period=2026-10' });
    await card('2026-10');
    await user.click(screen.getByRole('button', { name: 'Reopen October' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(words);
    expect(alert).not.toHaveTextContent(code);
  });

  it.each([
    ['close', month('2026-11'), 'manage_periods', 'Close November', 'Close periods'],
    ['reopen', month('2026-11', { phase: 'soft', lock: lock() }), 'manage_periods', 'Reopen November', 'Close periods'],
    ['unlock', month('2026-11', { phase: 'hard', lock: lock({ kind: 'hard' }) }), 'unlock_period', 'Reopen November', 'Unlock periods'],
  ])('PADLOCK: %s without its right is off, names the right, and sends nothing', async (_n, view, missing, name, right) => {
    const { user, writes } = show(at('2026-11', view), { can: (c) => c !== missing });
    await card('2026-11');
    const button = screen.getByRole('button', { name });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription(`Needs the right "${right}"`);
    expect(button.querySelector('svg')).not.toBeNull();
    await user.click(button);
    expect(screen.queryByRole('group', { name: /Close/ })).toBeNull();
    expect(writes()).toEqual([]);
  });
});

describe('Abschluss, closing the year', () => {
  const YEAR = '/abschluss?period=2025';
  const NO_RUN = year('2025', { run: null });

  it('through its checklist: asks first, then close_year with the run it belongs to', async () => {
    const { user, writes } = show({ closing_get: ok(year('2025')), close_year: ok({ result: 1234500, baseCurrency: 'CHF', closingEntryId: 'e9' }) }, { path: YEAR });
    await card('2025');
    await user.click(screen.getByRole('button', { name: 'Close the year' }));
    const strip = screen.getByRole('group', { name: 'Close Year 2025?' });
    expect(strip).toHaveTextContent(consequenceSentence('close_year', 'en') ?? 'missing');
    expect(writes()).toEqual([]);
    await user.click(within(strip).getByRole('button', { name: 'Close' }));
    expect(await screen.findByText(/12'345\.00/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View closing entry' })).toHaveAttribute('href', '/journal?entry=e9');
    expect(writes()).toEqual([{ action: 'close_year', input: { workspaceId: 'ws_a', year: '2025', runId: 'run_2025', idempotencyKey: expect.any(String) } }]);
  });

  it('no unit named, no figure: the result is never shown under a guessed currency', async () => {
    const { user } = show({ closing_get: ok(year('2025')), close_year: ok({ result: 1234500 }) }, { path: YEAR });
    await card('2025');
    await user.click(screen.getByRole('button', { name: 'Close the year' }));
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(await screen.findByText('Year 2025 closed.')).toBeInTheDocument();
    expect(screen.queryByText(/12'345/)).toBeNull();
  });

  it('sales that wait for their payout are said with number, sum and what follows, and closing anyway names both figures', async () => {
    const { user, writes } = show({ closing_get: ok(year('2025', { payoutSales: { events: 3, amountMinor: 120000, others: 1, othersAmountMinor: -3000 } })), close_year: ok({}) }, { path: YEAR });
    await user.click(await screen.findByRole('button', { name: 'Close the year' }));
    expect(await screen.findByTestId('payout-sales')).toHaveTextContent("3 sales of CHF 1'200.00 are not booked yet. 1 fee or transfer of CHF -30.00 is not booked yet. Only the payout books that, and after the close it no longer can.");
    await user.click(screen.getByRole('button', { name: 'Close anyway' }));
    await waitFor(() => expect(writes()).toEqual([{ action: 'close_year', input: { workspaceId: 'ws_a', year: '2025', runId: 'run_2025', payoutSalesSeen: { events: 3, amountMinor: 120000, others: 1, othersAmountMinor: -3000 }, idempotencyKey: expect.any(String) } }]));
  });

  describe('a closing rate is missing', () => {
    const rates = (mode: string) => ({ missingRates: { mode, periodEnd: '2025-12-31', currencies: ['EUR', 'USD'] } });
    const REASONS = ok({ setting: { value: 'optional' } });
    const seal = async (over: Record<string, Handler>, act: string) => {
      const shown = show({ close_year: ok({}), ...over }, { path: YEAR });
      await shown.user.click(await screen.findByRole('button', { name: 'Close the year' }));
      expect(await screen.findByTestId('missing-rates')).toHaveTextContent('The rate for EUR, USD at 31.12.2025 is missing.');
      return { ...shown, press: () => shown.user.click(screen.getByRole('button', { name: act })) };
    };

    it('warn: the strip names the currencies, and closing anyway says the person saw it', async () => {
      const { writes, press } = await seal({ closing_get: ok(year('2025', rates('warn'))), settings_get: REASONS }, 'Close anyway');
      expect(screen.queryByLabelText('Reason')).toBeNull();
      await press();
      await waitFor(() => expect(writes()).toEqual([{ action: 'close_year', input: { workspaceId: 'ws_a', year: '2025', runId: 'run_2025', missingRatesSeen: ['EUR', 'USD'], idempotencyKey: expect.any(String) } }]));
    });

    it('refuse: the exception says what it is, takes a reason where the company asks for one, and is sent as an override', async () => {
      const { user, writes, press } = await seal({ closing_get: ok(year('2025', rates('refuse'))), settings_get: REASONS }, 'Close as an exception');
      await user.type(await screen.findByLabelText('Reason'), 'Konto saldiert');
      await press();
      await waitFor(() => expect(writes()[0]?.input).toEqual({ workspaceId: 'ws_a', year: '2025', runId: 'run_2025', overrideMissingRates: ['EUR', 'USD'], overrideReason: 'Konto saldiert', idempotencyKey: expect.any(String) }));
    });

    it('nobody is asked for a reason where the company does not', async () => {
      const { writes, press } = await seal({ closing_get: ok(year('2025', rates('refuse'))) }, 'Close as an exception');
      expect(screen.queryByLabelText('Reason')).toBeNull();
      await press();
      await waitFor(() => expect(writes()[0]?.input).not.toHaveProperty('overrideReason'));
    });
  });

  it.each([
    ['soft_hard', 'soft', 'Soft lock'],
    ['closed_firm', 'closed', 'Closed'],
    ['closed_final', 'closed', 'Closed'],
  ])('the words of a closed month are the company\'s: %s', async (value, short, long) => {
    show({ ...at('2026-10', month('2026-10', { phase: 'soft', lock: lock() })), settings_get: ok({ setting: { value } }) }, { path: '/abschluss?period=2026-10' });
    await waitFor(async () => expect((await card('2026-10')).querySelector('.clo-card__fact')).toHaveTextContent(long));
    expect(document.querySelector('.clo-period[data-period="2026-10"] .clo-period__fact')).toHaveTextContent(short);
  });

  it('a refused choice does not stay marked; one that is through never shows the answer before it', async () => {
    const asked = (optionId: string | null) => year('2025', {
      steps: [step('accruals', 'open', 'items_open', { itemIds: ['accruals_needed', 'accruals_posted'] })],
      checklist: checklist('2025', [item('accruals_needed', { evidenceKind: 'choice', options: [{ id: 'yes', labelKey: 'checklists.choice.yes' }, { id: 'no', labelKey: 'checklists.choice.no' }], choice: optionId === null ? null : { optionId, source: 'human' }, status: optionId === null ? 'open' : 'done' }), item('accruals_posted', { evidenceKind: 'posting', verb: 'accrual_post' })]),
    });
    let through = false;
    const { user } = show({ closing_get: () => (through ? new Promise<RestResponse>((r) => { setTimeout(() => r(ok(asked('yes'))), 40); }) : ok(asked(null))), checklist_item_complete: () => (through ? ok({}) : refuse('run_abandoned')), accrual_list: ok({ accruals: [] }), provision_list: ok({ provisions: [] }), list_accounts: ACCOUNTS }, { path: `${YEAR}&step=accruals` });
    const yes = await screen.findByRole('radio', { name: 'Yes' });
    await user.click(yes);
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Yes' })).not.toBeChecked());
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Yes' })).toBeEnabled());
    through = true;
    const marks: boolean[] = [];
    const seen = new MutationObserver(() => {
      const mark = screen.queryByRole('radio', { name: 'Yes' }) as HTMLInputElement | null;
      if (mark !== null) marks.push(mark.checked);
    });
    seen.observe(document.body, { subtree: true, childList: true, attributes: true });
    await user.click(screen.getByRole('radio', { name: 'Yes' }));
    // Answered, the question gives way to what follows from it.
    await screen.findByRole('button', { name: 'New accrual' });
    seen.disconnect();
    expect(marks.length > 0 && marks.every(Boolean)).toBe(true);
  });

  it('a running year says of each step from when it counts', async () => {
    show({ closing_get: ok(year('2026', { phase: 'running', steps: [step('months', 'waiting', 'months_closed', { count: 10, total: 12 }), step('fx', 'waiting', 'period_running')] })) }, { path: '/abschluss?period=2026' });
    expect(await screen.findByRole('row', { name: /Foreign currenc/ })).toHaveTextContent('from 01.01.');
  });

  it('a question of the year comes first, and what follows from «Yes» stands only after it', async () => {
    const accruals = (optionId: string | null) => year('2025', {
      steps: [step('accruals', 'open', 'items_open', { itemIds: ['accruals_needed', 'accruals_posted', 'accruals_reversed_next_year'] })],
      checklist: checklist('2025', [item('accruals_needed', { evidenceKind: 'choice', options: [{ id: 'yes', labelKey: 'checklists.choice.yes' }, { id: 'no', labelKey: 'checklists.choice.no' }], choice: optionId === null ? null : { optionId, source: 'human' }, status: optionId === null ? 'open' : 'done' }), item('accruals_posted', { evidenceKind: 'posting', verb: 'accrual_post' }), item('accruals_reversed_next_year', { status: 'done' })]),
    });
    const first = show({ closing_get: ok(accruals(null)) }, { path: `${YEAR}&step=accruals` });
    await screen.findByRole('radio', { name: 'Yes' });
    expect(screen.getByRole('row', { name: /Accruals/ })).toHaveTextContent('not checked yet');
    expect([...document.querySelectorAll('.chk-line')].map((e) => e.getAttribute('data-item'))).toEqual(['accruals_needed']);
    expect(screen.queryByRole('button', { name: 'New accrual' })).toBeNull();
    first.unmount();
    show({ closing_get: ok(accruals('yes')), accrual_list: ok({ accruals: [] }), provision_list: ok({ provisions: [] }), list_accounts: ACCOUNTS }, { path: `${YEAR}&step=accruals` });
    expect(await screen.findByRole('button', { name: 'New accrual' })).toBeInTheDocument();
    // Nothing is booked, so nothing can be reversed in the new year: that line waits too.
    expect([...document.querySelectorAll('.chk-line')].map((e) => e.getAttribute('data-item'))).toEqual(['accruals_needed', 'accruals_posted']);
  });

  it.each([[[], 0], [['prov_t'], 1]] as const)('provisions answered with «No»: a waiting tax provision (%j) is shown there all the same', async (draftIds, shown) => {
    const answered = year('2025', {
      steps: [step('provisions', 'done', 'complete', { itemIds: ['provisions_needed', 'provisions_posted'] })],
      checklist: checklist('2025', [
        item('provisions_needed', { evidenceKind: 'choice', options: [{ id: 'yes', labelKey: 'checklists.choice.yes' }, { id: 'no', labelKey: 'checklists.choice.no' }], choice: { optionId: 'no', source: 'human' }, status: 'done' }),
        item('provisions_posted', { evidenceKind: 'posting', verb: 'provision_post', status: 'excluded' }),
        item('tax_provision_posted', { evidenceKind: 'posting', verb: 'provision_post', probeResult: { key: 'tax_provision_posted', found: false, reason: null, entryIds: [], reversalDate: null, detail: { draftIds, postedIds: [] } } }),
      ]),
    });
    show({ closing_get: ok(answered), accrual_list: ok({ accruals: [] }), provision_list: ok({ provisions: [] }), list_accounts: ACCOUNTS }, { path: `${YEAR}&step=provisions` });
    await waitFor(() => expect(document.querySelector('[data-item="provisions_needed"]')).not.toBeNull());
    if (shown === 1) await screen.findByRole('button', { name: 'New provision' });
    expect(screen.queryAllByRole('button', { name: 'New provision' })).toHaveLength(shown);
  });

  it.each([null, 'no', 'yes'] as const)('drafts of the year (D334): the step says how many and leads to the month of each, whatever was answered (%s)', async (optionId) => {
    // As the engine answers it (test/closing/year-steps-drafts.test.mjs): the last day is what the step's own list shows.
    const waiting = [{ dated: '2024-12-31', count: 1 }, { dated: '2025-06-01', count: 1 }, { dated: '2025-06-30', count: 2 }, { dated: '2025-12-15', count: 1 }, { dated: '2025-12-31', count: 1 }];
    const answered = year('2025', {
      steps: [
        step('accruals', 'open', 'drafts', { count: 6, itemIds: ['accruals_needed', 'accruals_posted'], detail: { drafts: 6, waiting } }),
        step('provisions', 'open', 'drafts', { count: 1, detail: { drafts: 1, waiting: [{ dated: '2025-12-31', count: 1 }] } }),
      ],
      checklist: checklist('2025', [
        item('accruals_needed', { evidenceKind: 'choice', options: [{ id: 'yes', labelKey: 'checklists.choice.yes' }, { id: 'no', labelKey: 'checklists.choice.no' }], choice: optionId === null ? null : { optionId, source: 'human' }, status: optionId === null ? 'open' : 'done' }),
        item('accruals_posted', { evidenceKind: 'posting', verb: 'accrual_post', status: optionId === 'no' ? 'excluded' : 'open', probeResult: { key: 'accruals_posted', found: false, reason: null, entryIds: [], reversalDate: null, detail: { draftIds: ['accrual_6'], postedIds: [] } } }),
      ]),
    });
    show({ closing_get: ok(answered), accrual_list: ok({ accruals: [] }), provision_list: ok({ provisions: [] }), list_accounts: ACCOUNTS }, { path: `${YEAR}&step=accruals` });
    const row = (id: string) => document.querySelector(`[data-step="${id}"]`)?.closest('tr') ?? null;
    await waitFor(() => expect(row('accruals')).toHaveTextContent('6 drafts'));
    expect(row('provisions')).toHaveTextContent('1 draft');
    const links = within(screen.getByRole('group', { name: 'Drafts' })).getAllByRole('link');
    expect(links.map((l) => [l.textContent, l.getAttribute('href')])).toEqual([
      ['December 2024 1', '/abschluss?period=2024-12&step=accruals'],
      ['June 2025 3', '/abschluss?period=2025-06&step=accruals'],
      ['December 2025 1', '/abschluss?period=2025-12&step=accruals'],
    ]);
    // The draft of the last day stands in the list below, whatever was answered.
    expect(await screen.findByRole('button', { name: 'New accrual' })).toBeInTheDocument();
  });

  describe('a counted draft always has one way to it: the tax provision, for every state of its three items', () => {
    const DRAFT = { draftIds: ['prov_t'], postedIds: [] };
    const cases = (['open', 'done', 'skipped', 'excluded'] as const).flatMap((preview) =>
      (['open', 'waits', 'skipped', 'excluded', 'done', 'unavailable'] as const).flatMap((posting) => (['open', 'skipped'] as const).flatMap((check) => [true, false].map((manage) => [preview, posting, check, manage] as const))),
    );
    it.each(cases)('proposal %s, booking %s, check %s, may manage: %s', async (preview, posting, check, manage) => {
      const found = posting === 'done' ? true : posting === 'unavailable' ? null : false;
      const view = year('2025', {
        steps: [step('tax', 'open', 'drafts', { count: 1, itemIds: ['tax_provision_preview', 'tax_provision_posted', 'tax_provision_plausible'], detail: { drafts: 1, waiting: [{ dated: '2025-12-31', count: 1 }] } })],
        checklist: checklist('2025', [
          item('tax_provision_preview', { evidenceKind: 'preview', verb: 'tax_provision_preview', status: preview }),
          item('tax_provision_posted', {
            evidenceKind: 'posting', verb: 'provision_post', previewOf: 'tax_provision_preview', reverseVerb: 'provision_reverse',
            status: posting === 'waits' || posting === 'unavailable' ? 'open' : posting, blockedBy: posting === 'waits' ? 'tax_provision_preview' : null,
            probeResult: { key: 'tax_provision_posted', found, reason: found === null ? 'x' : null, entryIds: [], reversalDate: null, detail: found === null ? {} : found ? { draftIds: ['prov_t'], postedIds: ['prov_1'] } : DRAFT },
          }),
          item('tax_provision_plausible', { evidenceKind: 'validation', validation: 'tax_provision_plausible', severity: 'warn', status: check }),
        ]),
      });
      const { user } = show({ closing_get: ok(view) }, { path: `${YEAR}&step=tax`, can: (c) => manage || c !== CAP.manageChecklists });
      const line = await waitFor(() => {
        const el = document.querySelector<HTMLElement>('[data-item="tax_provision_posted"]');
        if (el === null) throw new Error('no line');
        return el;
      });
      for (const head of document.querySelectorAll<HTMLElement>('.chk-line__head[aria-expanded="false"]')) await user.click(head);
      const toDraft = within(line).queryAllByRole('link', { name: 'Go to the draft' }).length;
      const month = screen.queryAllByRole('link', { name: 'December 2025 1' });
      expect(toDraft + month.length).toBe(1);
      expect(toDraft).toBe(manage && (posting === 'open' || posting === 'waits') ? 1 : 0);
      if (month.length > 0) expect(month[0]).toHaveAttribute('href', '/abschluss?period=2025-12&step=accruals');
    });
  });

  it.each(['accruals', 'provisions'] as const)('%s: a draft of the last day its hidden list does not show has the button of its month', async (stepId) => {
    // «No», and the probe names no draft: the list stays away, so the step itself must lead there.
    const view = year('2025', {
      steps: [step(stepId, 'open', 'drafts', { count: 1, itemIds: [`${stepId}_needed`, `${stepId}_posted`], detail: { drafts: 1, waiting: [{ dated: '2025-12-31', count: 1 }] } })],
      checklist: checklist('2025', [
        item(`${stepId}_needed`, { evidenceKind: 'choice', options: [{ id: 'yes', labelKey: 'checklists.choice.yes' }, { id: 'no', labelKey: 'checklists.choice.no' }], choice: { optionId: 'no', source: 'human' }, status: 'done' }),
        item(`${stepId}_posted`, { evidenceKind: 'posting', verb: stepId === 'accruals' ? 'accrual_post' : 'provision_post', status: 'excluded', probeResult: { key: `${stepId}_posted`, found: null, reason: 'x', entryIds: [], reversalDate: null, detail: {} } }),
      ]),
    });
    show({ closing_get: ok(view) }, { path: `${YEAR}&step=${stepId}` });
    expect(await screen.findByRole('link', { name: 'December 2025 1' })).toHaveAttribute('href', '/abschluss?period=2025-12&step=accruals');
    expect(screen.queryByRole('button', { name: /^New / })).toBeNull();
  });

  it('an earlier step that blocks the seal keeps the act off and is named', async () => {
    const blocked = year('2025', { checklist: checklist('2025', [item('year_sealed', { verb: 'close_year', evidenceKind: 'verb_result', blockedBy: 'statements_signed' })]) });
    const { user, writes } = show({ closing_get: ok(blocked) }, { path: YEAR });
    await card('2025');
    const close = screen.getByRole('button', { name: 'Close the year' });
    expect(close).toHaveAccessibleDescription(/^Waiting for: /);
    await user.click(close);
    expect(writes()).toEqual([]);
  });

  it('directly: re-reads the open year-ends, then sends exactly workspace, year and key', async () => {
    const { user, writes, sent } = show({ closing_get: ok(NO_RUN), close_year: ok({}) }, { path: YEAR });
    await card('2025');
    await user.click(await openMore(user, 'Close directly …'));
    expect(writes()).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(writes()).toEqual([{ action: 'close_year', input: { workspaceId: 'ws_a', year: '2025', idempotencyKey: expect.any(String) } }]));
    const order = sent.map((s) => s.action);
    expect(order.lastIndexOf('checklist_list')).toBeLessThan(order.indexOf('close_year'));
  });

  it('directly is not offered while the guided year-end is open, nor for a running or a sealed year', async () => {
    for (const view of [year('2025'), { ...NO_RUN, phase: 'running' }, { ...NO_RUN, phase: 'hard', lock: lock({ kind: 'hard', scope: 'year', reason: 'year_close' }) }]) {
      const { user, unmount } = show({ closing_get: ok(view) }, { path: YEAR });
      await card('2025');
      await openMore(user, 'Audit log');
      expect(screen.queryByRole('menuitem', { name: 'Close directly …' })).toBeNull();
      unmount();
    }
  });

  it.each([
    ['cannot be read', refuse('unexpected_error'), 'Open guided year closes could not be read, so no direct close is offered here.'],
    ['are denied', refuse('permission_denied'), 'Open guided year closes could not be read, so no direct close is offered here.'],
    ['now hold this year', ok({ runs: [{ runId: 'r9', templateId: 'year_close', templateLabel: 'x', kind: 'year_close', periodLabel: '2025', periodStart: '2025-01-01', periodEnd: '2025-12-31', status: 'open', nextItemId: null, openCount: 1, doneCount: 0, skippedCount: 0, itemCount: 1, createdAt: '2026-01-02T00:00:00.000Z', abandonedAt: null }] }), 'A guided year close is running for 2025; the seal is its last step.'],
  ])('FAIL CLOSED: open year-ends that %s at the click send nothing', async (_n, runs, words) => {
    const { user, writes } = show({ closing_get: ok(NO_RUN), checklist_list: runs, close_year: ok({}) }, { path: YEAR });
    await card('2025');
    await user.click(await openMore(user, 'Close directly …'));
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(words);
    expect(writes()).toEqual([]);
  });

  it.each([
    ['year_already_closed', 'That year has already been closed.'],
    ['year_close_unverified', 'nothing was posted and the year was not sealed'],
    ['year_close_in_progress', 'A guided year close is running for 2025'],
    ['prerequisite_open', 'an earlier step is still open'],
    ['period_not_ended', 'This fiscal year is still running.'],
    ['earlier_year_open', 'Fiscal year 2024 is still open and has income or expense.', { year: '2025', period: '2025', openYear: '2024' }],
    ['own_steps_open', 'Do this first: Lagerliste ablegen, Kasse zählen. Your company set it', { period: '2025', runId: null, steps: [{ itemId: 'chkown_1', title: 'Lagerliste ablegen' }, { itemId: 'chkown_2', title: 'Kasse zählen' }] }],
    ['year_has_drafts', 'Not everything in fiscal year 2025 is booked yet. Book or drop it first', { year: '2025', period: '2025', count: 2, kinds: [{ kind: 'journal_entry', count: 2, oldest: '2025-01-01', dated: '2025-01-01' }] }],
  ])('the refusal %s is a sentence', async (code, words, more?: Record<string, unknown>) => {
    const { user } = show({ closing_get: ok(NO_RUN), close_year: refuse(code, more) }, { path: YEAR });
    await card('2025');
    await user.click(await openMore(user, 'Close directly …'));
    await user.click(screen.getByRole('button', { name: 'Close' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(words);
    expect(alert).not.toHaveTextContent(code);
  });

  it('what still waits in the year stands under the refusal, each kind leading to its list (D334)', async () => {
    const kinds = [{ kind: 'expense_claim', count: 1, oldest: '2025-12-20', dated: '2025-12-20' }, { kind: 'stocktake_session', count: 2, oldest: '2025-12-31', dated: '2025-12-31' }];
    const { user } = show({ closing_get: ok(NO_RUN), close_year: refuse('year_has_drafts', { year: '2025', period: '2025', count: 3, kinds }) }, { path: YEAR });
    await card('2025');
    await user.click(await openMore(user, 'Close directly …'));
    await user.click(screen.getByRole('button', { name: 'Close' }));
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByRole('link', { name: 'Expense claims 1' })).toHaveAttribute('href', '/personal?tab=claims');
    expect(within(alert).getByRole('link', { name: 'Stock counts 2' })).toHaveAttribute('href', '/cycle-counts');
  });
});

describe('Abschluss, answering a step', () => {
  const OPEN = month('2026-11', { run: null, openSteps: 1, steps: [step('fx', 'open', 'to_book', { itemIds: ['has_fc_positions'] })], checklist: checklist('2026-11', [item('has_fc_positions', { evidenceKind: 'choice' })]) });
  const reval = ok({ periodEnd: '2026-11-30', baseCurrency: 'CHF', positions: [], byCurrency: [], totalUnrealisedMinor: 0, needsRate: [], unvaluedPositions: [] });

  it('«Not needed» in a month nobody started starts its run and writes the answer on it', async () => {
    const { user, writes } = show({ closing_get: ok(OPEN), fx_revaluation: reval, list_exchange_rates: ok({ rates: [] }), checklist_start: ok(checklist('2026-11')), checklist_item_complete: ok({}) }, { path: '/abschluss?period=2026-11&step=fx' });
    await user.click(await screen.findByRole('button', { name: 'Not needed' }));
    await waitFor(() => expect(writes().map((w) => w.action)).toEqual(['checklist_start', 'checklist_item_complete']));
    expect(writes()[0]?.input).toMatchObject({ templateId: 'month_close', period: '2026-11', restart: true });
    expect(writes()[1]?.input).toMatchObject({ runId: 'run_2026-11', itemId: 'has_fc_positions', evidence: { kind: 'choice', ref: 'no' } });
  });

  it('a run somebody abandoned before the answer landed is not handed back for ever, the next try starts a fresh one', async () => {
    let answers = 0;
    const { user, writes } = show({ closing_get: ok(OPEN), fx_revaluation: reval, list_exchange_rates: ok({ rates: [] }), checklist_start: ok(checklist('2026-11')), checklist_item_complete: () => ((answers += 1) === 1 ? { status: 0, body: { ok: false, error: 'transport_error' } } : refuse('run_abandoned')) }, { path: '/abschluss?period=2026-11&step=fx' });
    for (let n = 1; n <= 3; n += 1) {
      await user.click(await screen.findByRole('button', { name: 'Not needed' }));
      await waitFor(() => expect(answers).toBe(n));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Not needed' })).not.toHaveAttribute('aria-disabled'));
    }
    const keys = writes().filter((w) => w.action === 'checklist_start').map((w) => w.input.idempotencyKey);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[1]);
  });

  it("a person's answer is taken back with «Reopen»; what the books say has no such act", async () => {
    const { user, writes } = show({ checklist_item_reopen: ok({}), accrual_list: ok({ accruals: [] }), provision_list: ok({ provisions: [] }), list_accounts: ACCOUNTS }, { path: '/abschluss?period=2026-11&step=accruals' });
    await user.click(await screen.findByRole('button', { name: 'Reopen' }));
    await waitFor(() => expect(writes()).toEqual([{ action: 'checklist_item_reopen', input: { workspaceId: 'ws_a', runId: 'run_2026-11', itemId: 'accruals_needed', idempotencyKey: expect.any(String) } }]));
    await user.click(screen.getByText('Customer invoices'));
    await screen.findByRole('link', { name: 'Open the open items' });
    expect(screen.queryByRole('button', { name: 'Reopen' })).toBeNull();
  });

  it('starting the steps over abandons the run behind a confirm, and only with the right', async () => {
    const { user, writes, unmount } = show({ checklist_abandon: ok({}) });
    await card('2026-11');
    await user.click(await openMore(user, 'Start the steps over'));
    const dialog = await screen.findByRole('alertdialog').catch(() => screen.findByRole('dialog'));
    expect(writes()).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Confirm abandon' }));
    await waitFor(() => expect(writes()[0]).toMatchObject({ action: 'checklist_abandon', input: { runId: 'run_2026-11' } }));
    unmount();
    const denied = show({}, { can: (c) => c !== 'manage_checklists' });
    await card('2026-11');
    expect(await openMore(denied.user, 'Start the steps over')).toHaveAttribute('aria-disabled', 'true');
  });
});

describe('Abschluss, an answer that comes late or never', () => {
  const lost: RestResponse = { status: 0, body: { ok: false, error: 'transport_error' } };

  it('closing again after a lost answer carries the same key', async () => {
    const { user, writes } = show({ close_month: lost });
    for (let n = 1; n <= 2; n += 1) {
      await user.click(within(await card('2026-11')).queryByRole('button', { name: 'Close anyway' }) ?? (await screen.findByRole('button', { name: 'Close November' })));
      await user.click(await screen.findByRole('button', { name: 'Close anyway' }));
      await waitFor(() => expect(writes()).toHaveLength(n));
      await screen.findByRole('alert');
    }
    expect(writes()[1]?.input).toEqual(writes()[0]?.input);
  });

  it('answering a step again after a lost answer carries the same key', async () => {
    const { user, writes } = show({ checklist_item_reopen: lost, accrual_list: ok({ accruals: [] }), provision_list: ok({ provisions: [] }), list_accounts: ACCOUNTS }, { path: '/abschluss?period=2026-11&step=accruals' });
    for (let n = 1; n <= 2; n += 1) {
      await user.click(await screen.findByRole('button', { name: 'Reopen' }));
      await waitFor(() => expect(writes()).toHaveLength(n));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Reopen' })).not.toHaveAttribute('aria-disabled'));
    }
    expect(writes()[1]?.input).toEqual(writes()[0]?.input);
  });

  it('a locked month still says how many of its steps are open', async () => {
    show(at('2026-10', month('2026-10', { phase: 'soft', lock: lock(), openSteps: null })), { path: '/abschluss?period=2026-10' });
    expect(within(await card('2026-10')).getByText('1 step left open')).toBeInTheDocument();
  });

  it('the person moved to another month: the closing one never comes back under the new address', async () => {
    let answer: (r: RestResponse) => void = () => undefined;
    const { user, sent, transport } = show({ close_month: () => new Promise<RestResponse>((resolve) => (answer = resolve)) });
    await card('2026-11');
    await user.click(screen.getByRole('button', { name: 'Close November' }));
    await user.click(await screen.findByRole('button', { name: 'Close anyway' }));
    await transport.started('close_month');
    await user.click(screen.getByText('October'));
    await card('2026-10');
    const before = sent.filter((x) => x.action === 'closing_get').length;
    await act(async () => answer(ok({ period: '2026-11' })));
    await waitFor(() => expect(sent.filter((x) => x.action === 'closing_overview').length).toBeGreaterThan(1));
    expect(sent.filter((x) => x.action === 'closing_get')).toHaveLength(before);
    expect(document.querySelector('.clo-card')).toHaveAttribute('data-period', '2026-10');
  });
});

describe('Abschluss, a workspace switch', () => {
  it('a close in flight for A paints neither its words nor its months on B', async () => {
    let land: (r: RestResponse) => void = () => undefined;
    const { user, transport } = show({
      closing_get: (i) => ok(i.workspaceId === 'ws_a' ? NOVEMBER : month('2026-08')),
      closing_overview: (i) => ok(overview('2026', [i.workspaceId === 'ws_a' ? NOVEMBER : month('2026-08')])),
      close_month: () => new Promise<RestResponse>((r) => (land = r)),
    });
    await card('2026-11');
    await user.click(screen.getByRole('button', { name: 'Close November' }));
    await user.click(screen.getByRole('button', { name: 'Close anyway' }));
    await transport.started('close_month');
    act(() => switchTo('ws_b'));
    await card('2026-08');
    await act(async () => land(ok({ lockId: 'x' })));
    expect(document.querySelector('.clo-card')).toHaveAttribute('data-period', '2026-08');
    expect(screen.queryByText(/closed\.$/)).toBeNull();
    expect(document.querySelector('[data-period="2026-11"]')).toBeNull();
  });
});

describe('Abschluss, the gear', () => {
  it('holds what the list shows, where the bank balances open and the two choices of the company', async () => {
    const { user, writes } = show({ settings_set: ok({}) });
    await card('2026-11');
    await user.click(document.querySelector('.page-view__trigger') as HTMLElement);
    const panel = screen.getByRole('radiogroup', { name: 'Who' }).closest('[role="group"]') as HTMLElement;
    expect(panel.querySelector('[data-pref="closing.bank_check_layout"]') ?? within(panel).getByRole('radiogroup', { name: /Bank statement/ })).not.toBeNull();
    await user.click(await within(panel).findByRole('radio', { name: '15' }));
    const empty = within(panel).getByRole('radiogroup', { name: 'Empty accounts without movement' });
    expect(within(empty).getByRole('radio', { name: 'Off' })).toBeChecked();
    await user.click(within(empty).getByRole('radio', { name: 'On' }));
    const set = (key: string, value: unknown) => ({ action: 'settings_set', input: { workspaceId: 'ws_a', key, value, idempotencyKey: expect.any(String) } });
    await waitFor(() => expect(writes()).toEqual([set('closing.due_days', 15), set('closing.empty_bank_accounts', 'show')]));
  });
});

describe('Abschluss, de-CH', () => {
  it('speaks Swiss German with real umlauts and «du»', async () => {
    const { user } = show({}, { locale: 'de-CH' });
    await card('2026-11');
    expect(screen.getByRole('heading', { name: 'Abschluss' })).toBeInTheDocument();
    expect(screen.getByText('Unfertige Buchungen')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'November abschliessen' }));
    expect(screen.getByRole('group', { name: 'November 2026 abschliessen?' })).toHaveTextContent(/Du /);
    expect(document.body.textContent).not.toMatch(/ß|closing\.|period\./);
  });
});
