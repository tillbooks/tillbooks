/**
 * G22 Checklisten, the Studio half (spec §6): the five states on the list and the detail, the journey
 * in order with the current position marked and done rows compact, the words per item kind, the
 * Start / Attest / Skip dialogs (a validation error keeps the typed value), the undeletable items
 * without a skip control, item 8 disabled with the padlock reason for an actor without `vat_file`,
 * and the JourneyStrip run prop ("exportiert am" from recorded evidence only, "bestätigt am" never a
 * done tick).
 */
import { describe, it, expect } from 'vitest';
import { act, render, screen, waitFor, fireEvent, within, cleanup } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import { WorkspaceProvider } from '../../app/workspace';
import { installMemoryStorage } from '../../lib/test-support';
import { Closing } from '../Closing/Closing';
import { Checklists } from './Checklists';
import { JourneyStrip, type JourneyRun } from '../VatReturn/JourneyStrip';
import de from './messages.de-CH.json';
import closingDe from '../Closing/messages.de-CH.json';
import vatDe from '../VatReturn/messages.de-CH.json';
import { consequenceSentence } from '../../lib/approval-tiers';
import i18nDe from '../../i18n/de-CH.json';

installMemoryStorage();

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const errRes = (error: string, extra: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: false, error, ...extra } });

type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;

function fakeTransport(canned: Canned, calls: Array<{ action: string; input: Record<string, unknown> }>): Transport {
  return async (action, input) => {
    calls.push({ action, input: (input ?? {}) as Record<string, unknown> });
    const hit = canned[action];
    if (hit === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof hit === 'function' ? hit((input ?? {}) as Record<string, unknown>) : hit;
  };
}

function caps(held: string[]): Capabilities {
  return { whoami: null, can: (c) => held.includes(c), refresh: () => undefined };
}

const ALL = ['read_books', 'manage_checklists', 'vat_file'];

function tree(canned: Canned, opts: { held?: string[]; path?: string; calls?: Array<{ action: string; input: Record<string, unknown> }> } = {}) {
  const calls = opts.calls ?? [];
  return (
    <MemoryRouter initialEntries={[opts.path ?? '/abschluss?view=checklists']}>
      <TillClientProvider client={new TillClient(fakeTransport(canned, calls))}>
        <I18nProvider>
          <CapabilitiesContext.Provider value={caps(opts.held ?? ALL)}>
            <WorkspaceProvider initialId="ws_1">
              <Checklists />
            </WorkspaceProvider>
          </CapabilitiesContext.Provider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>
  );
}

function TreeWith({ canned, extra }: { canned: Canned; extra: ReactNode }) {
  return (
    <MemoryRouter initialEntries={['/abschluss?run=r1']}>
      <TillClientProvider client={new TillClient(fakeTransport(canned, []))}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_1">
            <Checklists />
            {extra}
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>
  );
}

/**
 * A month's or a year's own run lives on the page «Abschluss»: the same canned `checklist_get` answer, wrapped as the
 * `closing_get` of its year with every item under one step, so these cases drive the real page and its real writes.
 */
function closingTree(canned: Canned, opts: { held?: string[]; path?: string; calls?: Array<{ action: string; input: Record<string, unknown> }>; seal?: Record<string, unknown> } = {}) {
  const { checklist_get: get, ...rest } = canned;
  const closingGet = (input: Record<string, unknown>): RestResponse => {
    const run = (typeof get === 'function' ? get(input) : get)?.body as Record<string, unknown>;
    const items = run.items as Array<Record<string, unknown>>;
    return ok({
      kind: 'year', period: run.periodLabel, periodStart: run.periodStart, periodEnd: run.periodEnd, fiscalYear: run.periodLabel, today: '2027-02-20', baseCurrency: 'CHF', phase: 'open', lock: null, openSteps: 1, dueAt: null, closedMonths: 12, monthCount: 12,
      run: { runId: run.runId, templateId: run.templateId, status: run.status },
      steps: [{ stepId: 'seal', state: 'open', code: 'items_open', count: 1, total: items.length, by: null, at: null, dueAt: null, itemIds: items.map((i) => i.itemId), detail: {} }],
      checklist: run,
      ...opts.seal,
    });
  };
  const calls = opts.calls ?? [];
  return (
    <MemoryRouter initialEntries={['/abschluss?period=2026&step=seal']}>
      <TillClientProvider client={new TillClient(fakeTransport({ ...rest, closing_get: closingGet, closing_overview: errRes('unexpected_error') }, calls))}>
        <I18nProvider>
          <CapabilitiesContext.Provider value={caps(opts.held ?? ALL)}>
            <WorkspaceProvider initialId="ws_1">
              <Closing />
            </WorkspaceProvider>
          </CapabilitiesContext.Provider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>
  );
}

/** Every row is one line; its head opens it. */
function openRow(row: HTMLElement): HTMLElement {
  const head = row.querySelector('.chk-line__head') as HTMLElement;
  if (head.getAttribute('aria-expanded') !== 'true') fireEvent.click(head);
  return row;
}
const said = (row: HTMLElement): string => row.querySelector('.chk-line__state')?.textContent ?? '';

function item(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    runItemId: `ri_${String(overrides.itemId)}`,
    title: String(overrides.itemId),
    ownerKind: 'human',
    evidenceKind: 'signoff',
    check: null,
    precondition: null,
    verb: null,
    deepLink: null,
    signoffKind: null,
    requiresEvidenceRef: false,
    prerequisiteItemIds: [],
    dueAt: '2026-08-29',
    undeletable: false,
    status: 'open',
    storedStatus: 'open',
    stale: false,
    blockedBy: null,
    checkResult: null,
    preconditionResult: null,
    completedBy: null,
    completedByKind: null,
    completedByName: null,
    completedAt: null,
    evidence: null,
    signoff: null,
    skipReason: null,
    skippedBy: null,
    skippedAt: null,
    ...overrides,
  };
}

/** A run mid-journey: 1 to 3 fulfilled, 4 done by the agent, 5 signed, 6 exported, 7 next (attest). */
const RUN = {
  runId: 'r1',
  templateId: 'vat_period',
  templateLabel: 'MWST-Periode',
  kind: 'vat_period',
  periodLabel: '2026-Q2',
  periodStart: '2026-04-01',
  periodEnd: '2026-06-30',
  status: 'open',
  abandonReason: null,
  nextItemId: 'eportal_filed',
  openCount: 3,
  doneCount: 6,
  skippedCount: 0,
  itemCount: 9,
  items: [
    item({ itemId: 'no_drafts', position: 1, ownerKind: 'system', evidenceKind: 'check', check: 'no_drafts', status: 'done', dueAt: '2026-07-30', checkResult: { key: 'no_drafts', passed: true, count: 0 }, deepLink: '/journal' }),
    item({ itemId: 'bank_reconciled', position: 2, ownerKind: 'system', evidenceKind: 'check', check: 'bank_reconciled', status: 'done', dueAt: '2026-07-30', checkResult: { key: 'bank_reconciled', passed: true, count: 0 } }),
    item({ itemId: 'tax_codes_complete', position: 3, ownerKind: 'system', evidenceKind: 'check', check: 'no_missing_tax_codes', status: 'done', dueAt: '2026-07-30', checkResult: { key: 'no_missing_tax_codes', passed: true, count: 0 } }),
    item({ itemId: 'vat_return_computed', position: 4, ownerKind: 'agent', evidenceKind: 'verb_result', verb: 'vat_return', status: 'done', storedStatus: 'done', dueAt: '2026-07-30', undeletable: true, completedBy: 'agent', completedByKind: 'agent', completedAt: '2026-07-10T10:00:00.000Z', evidence: { kind: 'verb_result', ref: 'vat_return:abc' } }),
    item({ itemId: 'abstimmung_reviewed', position: 5, evidenceKind: 'signoff', signoffKind: 'abstimmung_reviewed', precondition: 'abstimmung_resolved', status: 'done', storedStatus: 'done', dueAt: '2026-08-14', preconditionResult: { key: 'abstimmung_resolved', passed: true, count: 0 }, signoff: { signoffId: 's1', kind: 'abstimmung_reviewed', actor: 'studio', actorKind: 'studio', actorName: null, evidenceRef: 'vat_return:abc', hash: 'abc', createdAt: '2026-07-11T10:00:00.000Z', stale: false } }),
    item({ itemId: 'ech0217_exported', position: 6, ownerKind: 'agent', evidenceKind: 'verb_result', verb: 'vat_export_ech0217', status: 'done', storedStatus: 'done', dueAt: '2026-08-24', completedBy: 'agent', completedByKind: 'agent', completedAt: '2026-07-12T10:00:00.000Z', evidence: { kind: 'verb_result', ref: 'ech0217:file.xml:abc' } }),
    item({ itemId: 'eportal_filed', position: 7, evidenceKind: 'filed_attestation', signoffKind: 'filed_attestation', prerequisiteItemIds: ['ech0217_exported'], deepLink: '/mwst' }),
    item({ itemId: 'period_locked', position: 8, evidenceKind: 'check', check: 'period_locked_vat_filed', verb: 'vat_mark_filed', prerequisiteItemIds: ['eportal_filed'], blockedBy: 'eportal_filed', undeletable: true, checkResult: { key: 'period_locked_vat_filed', passed: false, count: null } }),
    item({ itemId: 'settlement_booked', position: 9, evidenceKind: 'signoff', signoffKind: 'settlement_booked', requiresEvidenceRef: true, prerequisiteItemIds: ['period_locked'], blockedBy: 'period_locked', undeletable: true, deepLink: '/reconciliation' }),
  ],
};

const LIST = {
  runs: [
    { runId: 'r1', templateId: 'vat_period', templateLabel: 'MWST-Periode', kind: 'vat_period', periodLabel: '2026-Q2', periodStart: '2026-04-01', periodEnd: '2026-06-30', status: 'open', nextItemId: 'eportal_filed', openCount: 3, doneCount: 6, skippedCount: 0, itemCount: 9, createdAt: '2026-07-01T00:00:00.000Z', abandonedAt: null },
    { runId: 'r0', templateId: 'vat_period', templateLabel: 'MWST-Periode', kind: 'vat_period', periodLabel: '2026-Q1', periodStart: '2026-01-01', periodEnd: '2026-03-31', status: 'done', nextItemId: null, openCount: 0, doneCount: 9, skippedCount: 0, itemCount: 9, createdAt: '2026-04-01T00:00:00.000Z', abandonedAt: null },
  ],
};

const PERIODS = (year: string): RestResponse =>
  ok({
    method: 'effektiv',
    year,
    periods: [1, 2, 3, 4].map((n) => ({
      label: `${year}-Q${n}`,
      periodStart: `${year}-${String((n - 1) * 3 + 1).padStart(2, '0')}-01`,
      periodEnd: `${year}-${String(n * 3).padStart(2, '0')}-${n === 1 || n === 4 ? '31' : '30'}`,
      months: [],
      filed: false,
    })),
  });

describe('Checklists list', () => {
  it('loading: a skeleton with a live status, then the open and done groups', async () => {
    // The request counter is the proof the read went in flight (loading-state-convention, form 2).
    let listRequests = 0;
    render(
      tree({
        checklist_list: () => {
          listRequests += 1;
          return ok(LIST);
        },
      }),
    );
    expect(screen.getAllByRole('status').length).toBeGreaterThan(0);
    await waitFor(() => expect(listRequests).toBe(1));
    expect(await screen.findByText('MWST-Periode Q2/2026')).toBeTruthy();
    expect(screen.getByText(de.checklists.group.open.replace('{count}', '1'))).toBeTruthy();
    // Done runs collapse into one group.
    const done = screen.getByRole('button', { name: new RegExp(de.checklists.group.done.replace('({count})', '')) });
    expect(done).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('6 von 9 Schritten')).toBeTruthy();
  });

  it('empty: names the period kind, never the literal Quartal, and offers the start', async () => {
    render(tree({ checklist_list: ok({ runs: [] }) }));
    expect(await screen.findByText(de.checklists.empty.title)).toBeTruthy();
    expect(screen.getByText(/Starte die MWST-Periode oder den Monatsabschluss/)).toBeTruthy();
    expect(de.checklists.empty.hint).not.toMatch(/Quartal/);
    expect(screen.getAllByRole('button', { name: de.checklists.start.action }).length).toBeGreaterThan(0);
  });

  it('permission-denied: the padlock names read_books', async () => {
    render(tree({ checklist_list: errRes('permission_denied') }));
    expect(await screen.findByText(de.checklists.denied.read)).toBeTruthy();
  });

  it('error: the banner with a retry that re-reads', async () => {
    let n = 0;
    render(tree({ checklist_list: () => (n++ === 0 ? { status: 500, body: { ok: false, error: 'boom' } } : ok(LIST)) }));
    expect(await screen.findByText(de.checklists.error.transport)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Erneut versuchen/ }));
    expect(await screen.findByText('MWST-Periode Q2/2026')).toBeTruthy();
  });

  it('without manage_checklists the start button is absent (hide, never show-then-reject)', async () => {
    render(tree({ checklist_list: ok(LIST) }, { held: ['read_books'] }));
    await screen.findByText('MWST-Periode Q2/2026');
    expect(screen.queryByRole('button', { name: de.checklists.start.action })).toBeNull();
  });

  it('start: the dialog proposes the last ended period, calls checklist_start and lands on the run; a refusal stays inline', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    let started = false;
    render(
      tree(
        {
          checklist_list: ok({ runs: [] }),
          vat_periods: (input) => PERIODS(String(input.year)),
          checklist_start: (input) => {
            if (input.period === '2026-Q9') return errRes('period_not_filable', { periods: ['2026-Q1', '2026-Q2'] });
            started = true;
            return ok(RUN);
          },
          checklist_get: ok(RUN),
        },
        { calls },
      ),
    );
    // The header primary and the empty state's first step both start; the header one is the surface's.
    fireEvent.click((await screen.findAllByRole('button', { name: de.checklists.start.action }))[0] as HTMLElement);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(de.checklists.start.consequence.vat_period)).toBeTruthy();
    // The template radio: the MWST-Periode is pre-selected, the two close templates beside it.
    expect((within(dialog).getByRole('radio', { name: new RegExp(de.checklists.template.vat_period) }) as HTMLInputElement).checked).toBe(true);
    expect(within(dialog).getByRole('radio', { name: new RegExp(de.checklists.template.year_close) })).toBeTruthy();
    // The last ENDED period is pre-filled: with today far past 2026, that is the latest option. The
    // trigger shows its title (e.g. "Q2/2026"), so a quarter is pre-selected, never an empty picker.
    const select = within(dialog).getByLabelText(de.checklists.start.period.vat_period);
    expect(select).toHaveTextContent(/Q[1-4]\/\d{4}/);
    fireEvent.click(within(dialog).getByRole('button', { name: de.checklists.start.action }));
    await waitFor(() => expect(started).toBe(true));
    const start = calls.find((c) => c.action === 'checklist_start');
    expect(start?.input.templateId).toBe('vat_period');
    expect(typeof start?.input.idempotencyKey).toBe('string');
    // Landed on the run detail.
    expect(await screen.findByRole('heading', { name: /Q2\/2026/ })).toBeTruthy();
  });
});

describe('Checklists detail', () => {
  it('renders the whole journey in order, the current position marked, done rows compact with the words per kind', async () => {
    render(tree({ checklist_get: ok(RUN) }, { path: '/abschluss?run=r1' }));
    const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
    const rows = within(journey).getAllByRole('listitem');
    expect(rows.length).toBe(9);
    expect(rows.map((r) => r.getAttribute('data-item'))).toEqual(RUN.items.map((i) => i.itemId));
    const current = rows.find((r) => r.getAttribute('aria-current') === 'step');
    expect(current?.getAttribute('data-item')).toBe('eportal_filed');
    // Every row is one line, and only the due one is open.
    expect(rows.filter((r) => r.getAttribute('data-expanded') === 'true')).toEqual([current]);
    expect(said(rows[0] as HTMLElement)).toBe(de.checklists.state.fulfilled);
    expect(said(rows[3] as HTMLElement)).toMatch(/erledigt am .* durch den Agenten/);
    expect(said(rows[4] as HTMLElement)).toMatch(/freigegeben am .* durch dich/);
    // The check key is a tooltip, never on-screen text.
    expect(within(rows[0] as HTMLElement).queryByText('no_drafts')).toBeNull();
    // The next item carries the single primary action.
    const primary = within(current as HTMLElement).getByRole('button', { name: de.checklists.act.attest });
    expect(primary.className).toContain('btn--primary');
    expect(within(journey).getAllByRole('button', { name: de.checklists.act.attest }).length).toBe(1);
  });

  it('undeletable items carry no skip control; item 8 is disabled with the padlock reason without vat_file', async () => {
    render(tree({ checklist_get: ok(RUN) }, { path: '/abschluss?run=r1', held: ['read_books', 'manage_checklists'] }));
    const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
    const rows = within(journey).getAllByRole('listitem');
    const lock = openRow(rows[7] as HTMLElement);
    const mark = within(lock).getByRole('button', { name: de.checklists.act.markFiled }) as HTMLButtonElement;
    expect(mark.disabled).toBe(true);
    expect(within(lock).getByText(de.checklists.needsFile)).toBeTruthy();
    expect(within(lock).queryByRole('button', { name: de.checklists.act.skip })).toBeNull();
    const payment = openRow(rows[8] as HTMLElement);
    expect(within(payment).queryByRole('button', { name: de.checklists.act.skip })).toBeNull();
    // A deletable open item has one.
    const attest = rows[6] as HTMLElement;
    expect(within(attest).getByRole('button', { name: de.checklists.act.skip })).toBeTruthy();
  });

  it('item 8 is disabled while item 7 is open, the "Wartet auf" note as its reason; once attested it links to /mwst', async () => {
    render(tree({ checklist_get: ok(RUN) }, { path: '/abschluss?run=r1' }));
    const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
    const lock = openRow(within(journey).getAllByRole('listitem')[7] as HTMLElement);
    const mark = within(lock).getByRole('button', { name: de.checklists.act.markFiled }) as HTMLButtonElement;
    expect(mark.disabled).toBe(true);
    const reasonId = mark.getAttribute('aria-describedby');
    expect(reasonId).toBeTruthy();
    const reason = document.getElementById(reasonId as string);
    expect(reason?.textContent).toBe(de.checklists.note.blockedBy.replace('{item}', de.checklists.item.eportal_filed));
    expect(within(lock).queryByRole('link', { name: de.checklists.act.markFiled })).toBeNull();
    cleanup();

    // Item 7 attested: the prerequisite is met and item 8 carries the live link.
    const attested = {
      ...RUN,
      nextItemId: 'period_locked',
      items: RUN.items.map((i) =>
        i.itemId === 'eportal_filed'
          ? { ...i, status: 'done', storedStatus: 'done', signoff: { signoffId: 's7', kind: 'filed_attestation', actor: 'studio', actorKind: 'studio', actorName: null, evidenceRef: '2026-07-20', hash: null, createdAt: '2026-07-20T10:00:00.000Z', stale: false } }
          : i.itemId === 'period_locked'
            ? { ...i, blockedBy: null }
            : i,
      ),
    };
    render(tree({ checklist_get: ok(attested) }, { path: '/abschluss?run=r1' }));
    const journey2 = await screen.findByRole('list', { name: de.checklists.detail.journey });
    const lock2 = openRow(within(journey2).getAllByRole('listitem')[7] as HTMLElement);
    expect(within(lock2).getByRole('link', { name: de.checklists.act.markFiled }).getAttribute('href')).toBe('/mwst?period=2026-Q2');
    expect(within(lock2).queryByRole('button', { name: de.checklists.act.markFiled })).toBeNull();
  });

  it('attest: a date before the export keeps the typed value and refuses; a valid date calls checklist_item_complete with the attestation', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree({ checklist_get: ok(RUN), checklist_item_complete: ok({ runId: 'r1', itemId: 'eportal_filed', alreadyDone: false, item: RUN.items[6] }) }, { path: '/abschluss?run=r1', calls }));
    const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
    fireEvent.click(within(journey).getByRole('button', { name: de.checklists.act.attest }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(de.checklists.attest.consequence)).toBeTruthy();
    const date = within(dialog).getByLabelText(de.checklists.attest.date) as HTMLInputElement;
    fireEvent.change(date, { target: { value: '2026-07-01' } });
    fireEvent.click(within(dialog).getByRole('button', { name: de.checklists.attest.action }));
    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    expect(date.value).toBe('2026-07-01');
    expect(calls.some((c) => c.action === 'checklist_item_complete')).toBe(false);
    fireEvent.change(date, { target: { value: '2026-07-20' } });
    fireEvent.click(within(dialog).getByRole('button', { name: de.checklists.attest.action }));
    await waitFor(() => expect(calls.some((c) => c.action === 'checklist_item_complete')).toBe(true));
    const call = calls.find((c) => c.action === 'checklist_item_complete');
    expect(call?.input.itemId).toBe('eportal_filed');
    expect(call?.input.evidence).toEqual({ kind: 'filed_attestation', ref: '2026-07-20' });
  });

  it('D204 skip: confirms at once with no reason field and calls checklist_item_skip without a reason', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree({ checklist_get: ok(RUN), checklist_item_skip: ok({ runId: 'r1', itemId: 'eportal_filed', item: RUN.items[6] }) }, { path: '/abschluss?run=r1', calls }));
    const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
    const attest = within(journey).getAllByRole('listitem')[6] as HTMLElement;
    fireEvent.click(within(attest).getByRole('button', { name: de.checklists.act.skip }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(de.checklists.skip.consequence)).toBeTruthy();
    expect(within(dialog).queryByLabelText(de.checklists.skip.reason)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: de.checklists.skip.action }));
    await waitFor(() => expect(calls.some((c) => c.action === 'checklist_item_skip')).toBe(true));
    expect(calls.find((c) => c.action === 'checklist_item_skip')?.input).not.toHaveProperty('reason');
  });

  it('skipping again after an answer that never came carries the same key', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree({ checklist_get: ok(RUN), checklist_item_skip: errRes('transport_error') }, { path: '/abschluss?run=r1', calls }));
    for (let n = 1; n <= 2; n += 1) {
      // The dialog stays after a failed answer, so the second try is its button once more.
      if (screen.queryByRole('alertdialog') === null) {
        const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
        fireEvent.click(within(within(journey).getAllByRole('listitem')[6] as HTMLElement).getByRole('button', { name: de.checklists.act.skip }));
      }
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: de.checklists.skip.action }));
      await waitFor(() => expect(calls.filter((c) => c.action === 'checklist_item_skip')).toHaveLength(n));
      await waitFor(() => expect(screen.getByRole('button', { name: de.checklists.skip.action })).not.toBeDisabled());
    }
    const [first, second] = calls.filter((c) => c.action === 'checklist_item_skip');
    expect(second?.input).toEqual(first?.input);
  });

  it('D204 skip with audit.ask_reason = optional offers the note and sends it when written', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(
      tree(
        { checklist_get: ok(RUN), settings_get: ok({ setting: { key: 'audit.ask_reason', value: 'optional' } }), checklist_item_skip: ok({ runId: 'r1', itemId: 'eportal_filed', item: RUN.items[6] }) },
        { path: '/abschluss?run=r1', calls },
      ),
    );
    const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
    const attest = within(journey).getAllByRole('listitem')[6] as HTMLElement;
    fireEvent.click(within(attest).getByRole('button', { name: de.checklists.act.skip }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.change(await within(dialog).findByLabelText(de.checklists.skip.reason), { target: { value: 'Von Hand erfasst.' } });
    fireEvent.click(within(dialog).getByRole('button', { name: de.checklists.skip.action }));
    await waitFor(() => expect(calls.find((c) => c.action === 'checklist_item_skip')?.input.reason).toBe('Von Hand erfasst.'));
  });

  it('detail states: denied, error with retry, and a missing run', async () => {
    render(tree({ checklist_get: errRes('permission_denied') }, { path: '/abschluss?run=r1' }));
    expect(await screen.findByText(de.checklists.denied.read)).toBeTruthy();
    render(tree({ checklist_get: errRes('not_found') }, { path: '/abschluss?run=nope' }));
    expect(await screen.findByText(de.checklists.missing.title)).toBeTruthy();
    render(tree({ checklist_get: { status: 500, body: { ok: false, error: 'boom' } } }, { path: '/abschluss?run=r1' }));
    expect(await screen.findByText(de.checklists.error.transport)).toBeTruthy();
  });

  it('a stale sign-off reads "Freigabe hinfällig" and the row says why', async () => {
    const stale = {
      ...RUN,
      nextItemId: 'abstimmung_reviewed',
      items: RUN.items.map((i) => (i.itemId === 'abstimmung_reviewed' ? { ...i, status: 'open', stale: true, signoff: { ...(i.signoff as Record<string, unknown>), stale: true } } : i)),
    };
    render(tree({ checklist_get: ok(stale) }, { path: '/abschluss?run=r1' }));
    const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
    const row = openRow(within(journey).getAllByRole('listitem')[4] as HTMLElement);
    expect(within(row).getByText(de.checklists.state.stale)).toBeTruthy();
    expect(within(row).getByText(de.checklists.note.stale)).toBeTruthy();
    expect(row.getAttribute('data-stale')).toBe('true');
  });
});

describe('JourneyStrip with a run', () => {
  const strip = (run: JourneyRun | null, step = 5) =>
    render(
      <MemoryRouter>
        <I18nProvider>
          <JourneyStrip facts={{ step, total: 5, computed: true, checked: true, open: null, exported: (run?.exportedAt ?? null) !== null, marked: false, running: false, run, settlement: null, saldo: false, filedOn: null, onOpenEntry: () => undefined }} />
        </I18nProvider>
      </MemoryRouter>,
    );
  const item = (n: number) => screen.getAllByRole('listitem')[n - 1] as HTMLElement;
  /** What a press on a step says. */
  const cardOf = (n: number) => {
    fireEvent.click(within(item(n)).getAllByRole('button')[0] as HTMLElement);
    return screen.getByRole('dialog');
  };

  it('step 3 carries the day of the recorded evidence, step 4 the day and, on a press, who confirmed it', () => {
    strip({ runId: 'r1', exportedAt: '2026-07-12', attestedAt: '2026-07-20', attestedBy: { kind: 'agent', name: null } });
    expect(item(3).textContent).toContain('am 12.07.2026');
    expect(item(3).className).toContain('vr-step--done');
    expect(item(4).textContent).toContain('bestätigt am 20.07.2026');
    expect(item(5).getAttribute('aria-current')).toBe('step');
    // Spec §6: the strip names the actor the way the run detail does (finding 5).
    const card = cardOf(4);
    expect(card.textContent).toContain('bestätigt am 20.07.2026 durch den Agenten');
    expect(within(card).getByRole('link', { name: vatDe.vat.return.journey.openRun }).getAttribute('href')).toBe('/abschluss?run=r1');
  });

  it.each([
    [{ kind: 'member', name: 'Nina Meier' }, 'Nina Meier'],
    [{ kind: 'studio', name: null }, 'dich'],
    [null, 'jemanden'],
  ])('the attesting actor resolves like the run detail: %o as «%s»', (attestedBy, who) => {
    strip({ runId: 'r1', exportedAt: '2026-07-12', attestedAt: '2026-07-20', attestedBy });
    expect(cardOf(4).textContent).toContain(`bestätigt am 20.07.2026 durch ${who}`);
  });

  it('without a run, steps 3 and 4 stay undone and no checklist link renders (the pre-G22 strip)', () => {
    strip(null, 3);
    expect(item(3).className).toContain('vr-step--now');
    expect(item(4).textContent).not.toContain('bestätigt am');
    expect(within(cardOf(4)).queryByRole('link', { name: vatDe.vat.return.journey.openRun })).toBeNull();
  });
});

// --- Leg 2 (D129, design A): the guided close rows -------------------------------------------------

/** A year_close run mid-journey: the choices derived, the accruals pair open, the seal held by a block. */
function yearRun(overrides: Record<string, unknown> = {}) {
  const choice = (itemId: string, position: number, answer: Record<string, unknown> | null, extra: Record<string, unknown> = {}) =>
    item({
      itemId,
      position,
      ownerKind: 'system',
      evidenceKind: 'choice',
      status: answer === null ? 'open' : 'done',
      dueAt: null,
      options: [
        { id: 'yes', labelKey: 'checklists.choice.yes', consequenceKey: 'checklists.choice.yes.consequence' },
        { id: 'no', labelKey: 'checklists.choice.no', consequenceKey: 'checklists.choice.no.consequence' },
      ],
      choice: answer,
      ...extra,
    });
  return {
    runId: 'y1',
    templateId: 'year_close',
    templateLabel: 'Jahresabschluss',
    kind: 'year_close',
    periodKind: 'year',
    periodLabel: '2026',
    periodStart: '2026-01-01',
    periodEnd: '2026-12-31',
    status: 'open',
    createdBy: 'studio',
    createdAt: '2027-02-15T09:00:00.000Z',
    abandonReason: null,
    nextItemId: 'accruals_needed',
    openCount: 6,
    doneCount: 2,
    skippedCount: 0,
    excludedCount: 0,
    itemCount: 8,
    anchorHash: 'abcdef0123456789',
    items: [
      choice('legal_form', 1, { optionId: 'gmbh', source: 'derived' }, {
        options: [
          { id: 'einzelfirma', labelKey: 'checklists.choice.legalForm.einzelfirma', consequenceKey: 'checklists.choice.legalForm.einzelfirma.consequence' },
          { id: 'gmbh', labelKey: 'checklists.choice.legalForm.gmbh', consequenceKey: 'checklists.choice.legalForm.gmbh.consequence' },
          { id: 'ag', labelKey: 'checklists.choice.legalForm.ag', consequenceKey: 'checklists.choice.legalForm.ag.consequence' },
        ],
      }),
      choice('has_fc_positions', 2, { optionId: 'no', source: 'derived' }),
      item({ itemId: 'fx_preview', position: 3, evidenceKind: 'preview', verb: 'fx_revaluation', status: 'excluded', excludedBy: { itemId: 'has_fc_positions', optionId: 'no' }, dueAt: null }),
      choice('accruals_needed', 4, null, { ownerKind: 'human', defaultOptionId: 'no' }),
      item({
        itemId: 'accruals_preview',
        position: 5,
        evidenceKind: 'preview',
        verb: 'accrual_list',
        verbInput: 'periodEnd',
        verbInputValue: '2026-12-31',
        previewOf: null,
        deepLink: '/abschluss',
        prerequisiteItemIds: ['accruals_needed'],
        previewResult: {
          ok: true,
          hash: 'feedface',
          error: null,
          empty: false,
          postedBelow: false,
          payload: { accruals: [{ id: 'acc_1', kind: 'accrued_expense', description: 'Strom Dezember', contraAccountNumber: '6500', balanceAccountNumber: '2300', amountMinor: 180000, reversalDate: '2027-01-01', status: 'draft', fingerprint: 'fp_acc_1' }], totalMinor: 180000, baseCurrency: 'CHF' },
        },
      }),
      item({
        itemId: 'accruals_posted',
        position: 6,
        evidenceKind: 'posting',
        verb: 'accrual_post',
        reverseVerb: 'accrual_reverse',
        verbInput: 'periodEnd',
        verbInputValue: '2026-12-31',
        probe: 'accruals_posted',
        previewOf: 'accruals_preview',
        prerequisiteItemIds: ['accruals_preview'],
        deepLink: '/abschluss',
        probeResult: { key: 'accruals_posted', found: false, entryIds: [], reversalDate: null, detail: { periodEnd: '2026-12-31', draftIds: ['acc_1'], postedIds: [], reversedIds: [] } },
      }),
      item({
        itemId: 'prior_year_comparison',
        position: 7,
        ownerKind: 'system',
        evidenceKind: 'validation',
        validation: 'prior_year_comparison',
        severity: 'warn',
        fixLink: '/reports',
        validationResult: { key: 'prior_year_comparison', result: 'fail', formula: 'checklists.validation.prior_year_comparison.formula', figures: { flagged: ['6500'], differenceMinor: 700000 }, explanation: '1 account moved beyond both bands: 6500', reason: null, hash: 'h-prior' },
      }),
      item({
        itemId: 'year_sealed',
        position: 8,
        evidenceKind: 'posting',
        verb: 'close_year',
        verbInput: 'year',
        verbInputValue: '2026',
        probe: 'seal_on_year',
        undeletable: true,
        deepLink: '/abschluss',
        prerequisiteItemIds: ['statements_signed', 'accruals_posted'],
        blockedBy: 'accruals_posted',
        probeResult: { key: 'seal_on_year', found: false, entryIds: [], reversalDate: null, detail: {} },
      }),
    ],
    ...overrides,
  };
}

const ALL_RIGHTS = ['read_books', 'manage_checklists', 'vat_file', 'post', 'manage_periods'];

describe('Checklists, the guided close (leg 2)', () => {
  it('the choice row: options with their consequence, the derived answer named, picking one stores it at once', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(closingTree({ checklist_get: ok(yearRun()), checklist_item_complete: ok({ runId: 'y1', itemId: 'legal_form' }) }, { path: '/abschluss?run=y1', held: ALL_RIGHTS, calls }));
    const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
    const rows = within(journey).getAllByRole('listitem');
    // The next item (accruals_needed) opens by itself and carries the single primary action.
    const next = rows[3] as HTMLElement;
    expect(next.getAttribute('aria-current')).toBe('step');
    expect(next.getAttribute('data-expanded')).toBe('true');
    // The template's suggestion is words, never a mark: nobody has answered yet.
    expect(within(next).getByText('Vorschlag: Nein')).toBeTruthy();
    expect(within(next).getAllByRole('radio').map((r) => r.closest('label')?.textContent)).toEqual([de.checklists.choice.yes, de.checklists.choice.no]);
    const no = within(next).getByRole('radio', { name: new RegExp(`^${de.checklists.choice.no}`) }) as HTMLInputElement;
    expect(no.checked).toBe(false);
    expect(within(next).queryByRole('button', { name: /speichern/i })).toBeNull();
    fireEvent.click(no);
    await waitFor(() => expect(calls.some((c) => c.action === 'checklist_item_complete')).toBe(true));
    const sent = calls.find((c) => c.action === 'checklist_item_complete');
    expect(sent?.input).toMatchObject({ runId: 'y1', itemId: 'accruals_needed', evidence: { kind: 'choice', ref: 'no' } });
    // An excluded row folds under its choice with the reason, and is never collapsed away.
    const excluded = openRow(rows[2] as HTMLElement);
    expect(excluded.getAttribute('data-status')).toBe('excluded');
    expect(within(excluded).getByText(de.checklists.state.excluded)).toBeTruthy();
    expect(within(excluded).getByText(/Entfällt wegen der Antwort bei/)).toBeTruthy();
    // The derived choice on a done row can be re-answered: it opens on "Details".
    const legal = rows[0] as HTMLElement;
    expect(within(legal).getByText(de.checklists.state.derived)).toBeTruthy();
  });

  it('the preview row: the draft table with a total, the provenance line, and "Vorschau geprüft" completes without evidence', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    const run = yearRun({ nextItemId: 'accruals_preview' });
    render(closingTree({ checklist_get: ok(run), checklist_item_complete: ok({}) }, { path: '/abschluss?run=y1', held: ALL_RIGHTS, calls }));
    const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
    const row = openRow(within(journey).getAllByRole('listitem')[4] as HTMLElement);
    expect(within(row).getByText('Strom Dezember')).toBeTruthy();
    // Stacked for want of room, each figure carries its column's word; the row's own text is the title.
    expect(Array.from(within(row).getByText('Strom Dezember').closest('tr')?.cells ?? []).map((c) => c.getAttribute('data-label'))).toEqual([null, ...(['kind', 'contraAccountNumber', 'balanceAccountNumber', 'amountMinor', 'reversalDate'] as const).map((k) => de.checklists.previewCol[k])]);
    expect(within(row).getAllByText(/CHF 1'800\.00/).length).toBeGreaterThan(0);
    expect(within(row).getByText(/Prüfsumme feedface/)).toBeTruthy();
    fireEvent.click(within(row).getByRole('button', { name: de.checklists.act.seen }));
    await waitFor(() => expect(calls.some((c) => c.action === 'checklist_item_complete')).toBe(true));
    expect(calls.find((c) => c.action === 'checklist_item_complete')?.input).toMatchObject({ itemId: 'accruals_preview' });
    expect(calls.find((c) => c.action === 'checklist_item_complete')?.input.evidence).toBeUndefined();
  });

  it('the preview of the foreign currencies: every amount in its own currency, and no total while a rate is missing', async () => {
    const held = (currency: string, fcAmountMinor: number) => ({ kind: 'bank', accountId: currency, accountNumber: currency === 'EUR' ? '1025' : '1026', currency, fcAmountMinor, bookChfMinor: 1_111_111 });
    const waits = (currency: string, fcAmountMinor: number) => ({ ...held(currency, fcAmountMinor), reason: 'needs_rate' });
    const valued = (currency: string, fcAmountMinor: number) => ({ ...held(currency, fcAmountMinor), revaluedChfMinor: 1_111_116, diffChfMinor: 5 });
    const body = async (payload: Record<string, unknown>) => {
      const run = yearRun({ nextItemId: 'accruals_preview' });
      const as = { ...run, items: run.items.map((i) => (i.itemId !== 'accruals_preview' ? i : { ...i, verb: 'fx_revaluation', previewResult: { ...(i.previewResult as object), payload: { baseCurrency: 'CHF', residuals: [], ...payload } } })) };
      const { unmount } = render(closingTree({ checklist_get: ok(as) }, { path: '/abschluss?run=y1', held: ALL_RIGHTS }));
      const steps = await screen.findByRole('list', { name: de.checklists.detail.journey });
      const row = openRow(within(steps).getAllByRole('listitem')[4] as HTMLElement);
      const rows = within(within(row).getByRole('table')).getAllByRole('row').map((r) => (r.textContent ?? '').replace(/\s/g, ' '));
      const page = document.body.textContent ?? '';
      unmount();
      return { rows, page };
    };
    const waiting = await body({ positions: [valued('EUR', 1_234_567)], unvaluedPositions: [waits('USD', 9_876_543)], totalUnrealisedMinor: 0 });
    expect(waiting.rows[1]).toMatch(/EUR 12'345\.67.*CHF 11'111\.11/);
    expect(waiting.rows[2]).toMatch(/USD 98'765\.43.*CHF 11'111\.11/);
    expect(waiting.rows).toHaveLength(3);
    expect(waiting.page).not.toMatch(/CHF (12'345\.67|98'765\.43|0\.00)/);

    // Both valued: the total is in francs. One that waits for a person alone brings no total either: nothing is valued.
    const valuedBoth = await body({ positions: [valued('EUR', 1_234_567), valued('USD', 9_876_543)], unvaluedPositions: [], totalUnrealisedMinor: 10 });
    expect(valuedBoth.rows[3]).toMatch(/CHF 0\.10/);
    const none = await body({ positions: [], unvaluedPositions: [{ ...held('USD', 9_876_543), reason: 'kind_unknown' }], totalUnrealisedMinor: 0 });
    expect(none.rows).toHaveLength(2);
  });

  it('the posting row: the domain verb behind an alert confirm with the dial sentence, one call per draft, the re-read afterwards; a refusal lands on the row', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    let posted = false;
    const run = yearRun({ nextItemId: 'accruals_posted' });
    render(
      closingTree(
        {
          checklist_get: () => ok(posted ? { ...run, items: run.items.map((i) => (i.itemId === 'accruals_posted' ? { ...i, status: 'done', probeResult: { key: 'accruals_posted', found: true, entryIds: ['je_1', 'je_2'], reversalDate: '2027-01-01', detail: { postedIds: ['acc_1'], draftIds: [] } } } : i)) } : run),
          accrual_post: () => {
            posted = true;
            return ok({ entryId: 'je_1', reversalEntryId: 'je_2' });
          },
          accrual_reverse: errRes('period_locked', { period: '2026-12' }),
        },
        { path: '/abschluss?run=y1', held: ALL_RIGHTS, calls },
      ),
    );
    const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
    const row = openRow(within(journey).getAllByRole('listitem')[5] as HTMLElement);
    expect(within(row).getByText(/Zu buchen: CHF 1'800\.00/)).toBeTruthy();
    fireEvent.click(within(row).getByRole('button', { name: 'Abgrenzungen buchen (1)' }));
    const confirm = await screen.findByRole('alertdialog');
    expect(within(confirm).getByText(/Bucht 1 Entwürfe mit total CHF 1'800\.00/)).toBeTruthy();
    // The consequence is the ENGINE's sentence (D118 C4, D156: the one catalogue), never authored here.
    expect(within(confirm).getByText(consequenceSentence('accrual_post', 'de-CH') as string)).toBeTruthy();
    expect(calls.some((c) => c.action === 'accrual_post')).toBe(false);
    fireEvent.click(within(confirm).getByRole('button', { name: i18nDe.agent.verb.accrual_post }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'accrual_post').length).toBe(1));
    expect(calls.find((c) => c.action === 'accrual_post')?.input).toMatchObject({ workspaceId: 'ws_1', accrualId: 'acc_1', seen: 'fp_acc_1' });
    // The re-read shows the row posted with its entries and the reversal date, and offers the undo through the owner verb.
    const rows2 = await within(await screen.findByRole('list', { name: de.checklists.detail.journey })).findAllByRole('listitem');
    const done = openRow(rows2[5] as HTMLElement);
    await waitFor(() => expect(within(done).getByText(de.checklists.state.posted)).toBeTruthy());
    expect(within(done).getByText(/Belege: je_1, je_2/)).toBeTruthy();
    fireEvent.click(within(done).getByRole('button', { name: de.checklists.act.undo }));
    const undo = await screen.findByRole('alertdialog');
    fireEvent.click(within(undo).getByRole('button', { name: i18nDe.agent.verb.accrual_reverse }));
    await waitFor(() => expect(calls.some((c) => c.action === 'accrual_reverse')).toBe(true));
    expect(await screen.findByText(de.checklists.error.refused.replace('{code}', 'period_locked'))).toBeTruthy();
  });

  /** The tax provision row of a year: the proposal below, and the drafts that already wait. */
  const taxRun = (draftIds: string[]) => {
    const run = yearRun({ nextItemId: 'tax_provision_posted' });
    const posting = run.items.find((i) => i.itemId === 'accruals_posted');
    return {
      ...run,
      items: run.items.map((i) => (i !== posting ? i : { ...i, itemId: 'tax_provision_posted', verb: 'provision_post', reverseVerb: 'provision_reverse', probe: 'tax_provision_posted', previewOf: 'accruals_preview', prerequisiteItemIds: [], blockedBy: null, probeResult: { key: 'tax_provision_posted', found: false, entryIds: [], reversalDate: null, detail: { periodEnd: '2026-12-31', draftIds, postedIds: [] } } })).map((i) => (i.itemId !== 'accruals_preview' ? i : { ...i, previewResult: { ok: true, hash: 'cafe', error: null, empty: false, postedBelow: false, payload: { proposedDraft: { reason: 'steuern', amountMinor: 250000, periodEnd: '2026-12-31', description: 'Steuern' }, baseCurrency: 'CHF' } } })),
    };
  };

  it.each([
    ['as proposed', {}, 'fp_tax'],
    ['with another amount', { amountMinor: 9999900 }, ''],
    ['with another account', { expenseAccountNumber: '6500' }, ''],
    ['with another provision account', { provisionAccountNumber: '2600' }, ''],
    ['with another text', { description: 'Anders' }, ''],
    ['with another reason', { reason: 'garantie' }, ''],
    ['with another day', { periodEnd: '2026-11-30' }, ''],
  ])('the tax provision books its draft only while it stands %s', async (_as, over, seen) => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    const run = taxRun([]);
    const draft = { reason: 'steuern', amountMinor: 250000, periodEnd: '2026-12-31', description: 'Steuern', provisionAccount: '2330', expenseAccount: '8900' };
    const as = { ...run, items: run.items.map((i) => (i.itemId !== 'accruals_preview' ? i : { ...i, previewResult: { ...(i.previewResult as object), payload: { proposedDraft: draft, baseCurrency: 'CHF' } } })) };
    const { provisionAccount, expenseAccount, ...rest } = draft;
    const made = { id: 'prov_t', ...rest, provisionAccountNumber: provisionAccount, expenseAccountNumber: expenseAccount, fingerprint: 'fp_tax', ...over };
    render(closingTree({ checklist_get: ok(as), provision_create: ok({ provision: made }), provision_post: errRes('draft_changed') }, { path: '/abschluss?run=y1', held: ALL_RIGHTS, calls }));
    const row = openRow(within(await screen.findByRole('list', { name: de.checklists.detail.journey })).getAllByRole('listitem')[5] as HTMLElement);
    fireEvent.click(within(row).getByRole('button', { name: de.checklists.act.postTaxProvision }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: i18nDe.agent.verb.provision_post }));
    await waitFor(() => expect(calls.find((c) => c.action === 'provision_post')?.input).toMatchObject({ provisionId: 'prov_t', seen }));
    expect(await screen.findByText(de.checklists.sealRefusal.draft_changed)).toBeTruthy();
  });

  it('the tax provision: a second try after a posting that failed creates no second draft', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(closingTree({ checklist_get: ok(taxRun([])), provision_create: ok({ provision: { id: 'prov_t' } }), provision_post: errRes('transport_error') }, { path: '/abschluss?run=y1', held: ALL_RIGHTS, calls }));
    for (let n = 1; n <= 2; n += 1) {
      const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
      const row = openRow(within(journey).getAllByRole('listitem')[5] as HTMLElement);
      fireEvent.click(within(row).getByRole('button', { name: de.checklists.act.postTaxProvision }));
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: i18nDe.agent.verb.provision_post }));
      await waitFor(() => expect(calls.filter((c) => c.action === 'provision_post')).toHaveLength(n));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    }
    for (const verb of ['provision_create', 'provision_post']) {
      const [first, second] = calls.filter((c) => c.action === verb);
      expect(second?.input).toEqual(first?.input);
    }
  });

  it('the tax provision: a draft discarded elsewhere is not handed back for ever, the next try makes a new one', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    const posts = () => calls.filter((c) => c.action === 'provision_post').length;
    render(
      closingTree(
        // The first posting is never answered, then somebody discards the draft before this page reads it.
        { checklist_get: ok(taxRun([])), provision_create: ok({ provision: { id: 'prov_t' } }), provision_post: () => errRes(posts() === 1 ? 'transport_error' : 'draft_discarded') },
        { path: '/abschluss?run=y1', held: ALL_RIGHTS, calls },
      ),
    );
    for (let n = 1; n <= 3; n += 1) {
      const row = openRow(within(await screen.findByRole('list', { name: de.checklists.detail.journey })).getAllByRole('listitem')[5] as HTMLElement);
      fireEvent.click(within(row).getByRole('button', { name: de.checklists.act.postTaxProvision }));
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: i18nDe.agent.verb.provision_post }));
      await waitFor(() => expect(posts()).toBe(n));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    }
    const made = calls.filter((c) => c.action === 'provision_create').map((c) => c.input.idempotencyKey);
    expect(made[1]).toBe(made[0]);
    expect(made[2]).not.toBe(made[1]);
  });

  it.each([[[], 1], [['s1', 's2'], 0]])('the revaluation: offered while none stands, never again once one was reversed (%j)', async (reversedBy, offered) => {
    const run = taxRun([]);
    const fx = { ...run, items: run.items.map((i) => (i.itemId !== 'tax_provision_posted' ? i : { ...i, itemId: 'fx_revalued', verb: 'post_fx_revaluation', reverseVerb: 'fx_revaluation_reverse', previewOf: null, probeResult: { key: 'fx_revalued', found: false, entryIds: [], reversalDate: null, detail: reversedBy.length === 0 ? {} : { runId: 'fx1', reversedBy } } })) };
    render(closingTree({ checklist_get: ok(fx) }, { path: '/abschluss?run=y1', held: ALL_RIGHTS, calls: [] }));
    const row = openRow(within(await screen.findByRole('list', { name: de.checklists.detail.journey })).getAllByRole('listitem')[5] as HTMLElement);
    expect(within(row).queryAllByRole('button', { name: i18nDe.agent.verb.post_fx_revaluation })).toHaveLength(offered);
  });

  it.each([
    ['provision_post', { provisions: [{ id: 'prov_1', status: 'draft', amountMinor: 5000, fingerprint: 'fp_prov' }] }, { provisionId: 'prov_1', seen: 'fp_prov' }],
    ['post_fx_revaluation', { positions: [], totalUnrealisedMinor: 0, fingerprint: 'fp_fx' }, { periodEnd: '2026-12-31', seen: 'fp_fx' }],
  ])('%s books what its preview showed, by its fingerprint', async (verb, payload, sent) => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    const run = yearRun({ nextItemId: 'accruals_posted' });
    const as = { ...run, items: run.items.map((i) => (i.itemId === 'accruals_preview' ? { ...i, previewResult: { ...(i.previewResult as object), payload } } : i.itemId === 'accruals_posted' ? { ...i, itemId: 'a_posting', verb, reverseVerb: null } : i)) };
    render(closingTree({ checklist_get: ok(as), [verb]: errRes('draft_changed') }, { path: '/abschluss?run=y1', held: ALL_RIGHTS, calls }));
    const row = openRow(within(await screen.findByRole('list', { name: de.checklists.detail.journey })).getAllByRole('listitem')[5] as HTMLElement);
    fireEvent.click(within(row).getByRole('button', { name: verb === 'provision_post' ? /buchen/ : (i18nDe.agent.verb as Record<string, string>)[verb] as string }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: (i18nDe.agent.verb as Record<string, string>)[verb] as string }));
    await waitFor(() => expect(calls.find((c) => c.action === verb)?.input).toMatchObject(sent));
  });

  it('the VAT checklist books its settlement again after a lost answer under the same key', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    const from = taxRun([]);
    const run = { ...from, templateId: 'vat_period', items: from.items.map((i) => (i.itemId !== 'tax_provision_posted' ? i : { ...i, itemId: 'settlement_posted', verb: 'vat_settlement_post', reverseVerb: 'vat_settlement_reverse', verbInputValue: '2026-Q4', previewOf: null, probeResult: null })) };
    render(tree({ checklist_get: ok(run), vat_settlement_post: errRes('transport_error') }, { path: '/abschluss?run=y1', held: ALL_RIGHTS, calls }));
    for (let n = 1; n <= 2; n += 1) {
      const row = openRow(within(await screen.findByRole('list', { name: de.checklists.detail.journey })).getAllByRole('listitem')[5] as HTMLElement);
      fireEvent.click(within(row).getByRole('button', { name: i18nDe.agent.verb.vat_settlement_post }));
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: i18nDe.agent.verb.vat_settlement_post }));
      await waitFor(() => expect(calls.filter((c) => c.action === 'vat_settlement_post')).toHaveLength(n));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    }
    const [first, second] = calls.filter((c) => c.action === 'vat_settlement_post');
    expect(second?.input).toEqual(first?.input);
  });

  it('the tax provision: a draft that waits is opened, never doubled from the proposal', async () => {
    render(closingTree({ checklist_get: ok(taxRun(['prov_t'])) }, { path: '/abschluss?run=y1', held: ALL_RIGHTS, calls: [] }));
    const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
    const row = openRow(within(journey).getAllByRole('listitem')[5] as HTMLElement);
    expect(within(row).queryByRole('button', { name: de.checklists.act.postTaxProvision })).toBeNull();
    expect(within(row).getByRole('link', { name: de.checklists.act.openDraft })).toHaveAttribute('href', '/abschluss?period=2026&step=provisions');
  });

  it('the validation warn row: the result word, the figures, the formula behind a disclosure, and "Zur Kenntnis nehmen" records a hash-bound sign-off with no reason (D204)', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    const run = yearRun({ nextItemId: 'prior_year_comparison' });
    render(closingTree({ checklist_get: ok(run), checklist_item_complete: ok({}) }, { path: '/abschluss?run=y1', held: ALL_RIGHTS, calls }));
    const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
    const row = within(journey).getAllByRole('listitem')[6] as HTMLElement;
    expect(said(row)).toBe(de.checklists.state.warn);
    expect(row.querySelector('.chk-validation-word')?.textContent).toContain(de.checklists.validation.warnHint);
    expect(within(row).getByText(/Auffällig: 6500/)).toBeTruthy();
    expect(within(row).getByText(de.checklists.formula.prior_year_comparison)).toBeTruthy();
    expect(within(row).getByRole('link', { name: de.checklists.act.fix }).getAttribute('href')).toBe('/reports');
    fireEvent.click(within(row).getByRole('button', { name: de.checklists.act.acknowledge }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(de.checklists.acknowledge.consequence)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: de.checklists.act.acknowledge }));
    await waitFor(() => expect(calls.some((c) => c.action === 'checklist_item_complete')).toBe(true));
    expect(calls.find((c) => c.action === 'checklist_item_complete')?.input).toMatchObject({ itemId: 'prior_year_comparison', evidence: { kind: 'signoff' } });
    expect((calls.find((c) => c.action === 'checklist_item_complete')?.input.evidence as Record<string, unknown>).ref).toBeUndefined();
  });

  /** The two bank rows of a year (§12) over the given lines. */
  const bankRun = (lines: Record<string, unknown>[]) =>
    yearRun({
      nextItemId: 'bank_balance_matches',
      items: [
        item({ itemId: 'bank_balance_matches', position: 1, ownerKind: 'system', evidenceKind: 'validation', validation: 'bank_balance_matches', severity: 'block', fixLink: '/reconciliation', validationResult: { key: 'bank_balance_matches', result: 'unavailable', reason: 'bank_lines_open', formula: 'checklists.validation.bank_balance_matches.formula', figures: { asOf: '2026-12-31', lines }, explanation: '', hash: 'h' } }),
        item({ itemId: 'bank_balance_typed', position: 2, ownerKind: 'human', evidenceKind: 'signoff', signoffKind: 'validation_acknowledged', requiresEvidenceRef: true, dueAt: null }),
      ],
    });
  const typeBalance = async () => {
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(de.checklists.item.bank_balance_typed) }));
    fireEvent.click(await screen.findByRole('button', { name: de.checklists.act.typeBalance }));
    return screen.findByRole('dialog');
  };

  it('the bank row with one line: its figures in the currency of the account, and the dialog takes the amount alone (D359)', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(closingTree({ checklist_get: ok(bankRun([{ account: '1025', currency: 'EUR', name: 'Konto', banks: [{ bankAccountId: 'ba_Euro', name: 'Euro', iban: 'CH9300762011623852957' }], booksMinor: 100000, bankMinor: 96000, from: 'typed', status: 'differs' }])), checklist_item_complete: ok({}) }, { path: '/abschluss?run=y1', held: ALL_RIGHTS, calls }));
    expect(await screen.findByText("EUR 1'000.00")).toBeTruthy();
    expect(screen.getByText('EUR 960.00')).toBeTruthy();
    expect(screen.getByText('EUR -40.00')).toBeTruthy();
    const dialog = await typeBalance();
    const field = within(dialog).getByLabelText('Saldo laut Bankauszug in EUR') as HTMLInputElement;
    expect(field.placeholder).toBe('zum Beispiel 1234.50');
    fireEvent.change(field, { target: { value: '1000.00' } });
    fireEvent.click(within(dialog).getByRole('button', { name: de.checklists.signoff.action }));
    await waitFor(() => expect(calls.find((c) => c.action === 'checklist_item_complete')?.input).toMatchObject({ itemId: 'bank_balance_typed', evidence: { kind: 'signoff', ref: '1000.00' } }));
  });

  it('the bank row with several lines names what is not done, and the dialog says which form it expects, also when refused (D359)', async () => {
    const lines = [
      { account: '1020', currency: 'CHF', name: 'Konto', banks: [], booksMinor: 500000, bankMinor: 500000, from: 'typed', status: 'equal' },
      { account: '1025', currency: 'JPY', name: 'Konto', banks: [{ bankAccountId: 'ba_Yen', name: 'Yen', iban: 'CH9300762011623852957' }], booksMinor: 100000, status: 'missing' },
      { account: '1026', currency: 'EUR', name: 'Konto', banks: [{ bankAccountId: 'ba_Euro', name: 'Euro', iban: 'CH9300762011623852957' }], status: 'unclear' },
      { account: '1029', currency: 'CHF', name: 'Konto', banks: [{ bankAccountId: 'ba_Leer', name: 'Leer', iban: 'CH9300762011623852957' }], booksMinor: 0, status: 'missing', quiet: true },
    ];
    render(closingTree({ checklist_get: ok(bankRun(lines)), checklist_item_complete: errRes('invalid_bank_figure', { reason: 'form' }) }, { path: '/abschluss?run=y1', held: ALL_RIGHTS }));
    expect(await screen.findByText('Ohne Saldo der Bank: 1025 JPY')).toBeTruthy();
    expect(screen.getByText('Zu bestätigen: 1026 EUR')).toBeTruthy();
    const dialog = await typeBalance();
    const field = within(dialog).getByLabelText(de.checklists.signoff.balanceLabelEach) as HTMLInputElement;
    expect(field.placeholder).toMatch(/^zum Beispiel 1025 JPY \d+; 1026 EUR 1234\.50$/);
    fireEvent.change(field, { target: { value: '1000.00' } });
    fireEvent.click(within(dialog).getByRole('button', { name: de.checklists.signoff.action }));
    expect((await within(dialog).findByRole('alert')).textContent).toMatch(/^Erwartet wird 1025 JPY \d+; 1026 EUR 1234\.50\.$/);
    expect(field.value).toBe('1000.00');
  });

  it('the seal row: the consequence sentence is the Vorschlag card\'s, the button is disabled with the blocking row as its reason, and the confirm repeats the sentence once unblocked', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    const blocked = yearRun({ nextItemId: 'accruals_posted' });
    render(closingTree({ checklist_get: ok(blocked) }, { path: '/abschluss?run=y1', held: ALL_RIGHTS, calls }));
    const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
    const seal = openRow(within(journey).getAllByRole('listitem')[7] as HTMLElement);
    expect(within(seal).getByText(de.checklists.note.blockedBy.replace('{item}', de.checklists.item.accruals_posted))).toBeTruthy();
    // Deadline word: the seal's date is a statutory rule (Art. 699 Abs. 2 OR), so the row says Frist.
    expect(within(seal).queryByRole('button', { name: de.checklists.act.skip })).toBeNull();
    expect(within(seal).getByText((consequenceSentence('close_year', 'de-CH') as string))).toBeTruthy();
    const button = within(seal).getByRole('button', { name: de.checklists.act.seal }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(document.getElementById(button.getAttribute('aria-describedby') as string)?.textContent).toContain(de.checklists.item.accruals_posted);
    cleanup();

    const free = yearRun({ nextItemId: 'year_sealed', items: yearRun().items.map((i) => (i.itemId === 'year_sealed' ? { ...i, blockedBy: null } : i)) });
    render(closingTree({ checklist_get: ok(free), close_year: ok({ closingEntryId: 'je_close' }) }, { path: '/abschluss?run=y1', held: ALL_RIGHTS, calls }));
    const journey2 = await screen.findByRole('list', { name: de.checklists.detail.journey });
    const seal2 = within(journey2).getAllByRole('listitem')[7] as HTMLElement;
    const live = within(seal2).getByRole('button', { name: de.checklists.act.seal }) as HTMLButtonElement;
    expect(live.disabled).toBe(false);
    expect(live.className).toContain('btn--primary');
    fireEvent.click(live);
    const confirm = await screen.findByRole('alertdialog');
    expect(within(confirm).getByText((consequenceSentence('close_year', 'de-CH') as string))).toBeTruthy();
    fireEvent.click(within(confirm).getByRole('button', { name: i18nDe.agent.verb.close_year }));
    // G22 §10.12 (D152): the row seals through close_year WITH its runId (the bare call refuses while
    // the run is open); the checklist verb never seals.
    await waitFor(() => expect(calls.some((c) => c.action === 'close_year')).toBe(true));
    const sealCall = calls.find((c) => c.action === 'close_year')?.input;
    expect(sealCall).toMatchObject({ workspaceId: 'ws_1', year: '2026', runId: 'y1' });
    expect(Object.keys(sealCall ?? {}).sort()).toEqual(['idempotencyKey', 'runId', 'workspaceId', 'year']);
    expect(calls.some((c) => c.action === 'checklist_item_complete')).toBe(false);
  });

  it('the accounts of an organ: the term is for submitting them, conditional for a Verein, and the seal names no Frist; the capital check says why it is dropped', async () => {
    const approval = (over: Record<string, unknown>) => item({ itemId: 'accounts_approved', position: 7, evidenceKind: 'signoff', signoffKind: 'gv_attestation', ...over });
    const seal = item({ itemId: 'year_sealed', position: 8, evidenceKind: 'posting', verb: 'close_year', undeletable: true, blockedBy: 'accounts_approved', dueAt: '2027-06-30' });
    const show = async (over: Record<string, unknown>) => {
      const capital = item({
        itemId: 'capital_loss_check', position: 6, ownerKind: 'system', evidenceKind: 'validation', validation: 'capital_loss', severity: 'warn', status: 'excluded', dueAt: null,
        validationResult: { key: 'capital_loss', result: 'unavailable', formula: 'checklists.validation.capital_loss.formula', figures: {}, explanation: 'no_share_certificates', reason: 'no_share_certificates', hash: 'h' },
      });
      render(closingTree({ checklist_get: ok(yearRun({ nextItemId: 'accounts_approved', items: [capital, approval(over), seal] })) }, { path: '/abschluss?run=y1', held: ALL_RIGHTS }));
      const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
      return journey.textContent ?? '';
    };
    const term = await show({ dueAt: null, submitBy: { date: '2027-06-30', onlyIfRegistered: false } });
    expect(term).toContain('Frist zum Vorlegen: 30.06.2027 (OR Art. 958 Abs. 3)');
    expect(term).toContain('empfohlen bis 30.06.2027');
    expect(term).not.toContain('Frist: 30.06.2027');
    cleanup();
    const open = await show({ dueAt: null, submitBy: { date: '2027-06-30', onlyIfRegistered: true } });
    expect(open).toContain('bis 30.06.2027 vorlegen, falls der Verein ins Handelsregister muss');
    expect(open).not.toContain('Frist');
    for (const row of screen.getAllByRole('listitem')) openRow(row as HTMLElement);
    expect(document.body.textContent).toContain(de.checklists.validationReason.no_share_certificates);
    cleanup();
    const gmbh = await show({ status: 'excluded', dueAt: null });
    expect(gmbh).toContain('Frist: 30.06.2027');
  });

  it('without post the posting verb is disabled with the padlock reason, never hidden', async () => {
    const run = yearRun({ nextItemId: 'accruals_posted' });
    render(closingTree({ checklist_get: ok(run) }, { path: '/abschluss?run=y1', held: ['read_books', 'manage_checklists'] }));
    const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
    const row = openRow(within(journey).getAllByRole('listitem')[5] as HTMLElement);
    const button = within(row).getByRole('button', { name: 'Abgrenzungen buchen (1)' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(within(row).getByText(de.checklists.needsPost)).toBeTruthy();
  });

  it('the statements sign-off row loads the A08 totals, names the hash it binds, and releases with the statements_signoff evidence kind', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    const run = yearRun({
      nextItemId: 'statements_signed',
      items: [
        ...yearRun().items.filter((i) => i.itemId !== 'year_sealed'),
        item({ itemId: 'statements_signed', position: 8, evidenceKind: 'signoff', signoffKind: 'statements_signoff', undeletable: true, deepLink: '/reports' }),
      ],
    });
    render(
      closingTree(
        {
          checklist_get: ok(run),
          balance_sheet: ok({ asOf: '2026-12-31', baseCurrency: 'CHF', sections: [], aktivenMinor: 12345600, passivenMinor: 12345600 }),
          income_statement: ok({ period: { start: '2026-01-01', end: '2026-12-31' }, baseCurrency: 'CHF', sections: [], reingewinnMinor: 250000 }),
          checklist_item_complete: ok({}),
        },
        { path: '/abschluss?run=y1', held: ALL_RIGHTS, calls },
      ),
    );
    const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
    const row = openRow(within(journey).getAllByRole('listitem')[7] as HTMLElement);
    expect((await within(row).findAllByText(/CHF 123'456\.00/)).length).toBe(2);
    expect(within(row).getByText(/CHF 2'500\.00/)).toBeTruthy();
    expect(within(row).getByText(/Stand abcdef01\./)).toBeTruthy();
    fireEvent.click(within(row).getByRole('button', { name: de.checklists.act.release }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(de.checklists.release.consequence)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: de.checklists.signoff.action }));
    await waitFor(() => expect(calls.some((c) => c.action === 'checklist_item_complete')).toBe(true));
    expect(calls.find((c) => c.action === 'checklist_item_complete')?.input).toMatchObject({ itemId: 'statements_signed', evidence: { kind: 'statements_signoff' } });
  });

  it('an auto-started run says so in its provenance line with the rule and links to /automations; the list row carries the word', async () => {
    const auto = { ...RUN, createdBy: 'builtin:checklist_autostart:vat_period:ws_1', createdAt: '2026-07-01T03:00:00.000Z' };
    render(tree({ checklist_get: ok(auto) }, { path: '/abschluss?run=r1', held: ALL_RIGHTS }));
    const line = await screen.findByTestId('chk-provenance');
    expect(line.textContent).toContain(`Automatisch gestartet durch die Regel «${de.checklists.template.vat_period}`);
    expect(line.textContent).toContain('01.07.2026');
    expect(within(line).getByRole('link', { name: de.checklists.detail.automations }).getAttribute('href')).toBe('/automations');
    cleanup();
    render(tree({ checklist_list: ok({ runs: [{ ...LIST.runs[0], createdBy: 'builtin:checklist_autostart:vat_period:ws_1' }] }) }, { held: ALL_RIGHTS }));
    expect(await screen.findByText(de.checklists.run.auto)).toBeTruthy();
  });

  it('the Start dialog offers the month and the year with locally derived ended periods and sends the picked template', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree({ checklist_list: ok({ runs: [] }), vat_periods: (input) => PERIODS(String(input.year)), checklist_start: errRes('year_close_in_progress', { yearRunId: 'y9' }) }, { held: ALL_RIGHTS, calls }));
    fireEvent.click((await screen.findAllByRole('button', { name: de.checklists.start.action }))[0] as HTMLElement);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: new RegExp(de.checklists.template.month_close) }));
    const months = within(dialog).getByLabelText(de.checklists.start.period.month_close);
    fireEvent.click(months); // open the portaled listbox
    expect(screen.getAllByRole('option').length).toBe(6);
    expect(
      screen.getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true')?.getAttribute('data-value'),
    ).toMatch(/^\d{4}-\d{2}$/);
    fireEvent.click(months); // close it again (re-clicking the trigger, not Escape, so the Modal stays open)
    expect(within(dialog).getByText(de.checklists.start.consequence.month_close)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: de.checklists.start.action }));
    await waitFor(() => expect(calls.some((c) => c.action === 'checklist_start')).toBe(true));
    expect(calls.find((c) => c.action === 'checklist_start')?.input.templateId).toBe('month_close');
    // The December rule's refusal stays inline and links to the year run.
    expect(await within(dialog).findByText(de.checklists.start.yearInProgress)).toBeTruthy();
    expect(within(dialog).getByRole('link', { name: de.checklists.start.yearInProgressCta }).getAttribute('href')).toBe('/abschluss?run=y9');
    fireEvent.click(within(dialog).getByRole('radio', { name: new RegExp(de.checklists.template.year_close) }));
    const years = within(dialog).getByLabelText(de.checklists.start.period.year_close);
    fireEvent.click(years);
    expect(screen.getAllByRole('option').length).toBe(3);
    expect(
      screen.getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true')?.getAttribute('data-value'),
    ).toMatch(/^\d{4}$/);
  });
});

/**
 * D152 (owner's "Guided + overflow", 04.10.2026): the Periods year-close door lands here with
 * `?start=year_close&year=YYYY`, and the Start dialog opens on that template and year instead of the
 * MWST-Periode. The seal row then shows the year result the seal answered, in the unit it named.
 */
describe('Checklists, the year-close hand-off from Periods (D152)', () => {
  const lastEnded = (n: number) => String(new Date().getFullYear() - 1 - n);

  it('?start=year_close&year= opens the Start dialog on the year close and that year, and starts it', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(
      tree(
        { checklist_list: ok({ runs: [] }), vat_periods: (input) => PERIODS(String(input.year)), checklist_start: errRes('period_not_ended') },
        { path: `/abschluss?view=checklists&start=year_close&year=${lastEnded(1)}`, held: ALL_RIGHTS, calls },
      ),
    );
    const dialog = await screen.findByRole('dialog');
    expect((within(dialog).getByRole('radio', { name: new RegExp(de.checklists.template.year_close) }) as HTMLInputElement).checked).toBe(true);
    expect(within(dialog).getByText(de.checklists.start.consequence.year_close)).toBeTruthy();
    // The year from the link, not the dialog's own default (the newest ended year).
    const years = within(dialog).getByLabelText(de.checklists.start.period.year_close);
    fireEvent.click(years);
    expect(screen.getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true')?.getAttribute('data-value')).toBe(lastEnded(1));
    fireEvent.click(years);
    fireEvent.click(within(dialog).getByRole('button', { name: de.checklists.start.action }));
    await waitFor(() => expect(calls.some((c) => c.action === 'checklist_start')).toBe(true));
    expect(calls.find((c) => c.action === 'checklist_start')?.input).toMatchObject({ templateId: 'year_close', period: lastEnded(1) });
  });

  it('a year the dialog does not offer falls back to its default; an unknown template or a missing right opens nothing', async () => {
    render(tree({ checklist_list: ok({ runs: [] }), vat_periods: (input) => PERIODS(String(input.year)) }, { path: '/abschluss?view=checklists&start=year_close&year=1999', held: ALL_RIGHTS }));
    const dialog = await screen.findByRole('dialog');
    const years = within(dialog).getByLabelText(de.checklists.start.period.year_close);
    fireEvent.click(years);
    expect(screen.getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true')?.getAttribute('data-value')).toBe(lastEnded(0));
    cleanup();

    // The two negatives answer `vat_periods`, so a wrongly opened Start would really open: the
    // dialog only appears after that read settles. Each case waits past it (the list is loaded, then
    // the in-flight reads are given time to land) before asserting nothing was asked and nothing opened.
    const settle = () => act(async () => {
      await new Promise((r) => setTimeout(r, 100));
    });
    const bogusCalls: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree({ checklist_list: ok(LIST), vat_periods: (input) => PERIODS(String(input.year)) }, { path: '/abschluss?view=checklists&start=bogus', held: ALL_RIGHTS, calls: bogusCalls }));
    await screen.findByText('MWST-Periode Q2/2026');
    await settle();
    expect(bogusCalls.some((c) => c.action === 'vat_periods')).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
    cleanup();

    const deniedCalls: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree({ checklist_list: ok(LIST), vat_periods: (input) => PERIODS(String(input.year)) }, { path: `/abschluss?view=checklists&start=year_close&year=${lastEnded(0)}`, held: ['read_books'], calls: deniedCalls }));
    await screen.findByText('MWST-Periode Q2/2026');
    await settle();
    expect(deniedCalls.some((c) => c.action === 'vat_periods')).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  const free = () => yearRun({ nextItemId: 'year_sealed', items: yearRun().items.map((i) => (i.itemId === 'year_sealed' ? { ...i, blockedBy: null } : i)) });
  const sealed = () =>
    yearRun({
      nextItemId: null,
      items: yearRun().items.map((i) =>
        i.itemId === 'year_sealed' ? { ...i, blockedBy: null, status: 'done', storedStatus: 'done', probeResult: { key: 'seal_on_year', found: true, entryIds: [], reversalDate: null, detail: {} } } : i,
      ),
    });

  /** Seal through the row's confirm; the re-read answers the run sealed. Hands back the seal row once it is done. */
  async function sealAndOpenRow(closeYearAnswer: RestResponse): Promise<HTMLElement> {
    let closed = false;
    render(
      closingTree(
        {
          checklist_get: () => ok(closed ? sealed() : free()),
          close_year: () => {
            closed = true;
            return closeYearAnswer;
          },
        },
        { path: '/abschluss?run=y1', held: ALL_RIGHTS },
      ),
    );
    const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
    fireEvent.click(within(within(journey).getAllByRole('listitem')[7] as HTMLElement).getByRole('button', { name: de.checklists.act.seal }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: i18nDe.agent.verb.close_year }));
    await waitFor(() => expect(closed).toBe(true));
    return waitFor(() => {
      const row = within(screen.getByRole('list', { name: de.checklists.detail.journey })).getAllByRole('listitem')[7] as HTMLElement;
      expect(within(row).queryByRole('button', { name: de.checklists.act.seal })).toBeNull();
      return row;
    });
  }

  it('the seal row shows the year result the seal answered, in the unit it named', async () => {
    const row = await sealAndOpenRow(ok({ closingEntryId: 'je_close', carryEntryId: 'je_carry', result: 86000, baseCurrency: 'EUR' }));
    const line = await within(row).findByTestId('chk-year-result');
    expect(line.textContent).toBe(`${de.checklists.posting.yearResult}: EUR 860.00`);
    expect(within(row).queryByText(/CHF/)).toBeNull();
  });

  it('no unit named, no figure: the seal row never prints the result under a guessed CHF', async () => {
    const row = await sealAndOpenRow(ok({ closingEntryId: 'je_close', result: 86000 }));
    expect(within(row).queryByTestId('chk-year-result')).toBeNull();
    expect(within(row).queryByText(/860\.00/)).toBeNull();
  });

  it('a sealed run opened later shows the seal without a figure: the probe carries none, and nothing recomputes it', async () => {
    render(closingTree({ checklist_get: ok(sealed()) }, { path: '/abschluss?run=y1', held: ALL_RIGHTS }));
    const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
    await act(async () => undefined); // the list of periods answers on its own, and may answer last
    const row = openRow(within(journey).getAllByRole('listitem')[7] as HTMLElement);
    expect(within(row).queryByRole('button', { name: de.checklists.act.seal })).toBeNull();
    expect(within(row).queryByTestId('chk-year-result')).toBeNull();
  });
});

/**
 * Critic R4-3: the seal row's refusals read as one sentence each, never as a raw engine code. Any
 * other row keeps the generic "Abgelehnt: {code}" line (the posting-row test above holds that).
 */
describe('Checklists, the seal row\'s refusals in words (R4-3)', () => {
  it('a close_year refusal on the seal row renders its sentence, not the code', async () => {
    const free = yearRun({ nextItemId: 'year_sealed', items: yearRun().items.map((i) => (i.itemId === 'year_sealed' ? { ...i, blockedBy: null } : i)) });
    render(closingTree({ checklist_get: ok(free), close_year: errRes('prerequisite_open', { runId: 'y1', itemId: 'year_sealed', prerequisiteItemId: 'gv_approved' }) }, { path: '/abschluss?run=y1', held: ALL_RIGHTS }));
    const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
    fireEvent.click(within(within(journey).getAllByRole('listitem')[7] as HTMLElement).getByRole('button', { name: de.checklists.act.seal }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: i18nDe.agent.verb.close_year }));
    const sentence = await screen.findByText(de.checklists.sealRefusal.prerequisite_open);
    expect(sentence.getAttribute('role')).toBe('alert');
    expect(screen.queryByText(/prerequisite_open/)).toBeNull();
    // Every mapped code has a sentence in both locales, and none is a raw code.
    for (const code of ['prerequisite_open', 'run_abandoned', 'run_year_mismatch', 'run_not_year_close', 'not_found', 'year_already_closed', 'year_close_unverified', 'period_not_ended', 'earlier_year_open'] as const) {
      expect(de.checklists.sealRefusal[code]).not.toContain(code);
      expect(de.checklists.sealRefusal[code].length).toBeGreaterThan(20);
    }
  });
});

describe('Checklists, what still waits in the year (D334)', () => {
  const kinds = [{ kind: 'vendor_bill', count: 2, oldest: '2026-03-01', dated: '2026-03-01' }, { kind: 'inventory_valuation_run', count: 1, oldest: '2026-12-31', dated: '2026-12-31' }];
  const names = [`${de.checklists.yearDraft.vendor_bill} 2`, `${de.checklists.yearDraft.inventory_valuation_run} 1`];

  it('the guided year says what waits for its payout before the seal, and closing anyway names the figures', async () => {
    const free = yearRun({ nextItemId: 'year_sealed', items: yearRun().items.map((i) => (i.itemId === 'year_sealed' ? { ...i, blockedBy: null } : i)) });
    const sales = { events: 2, amountMinor: 9000, others: 0, othersAmountMinor: 0 };
    const sealed: Record<string, unknown>[] = [];
    const answers = { checklist_get: ok(free), close_year: (input: Record<string, unknown>) => (sealed.push(input), ok({})) };
    render(closingTree(answers, { path: '/abschluss?run=y1', held: ALL_RIGHTS, seal: { missingRates: null, payoutSales: sales } }));
    const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
    fireEvent.click(within(within(journey).getAllByRole('listitem')[7] as HTMLElement).getByRole('button', { name: de.checklists.act.seal }));
    expect(await screen.findByTestId('payout-sales')).toHaveTextContent('2 Verkäufe über CHF 90.00 sind noch nicht gebucht. Das macht erst ihre Auszahlung');
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: de.checklists.seal.anyway }));
    await waitFor(() => expect(sealed.map((s) => s.payoutSalesSeen)).toEqual([sales]));
  });

  it('the refused seal names each kind with its number and leads to its list', async () => {
    const free = yearRun({ nextItemId: 'year_sealed', items: yearRun().items.map((i) => (i.itemId === 'year_sealed' ? { ...i, blockedBy: null } : i)) });
    render(closingTree({ checklist_get: ok(free), close_year: errRes('year_has_drafts', { year: '2026', period: '2026', count: 3, kinds, setting: 'closing.year_open_drafts' }) }, { path: '/abschluss?run=y1', held: ALL_RIGHTS }));
    const journey = await screen.findByRole('list', { name: de.checklists.detail.journey });
    const row = within(journey).getAllByRole('listitem')[7] as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: de.checklists.act.seal }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: i18nDe.agent.verb.close_year }));
    expect(await within(row).findByRole('alert')).toHaveTextContent(de.checklists.sealRefusal.year_has_drafts.replace('{year}', '2026'));
    expect(names.map((name) => within(row).getByRole('link', { name }).getAttribute('href'))).toEqual(['/bills?status=draft', '/inventory-valuation-runs']);
  });

  it('the open point «Keine Entwürfe» leads to every list in its way, not to the journal alone', async () => {
    const point = item({ itemId: 'no_drafts', position: 1, ownerKind: 'system', evidenceKind: 'check', check: 'no_drafts_in_year', status: 'open', checkResult: { key: 'no_drafts_in_year', passed: false, count: 3, detail: { kinds } }, deepLink: '/journal' });
    render(closingTree({ checklist_get: ok(yearRun({ nextItemId: 'no_drafts', items: [point] })) }, { path: '/abschluss?run=y1', held: ALL_RIGHTS }));
    const row = openRow(within(await screen.findByRole('list', { name: de.checklists.detail.journey })).getAllByRole('listitem')[0] as HTMLElement);
    for (const name of names) expect(within(row).getByRole('link', { name })).toBeInTheDocument();
    expect(within(row).queryByRole('link', { name: de.checklists.act.resolve })).toBeNull();
    expect(row).toHaveTextContent(de.checklists.check.no_drafts_in_year);
  });
});

describe('Checklists, the page «Abschluss» owns the month and the year (G22 §11.6)', () => {
  const run = (over: Record<string, unknown>) => ({ ...LIST.runs[0], ...over });

  it('the run of a period that is not filed any more says so and offers no restart (US-A07.18)', async () => {
    render(tree({ checklist_get: ok({ ...RUN, periodLabel: '2026-M04', status: 'abandoned', superseded: true, nextItemId: null }) }, { path: '/abschluss?run=r1' }));
    expect(await screen.findByText('Für 04/2026 reichst du keine Abrechnung mehr ein.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /neu starten|erneut starten/i })).toBeNull();
  });

  it('on such a run the word that the return was handed in can be taken back, and nothing else, while the run stands', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    const items = RUN.items.map((i) => (i.itemId === 'eportal_filed' ? { ...i, status: 'done', storedStatus: 'done', blockedBy: null } : i));
    const over = { ...RUN, items, status: 'abandoned', superseded: true, abandonReason: null, nextItemId: null };
    const open = async (abandonedAt: string | null) => {
      const { container } = render(tree({ checklist_get: ok({ ...over, abandonedAt }), checklist_item_reopen: ok({}) }, { path: '/abschluss?run=r1', held: ALL_RIGHTS, calls }));
      await screen.findByText(/reichst du keine Abrechnung mehr ein/);
      for (const head of container.querySelectorAll('.chk-line__head')) if (head.getAttribute('aria-expanded') !== 'true') fireEvent.click(head);
      return container.querySelectorAll('.chk-line__acts button');
    };
    const [button, ...rest] = await open(null);
    expect([button?.textContent, rest.length]).toEqual([de.checklists.act.reopen, 0]);
    fireEvent.click(button as Element);
    await waitFor(() => expect(calls.find((c) => c.action === 'checklist_item_reopen')?.input).toMatchObject({ runId: RUN.runId, itemId: 'eportal_filed' }));
    cleanup();
    expect((await open('2026-07-01T09:00:00.000Z')).length).toBe(0);
  });

  it('a start refused by a handed-in return names it and leads to its checklist', async () => {
    render(tree({ checklist_list: ok({ runs: [] }), vat_periods: (input) => PERIODS(String(input.year)), checklist_get: errRes('not_found', {}), checklist_start: errRes('period_filed', { period: '2026-Q1', runId: 'r7' }) }, { held: ALL_RIGHTS }));
    fireEvent.click((await screen.findAllByRole('button', { name: de.checklists.start.action }))[0] as HTMLElement);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: de.checklists.start.action }));
    expect(await within(dialog).findByText(/Q1\/2026 hast du als eingereicht bestätigt\./)).toBeTruthy();
    expect(within(dialog).getByRole('link', { name: 'Checkliste öffnen' })).toHaveAttribute('href', '/abschluss?run=r7');
    // The way there ends the start: coming back, the page says nothing the person may have changed since.
    fireEvent.click(within(dialog).getByRole('link', { name: 'Checkliste öffnen' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(await screen.findByText(de.checklists.backToList));
    await screen.findAllByRole('button', { name: de.checklists.start.action });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('lists only the other checklists; a month or a year stays here only once it was given up', async () => {
    const runs = [
      run({}),
      run({ runId: 'm1', templateId: 'month_close', templateLabel: 'Monatsabschluss', periodLabel: '2026-11' }),
      run({ runId: 'y1', templateId: 'year_close', templateLabel: 'Jahresabschluss', periodLabel: '2025', status: 'done' }),
      run({ runId: 'm0', templateId: 'month_close', templateLabel: 'Monatsabschluss', periodLabel: '2026-10', status: 'abandoned' }),
    ];
    const { container } = render(tree({ checklist_list: ok({ runs }) }));
    await screen.findByText('MWST-Periode Q2/2026');
    // The given-up runs stand folded: open them.
    fireEvent.click(screen.getByRole('button', { name: new RegExp(de.checklists.group.abandoned.replace('({count})', '')) }));
    expect([...container.querySelectorAll('.chk-run')].map((r) => `${r.getAttribute('data-template')} ${r.getAttribute('data-status')}`)).toEqual(['vat_period open', 'month_close abandoned']);
  });

  it('the address of a month run leads to that month', async () => {
    let at = '';
    const Where = () => {
      const l = useLocation();
      at = `${l.pathname}${l.search}`;
      return null;
    };
    render(<TreeWith extra={<Where />} canned={{ checklist_get: ok({ ...RUN, templateId: 'month_close', periodLabel: '2026-11' }) }} />);
    await waitFor(() => expect(at).toBe('/abschluss?period=2026-11'));
  });

  it('giving a checklist up sits in the menu, and asks first', async () => {
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree({ checklist_get: ok(RUN), checklist_abandon: ok({}) }, { path: '/abschluss?run=r1', calls }));
    fireEvent.click(await screen.findByRole('button', { name: closingDe.closing.more.label }));
    fireEvent.click(await screen.findByRole('menuitem', { name: de.checklists.act.abandon }));
    expect(await screen.findByText(de.checklists.abandon.consequence)).toBeTruthy();
    expect(calls.some((c) => c.action === 'checklist_abandon')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: de.checklists.abandon.action }));
    await waitFor(() => expect(calls.find((c) => c.action === 'checklist_abandon')?.input).toMatchObject({ runId: 'r1' }));
  });
});

describe('Checklists list on the shared table', () => {
  it('sorts by period and filters by name', async () => {
    const open = (runId: string, periodLabel: string, periodStart: string) => ({ ...LIST.runs[0], runId, periodLabel, periodStart });
    const { container } = render(tree({ checklist_list: ok({ runs: [open('a', '2026-Q3', '2026-07-01'), open('b', '2026-Q2', '2026-04-01')] }) }));
    await screen.findByText('MWST-Periode Q3/2026');
    const names = () => [...container.querySelectorAll('.chk-run')].map((r) => r.textContent);
    expect(names()).toEqual(['MWST-Periode Q3/2026', 'MWST-Periode Q2/2026']);
    fireEvent.click(screen.getByRole('button', { name: de.checklists.column.period }));
    expect(names()).toEqual(['MWST-Periode Q2/2026', 'MWST-Periode Q3/2026']);
    fireEvent.click(screen.getByRole('button', { name: `Filter ${de.checklists.column.checklist}` }));
    fireEvent.change(within(screen.getByRole('group', { name: `Filter ${de.checklists.column.checklist}` })).getByRole('textbox'), { target: { value: 'Q3' } });
    await waitFor(() => expect(names()).toEqual(['MWST-Periode Q3/2026']));
  });
});
