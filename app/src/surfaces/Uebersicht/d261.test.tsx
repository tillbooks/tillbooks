/**
 * D261 (owner, 04.12.2026, UI pass 03.12 pick A "Gruppiert"): the Übersicht's Vorschläge card as one list divided by
 * kind. Pinned here: the groups (order, words, counts, sums per currency, empty ones left out), the rows per group
 * (`overview.suggestion_rows`) with "Weitere n", folding, the flat list kept under `overview.suggestions_layout = flat`,
 * and the MONEY PATH of the head's selection (D59, for the non-author critic):
 *
 *  - Freigeben (n) sends ONE `approve_drafted_actions` whose ids are exactly the ticked approvable ids, each once, in
 *    the list's order; a ticked Mahnung, Beleg or MWST row is never sent to approve.
 *  - A second press while the first call is out sends nothing.
 *  - The selection clears only on success; a refused call leaves every row and every tick; a refused id stays ticked.
 *  - `attention.approval_batch_mode`: `single` draws no Freigeben (Ablehnen stays); `all_with_confirm` asks first.
 *
 * SYNTHETIC BY CONSTRUCTION: Atelier Feldmann GmbH, an invented book; every name, account and amount is made up.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider } from '../../lib/prefs';
import { prefsStore } from '../Bank/test-prefs';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';
import { parseVorschlaege } from '../Agent/vorschlagView';
import { parseItem, type Item as AttentionItem } from '../Attention/model';
import { SuggestionsCard } from './SuggestionsCard';
import { UebersichtGear } from './UebersichtGear';
import { groupSums, groupSuggestions, idsToSend, isVatAccountNumber, kindOf, kindOfPendenz, newestFirst, rowsPerGroup, selectable, batchApprovable } from './suggestionGroups';

beforeEach(() => {
  document.documentElement.setAttribute('data-motion', 'off');
});

type Handler = (input: Record<string, unknown>) => RestResponse | Promise<RestResponse>;
type Canned = Record<string, RestResponse | Handler>;
type Call = { action: string; input: Record<string, unknown> };
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

/** A bank-line Vorschlag (money out when `minor` is negative). */
function bank(id: string, party: string, minor: number, extra: Record<string, unknown> = {}, currency = 'CHF') {
  return {
    actionId: id,
    actor: 'agent',
    dialCapability: 'post',
    actionTool: 'book_bank_line',
    payload: { bankTxnId: `btx_${id}`, text: party, target: { kind: 'accounts', legs: [{ accountId: 'acc_57', amountMinor: Math.abs(minor) }], ...extra }, idempotencyKey: `k_${id}` },
    status: 'pending',
    createdAt: '2026-11-20T07:00:00.000Z',
    lineFacts: { date: '2026-11-20', counterparty: party, text: `Zahlung ${party}`, amountMinor: minor, currency },
    batchable: true,
    // D261 re-critic: the engine's answer whether approving it books (`list_drafted_actions`).
    posts: true,
  };
}

/** A Vorschlag that is no bank line (never batchable). */
function other(id: string, tool: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { actionId: id, actor: 'agent', dialCapability: 'post', actionTool: tool, payload, status: 'pending', createdAt: '2026-12-01T07:00:00.000Z', batchable: false, ...extra };
}

const OUT = Array.from({ length: 12 }, (_, i) => bank(`o${i + 1}`, `Lieferant Holz ${i + 1}`, -(10_000 + i * 100)));
const IN = [bank('i1', 'Schreinerei Huber GmbH', 120_000), bank('i2', 'Holzbau Schwarzwald GmbH', 185_000, {}, 'EUR')];
const PO = [bank('p1', 'Zahlfix', 218_435, { settlement: { system: 'zahlfix', processor: 'Zahlfix' } })];
const DUN = [other('d1', 'issue_dunning_run', { runId: 'run_1', text: 'Café Rosengarten' })];
const DOC = [other('b1', 'attach_receipt', { text: 'Quittung Moosmatt', fileId: 'f_1' })];
const VAT = [other('v1', 'vat_mark_filed', { period: '2026-Q3', text: 'MWST-Abrechnung' })];
const SETTING = [
  other('s1', 'settings_set', { key: 'bank.booking_text', value: 'agent' }, { setting: { key: 'bank.booking_text', label: { en: 'Booking text', 'de-CH': 'Buchungstext' }, value: 'agent' } }),
];
const ALL = [...OUT, ...IN, ...PO, ...DUN, ...DOC, ...VAT, ...SETTING];

function world(over: Canned = {}): Canned {
  return {
    list_accounts: ok({ accounts: listAccountsFixture.accounts }),
    list_bank_inbox: ok({ lines: [] }),
    list_bank_standards: ok({ standards: [] }),
    vat_codes: ok({ taxCodes: [] }),
    approve_drafted_actions: (input) => ok({ items: (input.ids as string[]).map((id, index) => ({ index, actionId: id, ok: true, result: { ok: true } })) }),
    reject_drafted_actions: (input) => ok({ items: (input.ids as string[]).map((id, index) => ({ index, actionId: id, outcome: 'rejected', ok: true, result: { ok: true } })) }),
    ...over,
  };
}

function renderCard(canned: Canned, opts: { rows?: unknown[]; mode?: string; seed?: Record<string, string>; pendenzen?: unknown[] } = {}) {
  const calls: Call[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: (input ?? {}) as Record<string, unknown> });
    const entry = canned[action];
    if (entry === undefined) return { status: 200, body: { ok: true } };
    return typeof entry === 'function' ? await entry((input ?? {}) as Record<string, unknown>) : entry;
  };
  const answer = parseVorschlaege({ actions: opts.rows ?? ALL, ...(opts.mode !== undefined ? { approvalBatchMode: opts.mode } : {}) });
  const pendenzen = (opts.pendenzen ?? []).map(parseItem).filter((p): p is AttentionItem => p !== null);
  const client = new TillClient(transport);
  const tree = (workspaceId: string) => (
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={prefsStore(opts.seed ?? {})}>
            <MemoryRouter initialEntries={['/overview']}>
              <SuggestionsCard load={{ state: 'ready', items: answer.items, batchMode: answer.batchMode, pendenzen }} reload={() => {}} workspaceId={workspaceId} />
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
  const view = render(tree('ws_test'));
  return { calls, batch: (verb: string) => calls.filter((c) => c.action === verb), openCompany: (workspaceId: string) => act(() => view.rerender(tree(workspaceId))) };
}

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
const group = (kind: string) => document.querySelector(`[data-group="${kind}"]`) as HTMLElement;
const groupKinds = () => [...document.querySelectorAll('[data-group]')].map((el) => el.getAttribute('data-group'));
const rowsOf = (kind: string) => group(kind).querySelectorAll('li');
const tickGroup = (kind: string) => fireEvent.click(document.querySelector(`[data-batch-group="${kind}"]`) as HTMLInputElement);
const tickRow = (name: string) => fireEvent.click(screen.getByRole('checkbox', { name: `${name} auswählen` }));
const line = () => document.querySelector('.uebersicht-sugg .action-feedback') as HTMLElement;
const approveButton = () => document.querySelector('[data-batch-approve]') as HTMLButtonElement | null;

describe('D261 the grouping model', () => {
  it('puts every Vorschlag in exactly one group, the bank lines by sign, a payout as Auszahlung', () => {
    const items = parseVorschlaege({ actions: ALL }).items;
    const kinds = items.map((i) => kindOf(i, (i.lineFacts?.amountMinor ?? 0) > 0 ? 'in' : (i.lineFacts?.amountMinor ?? 0) < 0 ? 'out' : null));
    expect(kinds.filter((k) => k === 'out')).toHaveLength(12);
    expect(kinds.filter((k) => k === 'in')).toHaveLength(2);
    expect(kinds.filter((k) => k === 'po')).toHaveLength(1);
    expect(new Set(kinds)).toEqual(new Set(['out', 'in', 'po', 'dun', 'doc', 'vat', 'other']));
    const groups = groupSuggestions(items, (i) => kinds[items.indexOf(i)] ?? 'other');
    expect(groups.map((g) => g.kind)).toEqual(['out', 'in', 'po', 'doc', 'dun', 'vat', 'other']);
    expect(groups.reduce((n, g) => n + g.items.length, 0)).toBe(items.length);
  });

  it('sums per currency, sorted by code, leaving rows without an amount out', () => {
    expect(groupSums([{ amountMinor: 100, currency: 'EUR' }, { amountMinor: -50, currency: 'CHF' }, { amountMinor: null, currency: 'CHF' }, { amountMinor: 20, currency: 'CHF' }])).toEqual([
      { currency: 'CHF', minor: -30 },
      { currency: 'EUR', minor: 100 },
    ]);
  });

  it('rows per group: auto 8 (10 on the 1920 screen), 5, 10; a phone at most 5', () => {
    expect(rowsPerGroup('fill', false)).toBe(8);
    expect(rowsPerGroup('fill', true)).toBe(10);
    expect(rowsPerGroup('5', true)).toBe(5);
    expect(rowsPerGroup('10', false)).toBe(10);
    expect(rowsPerGroup('10', false, true)).toBe(5);
  });

  it('sends each ticked id once, in the list order, only those that pass, never one that left', () => {
    const items = [{ actionId: 'a' }, { actionId: 'b' }, { actionId: 'c' }];
    expect(idsToSend(items, new Set(['c', 'a', 'zz']), () => true)).toEqual(['a', 'c']);
    expect(idsToSend([...items, { actionId: 'a' }], new Set(['a']), () => true)).toEqual(['a']);
    expect(idsToSend(items, new Set(['a', 'b']), (i) => i.actionId !== 'b')).toEqual(['a']);
  });

  it('approves in a batch only the engine batchable, unchanged, not own, not under single; a setting has no tick', () => {
    const [line] = parseVorschlaege({ actions: [bank('x', 'Test', -100)] }).items;
    const ctx = { batchMode: 'tick' as const, canDecide: true, actor: 'studio' };
    expect(batchApprovable(line!, ctx)).toBe(true);
    expect(batchApprovable(line!, { ...ctx, batchMode: 'single' })).toBe(false);
    expect(batchApprovable(line!, { ...ctx, canDecide: false })).toBe(false);
    expect(batchApprovable(line!, { ...ctx, actor: 'agent' })).toBe(false);
    expect(batchApprovable({ ...line!, changedSinceProposal: true }, ctx)).toBe(false);
    const [setting] = parseVorschlaege({ actions: SETTING }).items;
    expect(selectable(setting!, ctx)).toBe(false);
  });
});

describe('D261 the grouped card (overview.suggestions_layout = grouped, the default)', () => {
  it('draws the groups in the mockup order with their words, counts and sums; empty groups are left out', async () => {
    renderCard(world(), { rows: [...OUT.slice(0, 2), ...IN, ...DUN] });
    await settle();
    expect(groupKinds()).toEqual(['out', 'in', 'dun']);
    const head = within(group('in').querySelector('.uebersicht-sugg__ghead') as HTMLElement);
    expect(head.getByRole('button', { name: /Einnahmen/ })).toHaveAttribute('aria-expanded', 'true');
    expect(head.getByLabelText('2 Vorschläge')).toHaveTextContent('2');
    // Mixed currencies: one sum per currency.
    const sum = group('in').querySelector('[data-group-sum="in"]') as HTMLElement;
    expect(sum.textContent).toContain('CHF');
    expect(sum.textContent).toContain('EUR');
    expect(within(group('out')).getByRole('button', { name: /Ausgaben/ })).toBeInTheDocument();
    expect(within(group('dun')).getByRole('button', { name: /Mahnungen/ })).toBeInTheDocument();
  });

  it('shows 8 rows a group by default with "Weitere n", which shows the rest', async () => {
    renderCard(world());
    await settle();
    expect(rowsOf('out')).toHaveLength(8);
    fireEvent.click(within(group('out')).getByRole('button', { name: 'Weitere 4' }));
    expect(rowsOf('out')).toHaveLength(12);
    expect(within(group('out')).queryByRole('button', { name: /Weitere/ })).toBeNull();
  });

  it('overview.suggestion_rows = 5 shows 5 a group; "Alle n ansehen" in the head', async () => {
    renderCard(world(), { seed: { 'overview.suggestion_rows': '5' } });
    await settle();
    expect(rowsOf('out')).toHaveLength(5);
    expect(within(group('out')).getByRole('button', { name: 'Weitere 7' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: `Alle ${ALL.length} ansehen` })).toHaveAttribute('href', '/attention');
  });

  it('a group folds and unfolds', async () => {
    renderCard(world());
    await settle();
    const fold = within(group('out')).getByRole('button', { name: /Ausgaben/ });
    fireEvent.click(fold);
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    expect(rowsOf('out')).toHaveLength(0);
    fireEvent.click(fold);
    expect(rowsOf('out')).toHaveLength(8);
  });

  it('a setting Vorschlag has no tick (D202); every other row has one', async () => {
    renderCard(world());
    await settle();
    expect(group('other').querySelector('[data-batch-row]')).toBeNull();
    expect(group('dun').querySelector('[data-batch-row]')).not.toBeNull();
  });
});

describe('D261 the head as the selection (money path)', () => {
  it('ticks turn the head into the selection; Freigeben counts only bank lines, its words name what stays', async () => {
    renderCard(world());
    await settle();
    tickGroup('out');
    tickRow('Café Rosengarten');
    const head = screen.getByRole('region', { name: 'Vorschläge gemeinsam freigeben' });
    expect(head).toHaveTextContent('13 ausgewählt');
    expect(within(head).getByRole('button', { name: 'Freigeben (12)' })).toBeInTheDocument();
    expect(within(head).getByRole('button', { name: 'Ablehnen (13)' })).toBeInTheDocument();
    const described = document.getElementById(approveButton()?.getAttribute('aria-describedby') ?? '');
    expect(described?.textContent).toContain('Ohne 1 Mahnung: die sendest du einzeln');
    // The title's head is gone while selecting.
    expect(screen.queryByRole('link', { name: /ansehen/ })).toBeNull();
  });

  it('the money in the head is only what Freigeben books: no ignored line, no Mahnung (critic D261 #5)', async () => {
    const ignored = { ...bank('x1', 'Kartenrückzahlung Moosmatt', -50_000), actionTool: 'ignore_bank_line', payload: { bankTxnId: 'btx_x1', target: { kind: 'ignore' }, idempotencyKey: 'k_x1' }, posts: false };
    // A row booked to a payment run already paid: the engine says it books nothing (re-critic #1), whatever its target.
    const paidRun = { ...bank('x2', 'Zahllauf November', -30_000, {}), payload: { bankTxnId: 'btx_x2', target: { kind: 'payment_batch', batchId: 'pb_paid' }, idempotencyKey: 'k_x2' }, posts: false };
    renderCard(world(), { rows: [OUT[0], OUT[1], ignored, paidRun, ...DUN] });
    await settle();
    tickRow('Lieferant Holz 1');
    tickRow('Lieferant Holz 2');
    tickRow('Kartenrückzahlung Moosmatt');
    tickRow('Zahllauf November');
    tickRow('Café Rosengarten');
    const head = screen.getByRole('region', { name: 'Vorschläge gemeinsam freigeben' });
    // 100.00 + 101.00 booked; the 500.00 ignored line goes along to Freigeben but books nothing.
    expect(head.textContent).toMatch(/201\.00/);
    expect(head.textContent).not.toMatch(/701\.00/);
  });

  it('D261 fix 4: the actions column is the mockup\'s three icons; no star column (the star is an entry of Mehr)', async () => {
    renderCard(world());
    await settle();
    expect((document.querySelector('.uebersicht-sugg .bz-list') as HTMLElement).style.getPropertyValue('--bz-acts')).toBe('92px');
    expect(document.querySelector('.uebersicht-sugg .bz-grid')?.hasAttribute('data-bz-star')).toBe(false);
    expect(document.querySelector('.uebersicht-sugg .pl-star')).toBeNull();
  });

  it('Freigeben (n) sends exactly the ticked approvable ids, each once, never the Mahnung; success clears the selection', async () => {
    const { batch, calls } = renderCard(world());
    await settle();
    tickRow('Lieferant Holz 2');
    tickGroup('out'); // overlaps the row above: still one id each
    tickRow('Café Rosengarten');
    tickRow('Quittung Moosmatt');
    fireEvent.click(approveButton() as HTMLButtonElement);
    await settle();
    expect(batch('approve_drafted_actions')).toHaveLength(1);
    expect(batch('approve_drafted_actions')[0]?.input.ids).toEqual(OUT.map((r) => r.actionId));
    expect(calls.some((c) => c.action === 'approve_drafted_action')).toBe(false);
    // Pick u4: the line names what was approved, its sum, and what stayed ticked but could not go along.
    expect(line()).toHaveTextContent('12 freigegeben: Lieferant Holz 1, Lieferant Holz 10, Lieferant Holz 11 und 9 weitere');
    expect(line()).toHaveTextContent("1'266.00");
    expect(line()).toHaveTextContent('2 bleiben:');
    expect(line()).toHaveTextContent('Café Rosengarten');
    // The approved rows left; the Mahnung and the Beleg stay. A successful run's selection becomes its refused ids
    // (none here), so the head is the title again (Pendenzen's rule).
    expect(document.querySelector('[data-group="out"]')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Vorschläge gemeinsam freigeben' })).toBeNull();
    expect(group('dun')).not.toBeNull();
  });

  it('a second press while the call is out sends nothing', async () => {
    let release: (r: RestResponse) => void = () => {};
    const held = new Promise<RestResponse>((resolve) => {
      release = resolve;
    });
    const { batch } = renderCard(world({ approve_drafted_actions: () => held }));
    await settle();
    tickGroup('in');
    const button = approveButton() as HTMLButtonElement;
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(approveButton() as HTMLButtonElement);
    await settle();
    expect(batch('approve_drafted_actions')).toHaveLength(1);
    await act(async () => {
      release(ok({ items: [{ index: 0, actionId: 'i1', ok: true, result: { ok: true } }, { index: 1, actionId: 'i2', ok: true, result: { ok: true } }] }));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(batch('approve_drafted_actions')).toHaveLength(1);
    expect(document.querySelector('[data-group="in"]')).toBeNull();
  });

  it('a refused call leaves every row and every tick, and says so', async () => {
    const { batch } = renderCard(world({ approve_drafted_actions: { status: 200, body: { ok: false, error: 'permission_denied' } } }));
    await settle();
    tickGroup('in');
    fireEvent.click(approveButton() as HTMLButtonElement);
    await settle();
    expect(batch('approve_drafted_actions')).toHaveLength(1);
    expect(rowsOf('in')).toHaveLength(2);
    expect(screen.getByRole('region', { name: 'Vorschläge gemeinsam freigeben' })).toHaveTextContent('2 ausgewählt');
    expect(document.querySelector('.uebersicht-sugg .action-feedback--error')).not.toBeNull();
    // A second press is free again once the refused call is back (the lock is released).
    fireEvent.click(approveButton() as HTMLButtonElement);
    await settle();
    expect(batch('approve_drafted_actions')).toHaveLength(2);
  });

  it('a refused id stays, ticked, with its cause; the others leave', async () => {
    renderCard(
      world({
        approve_drafted_actions: () =>
          ok({ items: [{ index: 0, actionId: 'i1', ok: true, result: { ok: true } }, { index: 1, actionId: 'i2', ok: false, refusal: { ok: false, error: 'vorschlag_stale' } }] }),
      }),
    );
    await settle();
    tickGroup('in');
    fireEvent.click(approveButton() as HTMLButtonElement);
    await settle();
    expect(rowsOf('in')).toHaveLength(1);
    expect(screen.getByRole('checkbox', { name: 'Holzbau Schwarzwald GmbH auswählen' })).toBeChecked();
    expect(line()).toHaveTextContent('1 freigegeben: Schreinerei Huber GmbH');
    expect(line()).toHaveTextContent('1 nicht freigegeben: Holzbau Schwarzwald GmbH.');
  });

  /** Pick u4 (owner, 23.12.2026): «Rückgängig» on the confirming line. */
  it('Rückgängig takes back exactly the approvals of this run and says what waits again', async () => {
    const { batch } = renderCard(
      world({ undo_bookings: (input) => ok({ items: (input.actionIds as string[]).map((actionId, index) => ({ index, actionId, ok: true, result: { ok: true, refiledActionId: `${actionId}-new` } })) }) }),
    );
    await settle();
    tickGroup('in');
    fireEvent.click(approveButton() as HTMLButtonElement);
    await settle();
    fireEvent.click(within(line()).getByRole('button', { name: 'Rückgängig' }));
    await settle();
    expect(batch('undo_bookings').map((c) => c.input)).toEqual([{ workspaceId: 'ws_test', actionIds: ['i1', 'i2'] }]);
    expect(line()).toHaveTextContent('Zurückgenommen: 2 Vorschläge warten wieder.');
    expect(within(line()).queryByRole('button', { name: 'Rückgängig' })).toBeNull();
  });

  it('what could not be taken back is named with its cause and can be tried again; a refused call claims nothing', async () => {
    let first = true;
    const { batch } = renderCard(
      world({
        undo_bookings: () => {
          if (first) {
            first = false;
            return ok({ items: [{ index: 0, actionId: 'i1', ok: true, result: { ok: true, refiledActionId: null } }, { index: 1, actionId: 'i2', ok: false, refusal: { ok: false, error: 'period_locked' } }] });
          }
          return { status: 200, body: { ok: false, error: 'permission_denied' } };
        },
      }),
    );
    await settle();
    tickGroup('in');
    fireEvent.click(approveButton() as HTMLButtonElement);
    await settle();
    fireEvent.click(within(line()).getByRole('button', { name: 'Rückgängig' }));
    await settle();
    expect(line()).toHaveTextContent('Zurückgenommen: 1. Davon warten 0 wieder als Vorschlag.');
    expect(line()).toHaveTextContent('Holzbau Schwarzwald GmbH:');
    fireEvent.click(within(line()).getByRole('button', { name: 'Rückgängig' }));
    await settle();
    expect(batch('undo_bookings')[1]?.input.actionIds).toEqual(['i2']);
    expect(line().className).toContain('action-feedback--error');
  });

  it('the way back belongs to the line that names it: a later approval or another company never offers the group again', async () => {
    const { batch, openCompany } = renderCard(world({ approve_drafted_action: ok({ status: 'executed', result: { ok: true } }) }));
    await settle();
    tickGroup('in');
    fireEvent.click(approveButton() as HTMLButtonElement);
    await settle();
    expect(document.querySelector('[data-batch-undo]')).not.toBeNull();
    const approveFirst = () => fireEvent.click(within(rowsOf('out')[0] as HTMLElement).getAllByRole('button').find((b) => /^Freigeben/.test(b.getAttribute('aria-label') ?? '')) as HTMLElement);
    approveFirst();
    await settle();
    expect(within(line()).getAllByRole('button', { name: 'Rückgängig' })).toHaveLength(1);
    expect(document.querySelector('[data-batch-undo]')).toBeNull();
    tickGroup('out');
    fireEvent.click(approveButton() as HTMLButtonElement);
    await settle();
    expect(document.querySelector('[data-batch-undo]')).not.toBeNull();
    openCompany('ws_other');
    await settle();
    approveFirst();
    await settle();
    expect(document.querySelector('[data-batch-undo]')).toBeNull();
    expect(batch('undo_bookings')).toHaveLength(0);
  });

  it('attention.batch_undo off: the short line, no way back', async () => {
    renderCard(world({ settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'attention.batch_undo' ? 'off' : undefined } }) }));
    await settle();
    tickGroup('in');
    fireEvent.click(approveButton() as HTMLButtonElement);
    await settle();
    expect(screen.getByText('2 freigegeben.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull();
  });

  it('Ablehnen (n) sends every ticked row, the Mahnung too, in one reject_drafted_actions', async () => {
    const { batch } = renderCard(world());
    await settle();
    tickRow('Café Rosengarten');
    tickRow('Schreinerei Huber GmbH');
    fireEvent.click(screen.getByRole('button', { name: 'Ablehnen (2)' }));
    await settle();
    expect(batch('reject_drafted_actions')).toHaveLength(1);
    expect(batch('reject_drafted_actions')[0]?.input.ids).toEqual(['i1', 'd1']);
  });

  it('attention.approval_batch_mode = single: no Freigeben, Ablehnen stays', async () => {
    renderCard(world(), { mode: 'single' });
    await settle();
    tickGroup('in');
    expect(approveButton()).toBeNull();
    expect(screen.getByRole('button', { name: 'Ablehnen (2)' })).toBeInTheDocument();
  });

  it('attention.approval_batch_mode = all_with_confirm: Freigeben asks first, then sends once', async () => {
    const { batch } = renderCard(world(), { mode: 'all_with_confirm' });
    await settle();
    tickGroup('in');
    fireEvent.click(approveButton() as HTMLButtonElement);
    expect(batch('approve_drafted_actions')).toHaveLength(0);
    const confirm = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirm).getByRole('button', { name: '2 freigeben' }));
    await settle();
    expect(batch('approve_drafted_actions')).toHaveLength(1);
    expect(batch('approve_drafted_actions')[0]?.input.ids).toEqual(['i1', 'i2']);
  });
});

describe('D261 overview.suggestions_layout = flat keeps the one list', () => {
  it('no group heads, no ticks, five rows', async () => {
    renderCard(world(), { seed: { 'overview.suggestions_layout': 'flat' } });
    await settle();
    expect(document.querySelector('[data-group]')).toBeNull();
    expect(document.querySelector('[data-batch-row]')).toBeNull();
    expect(screen.getByRole('list', { name: 'Vorschläge' }).querySelectorAll('li')).toHaveLength(5);
  });
});

describe('D261 the page gear leads with "Vorschläge zeigen als"', () => {
  it('the first choice switches the card between Gruppiert and Eine Liste', async () => {
    const store = prefsStore({});
    render(
      <TillClientProvider client={new TillClient(async () => ({ status: 200, body: { ok: true } }))}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <PrefsProvider store={store}>
              <MemoryRouter>
                <UebersichtGear />
              </MemoryRouter>
            </PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    const first = (await screen.findAllByText('Vorschläge zeigen als'))[0]?.closest('[data-pref]') as HTMLElement;
    expect(first.getAttribute('data-pref')).toBe('overview.suggestions_layout');
    expect(document.querySelector('[data-pref]')).toBe(first);
    expect(store.value('overview.suggestions_layout')).toBe('grouped');
    fireEvent.click(within(first).getByText('Eine Liste'));
    await settle();
    expect(store.value('overview.suggestions_layout')).toBe('flat');
  });
});

describe('D261 stress shapes', () => {
  it('a three-digit count stays whole in the head, with "Weitere n" for the rest', async () => {
    const many = Array.from({ length: 120 }, (_, i) => bank(`m${i}`, `Kunde ${i}`, 1_000 + i));
    renderCard(world(), { rows: many });
    await settle();
    expect(within(group('in')).getByLabelText('120 Vorschläge')).toHaveTextContent('120');
    expect(within(group('in')).getByRole('button', { name: 'Weitere 112' })).toBeInTheDocument();
  });
});

/** A Pendenz as `attention_list` answers it (synthetic). */
const DUNNING_RUN = {
  queueId: 'dunning_run',
  entityKind: 'dunning_run',
  entityId: 'run_7',
  titleKey: 'attention.item.dunningRun.title',
  titleParams: {},
  subtitleKey: 'attention.item.dunningRun.subtitle',
  subtitleParams: { count: 3, date: '2026-12-03' },
  since: '2026-12-03',
  urgency: 'open',
  deepLink: { route: '/dunning', params: { runId: 'run_7' } },
  decisionOptions: [
    { id: 'issue', verb: 'issue_dunning_run', labelKey: 'attention.act.issueDunningRun', role: 'primary', input: { runId: 'run_7', idempotencyKey: 'k' }, humanConfirm: true, capability: 'dun' },
    { id: 'open', verb: null, labelKey: 'attention.act.openDunning', role: 'link', input: {}, deepLink: { route: '/dunning', params: { runId: 'run_7' } } },
  ],
  count: 1,
};
const checklistStep = (id: string, kind: string, title: string) => ({
  queueId: 'checklist_items_due',
  entityKind: 'checklist_run_item',
  entityId: id,
  titleKey: 'attention.item.checklistItem.title',
  titleParams: { period: '2026-Q4', title },
  subtitleParams: { template: kind === 'vat_period' ? 'MWST-Periode' : 'Monatsabschluss', checklistKind: kind },
  since: '2026-12-01T07:00:00.000Z',
  dueAt: '2026-12-04',
  urgency: 'overdue',
  deepLink: { route: '/abschluss', params: { run: `run_${id}` } },
  decisionOptions: [{ id: 'open', verb: null, labelKey: 'attention.act.openChecklist', role: 'link', input: {}, deepLink: { route: '/abschluss', params: { run: `run_${id}` } } }],
  count: 1,
});

describe('D261 fix 1: every group reaches the card', () => {
  it('a MWST account is 1170 to 1175 or 2200 to 2205; the Verrechnungssteuer (1176, 2206) is not', () => {
    for (const n of ['1170', '1171', '2200', '2201']) expect(isVatAccountNumber(n)).toBe(true);
    for (const n of ['1176', '2206', '1020', '6500', '', null]) expect(isVatAccountNumber(n)).toBe(false);
  });

  it('a bank line booked only to MWST accounts goes to MWST; a payout stays an Auszahlung', () => {
    expect(kindOf(bank('x', 'Zoll', -9_500), 'out', true)).toBe('vat');
    expect(kindOf(PO[0]!, 'in', true)).toBe('po');
    expect(kindOf(bank('y', 'Lieferant', -9_500), 'out', false)).toBe('out');
  });

  it('a proposed Mahnlauf goes to Mahnungen, a MWST-Periode step to MWST, any other checklist step stays on Pendenzen', () => {
    expect(kindOfPendenz(DUNNING_RUN)).toBe('dun');
    expect(kindOfPendenz(checklistStep('c1', 'vat_period', 'Abrechnung einreichen'))).toBe('vat');
    expect(kindOfPendenz(checklistStep('c2', 'month_close', 'Bank abstimmen'))).toBeNull();
    expect(kindOfPendenz({ queueId: 'bank_unmatched' })).toBeNull();
  });

  it('the Einfuhrsteuer on 1171 is drawn in the MWST group, not under Ausgaben', async () => {
    const zoll = bank('z1', 'Bundesamt für Zoll und Grenzsicherheit', -48_230);
    (zoll.payload.target as { legs: { accountId: string }[] }).legs[0]!.accountId = 'acc_7';
    renderCard(world(), { rows: [...OUT.slice(0, 2), zoll] });
    await settle();
    expect(groupKinds()).toEqual(['out', 'vat']);
    expect(within(group('vat')).getByText('Bundesamt für Zoll und Grenzsicherheit')).toBeTruthy();
  });

  it('the Mahnlauf and the MWST-Periode step are rows of their groups; a month-close step is not on the card', async () => {
    renderCard(world(), { rows: OUT.slice(0, 1), pendenzen: [DUNNING_RUN, checklistStep('c1', 'vat_period', 'Abrechnung einreichen')] });
    await settle();
    expect(groupKinds()).toEqual(['out', 'dun', 'vat']);
    expect(group('dun').querySelector('[data-pendenz="dunning_run"]')).not.toBeNull();
    expect(group('vat').querySelector('[data-pendenz="checklist_items_due"]')).not.toBeNull();
    // The Mahnlauf is issued from its row (after the confirm) and opens its place; a checklist step only opens.
    expect(within(group('dun')).getByRole('button', { name: 'Mahnlauf ausstellen' })).toBeTruthy();
    expect(within(group('vat')).queryByRole('button', { name: 'Mahnlauf ausstellen' })).toBeNull();
  });

  it('a Pendenz has no tick: the head selection stays the Vorschläge alone', async () => {
    renderCard(world(), { rows: OUT.slice(0, 1), pendenzen: [DUNNING_RUN] });
    await settle();
    expect(group('dun').querySelector('input[type="checkbox"]:not([data-batch-group])')).toBeNull();
  });
});

describe('D261 the pick\'s order: newest first in every group', () => {
  it('the newest date first, the same day by name, a row without a date last; stable', () => {
    const rows = [
      { d: '2026-12-01', n: 'Bauer' },
      { d: null, n: 'Ohne' },
      { d: '2026-12-04', n: 'Zahlfix' },
      { d: '2026-12-04', n: 'Aarewald' },
      { d: '2026-11-28', n: 'Älter' },
    ];
    expect(newestFirst(rows, (r) => r.d, (r) => r.n).map((r) => r.n)).toEqual(['Aarewald', 'Zahlfix', 'Bauer', 'Älter', 'Ohne']);
  });

  it('the card draws a group newest first whatever order the engine lists it in (oldest first)', async () => {
    const older = { ...bank('a1', 'Alt AG', -1_000), lineFacts: { date: '2026-12-01', counterparty: 'Alt AG', text: 'x', amountMinor: -1_000, currency: 'CHF' } };
    const newer = { ...bank('a2', 'Neu AG', -2_000), lineFacts: { date: '2026-12-04', counterparty: 'Neu AG', text: 'y', amountMinor: -2_000, currency: 'CHF' } };
    renderCard(world(), { rows: [older, newer] });
    await settle();
    const names = [...rowsOf('out')].map((li) => li.textContent ?? '');
    expect(names[0]).toContain('Neu AG');
    expect(names[1]).toContain('Alt AG');
  });
});
