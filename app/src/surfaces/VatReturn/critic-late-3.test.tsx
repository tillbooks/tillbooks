/**
 * Twenty-seventh look of the independent critic, 25.12.2026: the export and «Bezahlt?» held per period (rule 6 of
 * docs/planning/vat-late-answers-design.md). Invented data. The findings stand in docs/specs/critic/A05-vat-method-change-critic.md,
 * «Twenty-seventh look»; an open one is an `it.fails`.
 */
import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useNavigate } from 'react-router-dom';

import { useWorkspace, WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient, type RestResponse } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { VatReturn } from './VatReturn';

import periodsFixture from './vat-periods.fixture.json';
import returnFixture from './vat-return.fixture.json';
import settlementFixture from './vat-settlement.fixture.json';
import { companyProfile } from './steps.testkit';

type Input = Record<string, unknown>;
const MARK = 'Als eingereicht markieren';
const EXPORT_NAME = 'eCH-0217-Datei exportieren';
/** Once a file was made, the same act stands small beside the next one. */
const AGAIN_NAME = 'eCH-0217-Datei erneut exportieren';
const NOT_SAVED = 'Das wurde nicht gespeichert.';
const REFUSED = { ok: false, error: 'unexpected_error' };
const EXPORT = { ok: true, schema: { standard: 'eCH-0217', version: '2.0.0' }, filename: 'f.xml', contentType: 'application/xml', xml: '<x/>', byteLength: 4, transmits: false, taxCrossCheck: { recomputedTaxMinor: 1, engineTaxMinor: 1, differenceMinor: 0 } };

beforeEach(() => {
  vi.setSystemTime(new Date('2026-08-15T09:00:00.000Z'));
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:x' });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => {} });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(URL, 'createObjectURL');
  Reflect.deleteProperty(URL, 'revokeObjectURL');
});

let follow = (_: string) => {};
let company = (_: string) => {};
function Links() {
  const navigate = useNavigate();
  const { setWorkspaceId } = useWorkspace();
  follow = (label) => navigate(`/mwst?period=${label}`);
  company = setWorkspaceId;
  return null;
}
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 60))));
const go = async (label: string) => {
  await act(async () => follow(label));
  await settle();
};
const gate = () => {
  let open = () => {};
  const until = new Promise<void>((r) => (open = r));
  return { until, open: async () => { await act(async () => open()); await settle(); } };
};

interface Show {
  strict?: boolean;
  answer?: (action: string, input: Input) => unknown;
  hold?: (action: string, input: Input) => Promise<void> | undefined;
  period?: (label: string) => object;
}
/** `answer` is asked when the engine acts (after `hold`); undefined keeps the default. */
async function show({ answer, hold, period, strict = false }: Show = {}) {
  const seen: { action: string; input: Input }[] = [];
  const client = new TillClient(async (action, raw) => {
    const input = raw as Input;
    const at = (body: unknown): RestResponse => ({ status: (body as { ok?: boolean }).ok === false ? 409 : 200, body: body as RestResponse['body'] });
    seen.push({ action, input });
    await hold?.(action, input);
    const own = answer?.(action, input);
    if (own !== undefined) return at(own);
    const start = input.periodStart;
    if (action === 'vat_periods') {
      const all = JSON.parse(JSON.stringify(periodsFixture.periods).replaceAll('2026', String(input.year))) as { label: string }[];
      return at({ ...periodsFixture, year: input.year, periods: all.map((p) => ({ ...p, ...period?.(p.label) })) });
    }
    if (action === 'vat_return') return at({ ...returnFixture, periodStart: start, periodEnd: input.periodEnd, payableMinor: 22200, creditMinor: 0 });
    if (action === 'vat_period_checks') return at({ ok: true, periodStart: start, periodEnd: input.periodEnd, bookings: 9, withoutReceipt: { count: 0, entryIds: [] }, openBankLines: { count: 0 }, ziffern: {}, difference: null, drill: null });
    const reads: Input = { get_company_profile: companyProfile(), vat_settlement_preview: settlementFixture, vat_export_ech0217: EXPORT, vat_box_add: { ok: true, id: 'vatbox_1' } };
    return at(reads[action] ?? { ok: false, error: 'unknown_action' });
  });
  const prefs = new PrefsStore(null, null, { useCache: false });
  prefs.seed('vat.return_form_look', 'list');
  const page = (
    <TillClientProvider client={client}>
      <I18nProvider initialLocale="de-CH">
        <WorkspaceProvider initialId="ws_1">
          <PrefsProvider store={prefs}>
            <MemoryRouter initialEntries={['/mwst']}>
              <Links />
              <VatReturn />
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
  render(strict ? <StrictMode>{page}</StrictMode> : page);
  await screen.findByRole('rowheader', { name: '303' });
  await settle();
  return seen;
}
const text = () => document.body.textContent ?? '';
const count = (seen: { action: string }[], action: string) => seen.filter((s) => s.action === action).length;
const button = (name: string | RegExp) => screen.queryByRole('button', { name });
const click = async (name: string | RegExp) => userEvent.click(screen.getByRole('button', { name }));
const openMenu = () => click('Weitere Aktionen zur Abrechnung');
const enterFigure = async () => {
  await openMenu();
  await userEvent.click(screen.getByRole('menuitem', { name: 'Betrag eintragen' }));
  const dialog = within(screen.getByRole('dialog'));
  await userEvent.click(dialog.getByRole('combobox'));
  await userEvent.click(screen.getByRole('option', { name: /^900/ }));
  const [amount, note] = dialog.getAllByRole('textbox');
  await userEvent.type(amount!, '1500');
  await userEvent.type(note!, 'Kanton');
  await userEvent.click(dialog.getByRole('button', { name: 'Eintragen' }));
};
const OLDER = /^Ja, auch/;
const NO = 'already_marked';

/** Marks as the engine keeps them (src/core/vat/markPaid.ts): a marked period is refused, a marked older one keeps its word. */
function books({ asks = ['2026-Q1', '2026-Q2'] } = {}) {
  const marks = new Map<string, string>();
  const payment = (label: string) => ({
    asks: asks.includes(label) && !marks.has(label), canMark: asks.includes(label), marked: marks.has(label), statement: null,
    olderUnmarked: asks.filter((l) => l < label && !marks.has(l)), saidFor: [], restMinor: null,
  });
  return {
    marks,
    period: (label: string) => ({ filed: asks.includes(label), payment: payment(label) }),
    answer: (action: string, input: Input) => {
      if (action !== 'vat_mark_paid') return undefined;
      const label = String(input.period);
      if (typeof input.takeBack === 'string') {
        const gone = [...marks].filter(([, id]) => id === input.takeBack).map(([l]) => l);
        if (gone.length === 0) return { ok: false, error: 'already_taken_back' };
        for (const l of gone) marks.delete(l);
        return { ok: true, statementId: 'back', older: gone.filter((l) => l !== label) };
      }
      if (input.paid === false) return marks.delete(label) ? { ok: true, statementId: 'back', older: [] } : { ok: false, error: 'not_marked' };
      if (marks.has(label)) return { ok: false, error: NO };
      const also = ((input.older as string[] | undefined) ?? []).filter((l) => !marks.has(l));
      const id = `pm_${label}`;
      for (const l of [label, ...also]) marks.set(l, id);
      return { ok: true, statementId: id, older: also };
    },
  };
}

// --- «Bezahlt?» --------------------------------------------------------------------------------------------------
it.each([false, true])('an answer for older periods too holds them all, and its way back too (StrictMode %s)', async (strict) => {
  const b = books();
  let paid = gate();
  const seen = await show({ strict, ...b, hold: (action) => (action === 'vat_mark_paid' ? paid.until : undefined) });
  await click(OLDER);
  await go('2026-Q1');
  expect(button('Ja')).toBeDisabled();
  await go('2026-Q2');
  expect(button('Ja')).toBeDisabled();
  await paid.open();
  expect(b.marks.size).toBe(2);
  expect(button('Ja')).toBeNull();
  await go('2026-Q1');
  expect(button('Ja')).toBeNull();
  expect(text()).not.toContain(NOT_SAVED);
  expect(count(seen, 'vat_mark_paid')).toBe(1);
});

it('«Rückgängig» of an answer for two periods, on its way: neither can be answered until it is there, then both can', async () => {
  const b = books();
  let back: Promise<void> | undefined;
  const seen = await show({ ...b, hold: (action, input) => (action === 'vat_mark_paid' && input.takeBack !== undefined ? back : undefined) });
  const held = gate();
  back = held.until;
  await click(OLDER);
  await settle();
  await click(/Rückgängig/);
  await go('2026-Q1');
  // Still marked in the list; the menu's «Doch nicht bezahlt» sends nothing meanwhile.
  await openMenu();
  await userEvent.click(screen.getByRole('menuitem', { name: 'Doch nicht bezahlt' }));
  expect(count(seen, 'vat_mark_paid')).toBe(2);
  await held.open();
  expect(b.marks.size).toBe(0);
  expect(button('Ja')).toBeEnabled();
  await go('2026-Q2');
  expect(button('Ja')).toBeEnabled();
  expect(text()).not.toContain(NOT_SAVED);
});

it('the same period chosen again while an answer is on its way: it stays held, and its refusal is said', async () => {
  const paid = gate();
  await show({ ...books(), answer: (action) => (action === 'vat_mark_paid' ? REFUSED : undefined), hold: (action) => (action === 'vat_mark_paid' ? paid.until : undefined) });
  await click('Ja');
  await go('2026-Q2');
  expect(button('Ja')).toBeDisabled();
  await paid.open();
  expect(text()).toContain(NOT_SAVED);
  expect(button('Ja')).toBeEnabled();
  await go('2026-Q2');
  expect(text()).not.toContain(NOT_SAVED);
});

it.fails('M1: StrictMode keeps «nicht gespeichert» that came after the person went on', async () => {
  const paid = gate();
  await show({ strict: true, ...books(), answer: (action) => (action === 'vat_mark_paid' ? REFUSED : undefined), hold: (action) => (action === 'vat_mark_paid' ? paid.until : undefined) });
  await click('Ja');
  await go('2026-Q1');
  await paid.open();
  await go('2026-Q2');
  expect(text()).toContain(NOT_SAVED);
});

it.fails('M2: a period paid by a later answer does not keep «nicht gespeichert» of an earlier one', async () => {
  const b = books();
  const paid = gate();
  await show({
    ...b,
    answer: (action, input) => (action === 'vat_mark_paid' && input.period === '2026-Q1' ? REFUSED : b.answer(action, input)),
    hold: (action, input) => (action === 'vat_mark_paid' && input.period === '2026-Q1' ? paid.until : undefined),
  });
  await go('2026-Q1');
  await click('Ja');
  await go('2026-Q2');
  await paid.open();
  await click(OLDER);
  await settle();
  expect(b.marks.has('2026-Q1')).toBe(true);
  await go('2026-Q1');
  expect(text()).not.toContain(NOT_SAVED);
});

it.fails('M3: two answers on their way over one period: the first to end does not free it for the other', async () => {
  const b = books();
  const first = gate();
  const second = gate();
  let refuse = true;
  const seen = await show({
    ...b,
    answer: (action, input) => (action === 'vat_mark_paid' && input.period === '2026-Q1' && refuse ? REFUSED : b.answer(action, input)),
    hold: (action, input) => (action === 'vat_mark_paid' ? (input.period === '2026-Q1' ? first.until : second.until) : undefined),
  });
  await go('2026-Q1');
  await click('Ja');
  await go('2026-Q2');
  await click(OLDER);
  await first.open();
  refuse = false;
  await go('2026-Q1');
  expect(button('Ja')).toBeDisabled();
  await second.open();
  expect(count(seen, 'vat_mark_paid')).toBe(2);
});

// --- the export --------------------------------------------------------------------------------------------------
it.each([false, true])('another company: its period of the same name takes neither the export nor an answer on its way (StrictMode %s)', async (strict) => {
  const file = gate();
  const paid = gate();
  await show({
    strict,
    ...books(),
    answer: (action) => (action === 'vat_mark_paid' ? REFUSED : action === 'vat_export_ech0217' ? { ok: false, error: 'missing_uid' } : undefined),
    hold: (action, input) => (input.workspaceId !== 'ws_1' ? undefined : action === 'vat_mark_paid' ? paid.until : action === 'vat_export_ech0217' ? file.until : undefined),
  });
  await click('Ja');
  await click(EXPORT_NAME);
  await act(async () => company('ws_2'));
  await settle();
  expect(button('Ja')).toBeEnabled();
  expect(button(EXPORT_NAME)).toBeEnabled();
  await file.open();
  await paid.open();
  expect(button('Ja')).toBeEnabled();
  expect(button(EXPORT_NAME)).toBeEnabled();
  expect(document.querySelector('.vr-export-refusal')).toBeNull();
  expect(text()).not.toContain(NOT_SAVED);
});

it.each(['2026-Q1', '2025-Q3', '2026-Q2'])('an export that ends well after %s was chosen counts for its own period only', async (via) => {
  const file = gate();
  const seen = await show({ hold: (action) => (action === 'vat_export_ech0217' ? file.until : undefined) });
  await click(EXPORT_NAME);
  await go(via);
  await file.open();
  expect(button(MARK) !== null).toBe(via === '2026-Q2');
  expect(button(via === '2026-Q2' ? AGAIN_NAME : EXPORT_NAME)).toBeEnabled();
  await go('2026-Q2');
  expect(button(MARK)).not.toBeNull();
  expect(count(seen, 'vat_export_ech0217')).toBe(1);
});

it('a refusal of the export stands over a figure that lands meanwhile, and a new run takes it away', async () => {
  const add = gate();
  const file = gate();
  let refuse = true;
  await show({
    period: () => ({ boxes: ['900'] }),
    hold: (action) => (action === 'vat_box_add' ? add.until : action === 'vat_export_ech0217' && refuse ? file.until : undefined),
    answer: (action) => (action === 'vat_export_ech0217' && refuse ? { ok: false, error: 'missing_uid' } : undefined),
  });
  await enterFigure();
  await go('2026-Q1');
  await go('2026-Q2');
  await click(EXPORT_NAME);
  await add.open();
  await file.open();
  expect(document.querySelector('.vr-export-refusal')).not.toBeNull();
  refuse = false;
  await click(EXPORT_NAME);
  await settle();
  expect(document.querySelector('.vr-export-refusal')).toBeNull();
  // The run of before does not taint this one.
  expect(button(MARK)).not.toBeNull();
});

it('a second export on its way forgets the first: the header waits for its answer', async () => {
  const file = gate();
  let runs = 0;
  await show({ hold: (action) => (action === 'vat_export_ech0217' && (runs += 1) > 1 ? file.until : undefined) });
  await click(EXPORT_NAME);
  await settle();
  expect(button(MARK)).not.toBeNull();
  await click(AGAIN_NAME);
  expect(button(MARK)).toBeNull();
  await file.open();
  expect(button(MARK)).not.toBeNull();
});

/**
 * The checklist run as the engine keeps it (src/core/checklists/runs.ts, run against the built engine): the reconciliation was reviewed for the
 * figures of before, so once a figure lands the export's row is refused `prerequisite_open`, and one bound earlier reads open.
 */
function checklist() {
  const s = { figure: 'before', done: null as string | null };
  return {
    s,
    answer: (action: string, input: Input) => {
      if (action === 'vat_box_add') s.figure = 'after';
      if (action === 'checklist_list') return { ok: true, runs: [{ runId: 'run_q2', periodStart: '2026-04-01', status: 'open' }] };
      if (action === 'checklist_item_complete') return s.figure === 'before' ? (s.done = s.figure) && { ok: true } : { ok: false, error: 'prerequisite_open' };
      if (action === 'checklist_get' && input.runId === 'run_q2') {
        const live = s.done !== null && s.done === s.figure;
        return { ok: true, items: [{ itemId: 'ech0217_exported', status: live ? 'done' : 'open', completedAt: live ? '2026-08-15T09:00:00.000Z' : null, signoff: null }] };
      }
      return undefined;
    },
  };
}
it('with a checklist: a figure that lands after the export takes the journey back', async () => {
  const add = gate();
  await show({ ...checklist(), period: () => ({ boxes: ['900'] }), hold: (action) => (action === 'vat_box_add' ? add.until : undefined) });
  await enterFigure();
  await go('2026-Q1');
  await go('2026-Q2');
  await click(EXPORT_NAME);
  await settle();
  expect(button(MARK)).not.toBeNull();
  await add.open();
  expect(button(MARK)).toBeNull();
});

it.each(['before', 'after'])('with a checklist, a file made before a figure that landed %s its answer does not count as exported', async (when) => {
  const add = gate();
  const file = gate();
  const list = checklist();
  let inFile = '';
  await show({
    period: () => ({ boxes: ['900'] }),
    hold: (action) => {
      if (action === 'vat_export_ech0217') inFile = list.s.figure;
      // The engine writes at once, only the answer is slow.
      if (action === 'vat_box_add') list.s.figure = 'after';
      return action === 'vat_box_add' ? add.until : action === 'vat_export_ech0217' ? file.until : undefined;
    },
    answer: list.answer,
  });
  await click(EXPORT_NAME);
  await enterFigure();
  await (when === 'before' ? add : file).open();
  await (when === 'before' ? file : add).open();
  expect(inFile).toBe('before');
  expect(list.s.figure).toBe('after');
  expect(button(EXPORT_NAME)).toBeEnabled();
  expect(button(MARK)).toBeNull();
});
