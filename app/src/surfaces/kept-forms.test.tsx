import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { Component, type ReactElement, type ReactNode } from 'react';
import { MemoryRouter, Route, Routes, type RouteObject } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import { WorkspaceProvider } from '../app/workspace';
import { routes } from '../app/router';
import { I18nProvider } from '../i18n';
import { TillClientProvider } from '../lib/client-context';
import { TillClient } from '../lib/client';
import { kept } from '../lib/keptEntry';
import { keptName, writeKept } from '../lib/keptStore';
import { PrefsProvider, PrefsStore } from '../lib/prefs';
import type * as Kept from '../lib/useKeptForm';

const seen = vi.hoisted(() => ({ names: new Map<object, string>(), starts: new Map<string, Record<string, unknown>>() }));
vi.mock('../lib/useKeptForm', async (original) => {
  const real = await original<typeof Kept>();
  const marked = new WeakMap<object, Kept.KeptForm>();
  const useKeptForm: typeof real.useKeptForm = (workspaceId, form, options) => {
    const made = real.useKeptForm(workspaceId, form, options);
    seen.names.set(made.entry, form);
    const known = marked.get(made) ?? { ...made, mark: { 'data-kept': made.mark['data-kept'] === undefined ? undefined : form } as never };
    marked.set(made, known);
    return known;
  };
  const useKept: typeof real.useKept = (form, name, initial, options) => {
    const of = seen.names.get(form.entry) ?? '?';
    const start = seen.starts.get(of) ?? {};
    if (!(name in start)) start[name] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
    seen.starts.set(of, start);
    return real.useKept(form, name, initial, options);
  };
  return { ...real, useKeptForm, useKept, useKeptDay: (f: Kept.KeptForm, n: string, t: string) => useKept(f, n, t, { beside: 'anew' }) };
});

const sources = import.meta.glob<string>('./**/*.tsx', { query: '?raw', import: 'default', eager: true });
const router = Object.values(import.meta.glob<string>('../app/router.tsx', { query: '?raw', import: 'default', eager: true }))[0] ?? '';
const FORMS = new Map(
  Object.entries(sources)
    .filter(([file]) => !file.includes('.test.'))
    .flatMap(([file, code]) => [...code.matchAll(/useKeptForm\(\s*workspaceId,[^;]*?['`](\w+(?:\.\w+)+)/g)].map((m) => [m[1] ?? '', file] as const)),
);
const dirOf = (file: string): string => file.split('/')[1] ?? '';
/** The addresses of a file: its own surface's, then those of a surface that shows it in a tab. */
const pathsOf = (file: string): string[] => {
  const dir = dirOf(file);
  const hosts = Object.entries(sources).filter(([f, code]) => !f.includes('.test.') && new RegExp(`from '(?:\\.\\./)+${dir}(?:/\\w+)?'`).test(code)).map(([f]) => dirOf(f));
  return [...new Set([dir, ...hosts])].flatMap((d) => {
    const names = [...router.matchAll(/import (?:\{ )?(\w+)(?: \})? from '\.\.\/surfaces\/([\w/]+)'/g)].filter((m) => m[2]?.split('/')[0] === d).map((m) => m[1]);
    return [...router.matchAll(/'(\/[\w/-]*)': <(\w+)/g)].filter((m) => names.includes(m[2])).map((m) => m[1] ?? '');
  });
};
const surfaces = (routes.find((r) => r.path === '/')?.children ?? []) as RouteObject[];
const elementOf = (path: string): ReactElement => {
  const page = surfaces.find((r) => `/${(r.path ?? '').replace(/\/\*$/, '')}` === path)?.element as ReactElement<{ children: ReactElement }>;
  return page.props.children;
};

/** Every list the pages read holds one other row: whatever was chosen has left it. */
const ROW = { id: 'other', name: 'Andere', number: '9999', code: 'ANDERE', label: 'Andere', active: true, isActive: true, status: 'sent', depreciationMethod: 'linear', supplierContactId: 'other', currency: 'CHF', direction: 'in' };
const LISTS = {
  contacts: [ROW], items: [ROW], locations: [ROW], reasons: [ROW], accounts: [{ ...ROW, type: 'expense' }], taxCodes: [{ ...ROW, kind: 'input', rateBp: 810 }], costCenters: [ROW], warehouses: [ROW], categories: [ROW], pos: [ROW],
  reasonCodes: [], registers: [ROW], register: ROW, assets: [], members: [], projects: [], employees: [], rules: [], runs: [], catalogue: { events: [], actions: [], ops: [] }, schedules: [], savedViews: [], environments: [], deals: [], entries: [], rows: [], candidates: [],
  openItemCount: 0, registered: true, method: 'effektiv', timing: 'soll', saldoRates: [], generations: [], elections: [], columns: [], closedDays: [], plan: { name: '', policy: '', includes: [], excludes: [], steps: [] },
};
/** Answers that are more than a list, and two reads whose `items` are something else than articles. */
const OWN: Record<string, object> = { journal_summary: { items: [], itemCount: 0, days: [] }, list_journal: { items: [] }, create_document_template: { template: { templateId: 'other' } }, preview_document_template: { pdf: { base64: '' }, sample: true, locale: 'de-CH' }, preview_payment: { direction: 'incoming', date: '2031-01-01', currency: 'CHF', amountMinor: 1, bankAccount: ROW, counterparty: null, reference: { kind: 'none', value: null }, allocatedMinor: 0, onAccountMinor: 0, remainderMinor: 0, baseAmountMinor: 1, rows: [], legs: [], istVat: null, fx: null, writeOffThresholdMinor: 0, balanced: true, error: null } };
type Call = { action: string; input: Record<string, unknown> };
interface Way { path: string; button: string | null }

const calls: Call[] = [];
/** A new offer opens on its page; the kept form of an offer is the classic one, for the person who chose it. */
const prefs = new PrefsStore(null, null, { useCache: false });
prefs.seed('documents.editor_layout', 'classic');
async function open({ path, button }: Way, form: string, failing: ReadonlySet<string>): Promise<boolean> {
  cleanup();
  kept.anew();
  calls.length = 0;
  const client = new TillClient(async (action, input) => {
    calls.push({ action, input: input ?? {} });
    return failing.has(action) ? { status: 500, body: { ok: false as const, error: 'internal' } } : { status: 200, body: { ok: true as const, ...LISTS, ...OWN[action] } };
  });
  render(
    <I18nProvider>
      <TillClientProvider client={client}>
        <WorkspaceProvider initialId="ws_1">
          <PrefsProvider store={prefs}>
            <MemoryRouter initialEntries={[path]}>
              <Broken>
                <Routes>
                  <Route path={`${path}/*`} element={elementOf(path)} />
                  <Route path="*" element={null} />
                </Routes>
              </Broken>
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </TillClientProvider>
    </I18nProvider>,
  );
  await settle();
  if (button !== null) {
    const there = buttons().find((b) => words(b) === button);
    if (there === undefined) return false;
    fireEvent.click(there);
    await settle();
  }
  return formOf(form) !== null;
}
class Broken extends Component<{ children: ReactNode }, { broken: boolean }> {
  override state = { broken: false };
  static getDerivedStateFromError = () => ({ broken: true });
  override render = () => (this.state.broken ? null : this.props.children);
}
/** Until no read has gone out for three turns. */
const settle = () =>
  act(async () => {
    for (let quiet = 0, last = -1; quiet < 3; quiet = calls.length === last ? quiet + 1 : 0) {
      last = calls.length;
      await new Promise((r) => setTimeout(r, 0));
    }
  });
const buttons = () => [...document.querySelectorAll('button')];
const words = (b: HTMLElement) => b.textContent || b.getAttribute('aria-label') || '';
const formOf = (form: string) => document.querySelector<HTMLElement>(`[data-kept^="${form}"]`);

/** The first button of the first address that opens the form; null: it stands open. */
async function wayTo(file: string, form: string): Promise<Way | null> {
  for (const path of pathsOf(file)) {
    if (await open({ path, button: null }, form, new Set())) return { path, button: null };
    for (const button of new Set(buttons().map(words))) if (await open({ path, button }, form, new Set())) return { path, button };
  }
  return null;
}

type Leaf = { at: (string | number)[]; start: unknown };
const ISO = /^\d{4}-\d\d-\d\d$/;
/** Every empty place of a form's start values, its days and its numbers. */
function leaves(start: unknown, at: (string | number)[] = []): Leaf[] {
  if (start === '' || start === null || (typeof start === 'string' && (ISO.test(start) || /^\d+$/.test(start)))) return [{ at, start }];
  if (typeof start !== 'object') return [];
  if ('id' in start && 'label' in start) return [{ at, start }];
  return Object.entries(start).flatMap(([k, v]) => leaves(v, [...at, Array.isArray(start) ? Number(k) : k]));
}
/** Its ticks, and the places that start with a word. */
function picks(start: unknown, at: (string | number)[] = []): Leaf[] {
  if (at.at(-1) === 'key') return [];
  if (typeof start === 'boolean' || (typeof start === 'string' && start !== '' && !/^\d/.test(start))) return [{ at, start }];
  if (start === null || typeof start !== 'object' || ('id' in start && 'label' in start)) return [];
  return Object.entries(start).flatMap(([k, v]) => picks(v, [...at, Array.isArray(start) ? Number(k) : k]));
}
const put = (into: unknown, [first, ...rest]: (string | number)[], value: unknown): unknown => {
  if (first === undefined) return value;
  if (Array.isArray(into)) return into.map((v, i) => (i === first ? put(v, rest, value) : v));
  return { ...(into as object), [first]: put((into as Record<string, unknown>)[first], rest, value) };
};
const isChoice = (v: unknown): v is { id: string; label: string } => v !== null && typeof v === 'object' && 'id' in v;
type Held = { held: unknown; reads: string };
const two = (n: number) => String(n).padStart(2, '0');
/** A number no other field holds, small where the field names a share or a count of days. */
const numberOf = ({ at }: Leaf, n: number): string => {
  const name = String(at.at(-1));
  return /days|terms/i.test(name) ? `${301 + n}` : /^rate$|pct$|percent/i.test(name) ? `50.${two(n + 1)}` : `${7001 + n}`;
};
/** One way to fill a place per kind of field; null: this place holds no such thing. */
const as = {
  number: (leaf: Leaf, n: number): Held | null => { const reads = numberOf(leaf, n); return { held: isChoice(leaf.start) ? { id: reads, label: reads } : reads, reads }; },
  day: (_: Leaf, n: number): Held | null => { const [d, m] = [two((n % 28) + 1), two(1 + Math.floor(n / 28))]; return { held: `2031-${m}-${d}`, reads: `${d}.${m}.2031` }; },
  choice: ({ start }: Leaf, n: number): Held | null => (start === null ? { held: { id: `${7001 + n}`, label: `${7001 + n}` }, reads: `${7001 + n}` } : null),
  time: (_: Leaf, n: number): Held | null => ({ held: `07:${two(n + 1)}`, reads: `07:${two(n + 1)}` }),
  moment: (_: Leaf, n: number): Held | null => ({ held: `2031-03-04T07:${two(n + 1)}`, reads: `2031-03-04T07:${two(n + 1)}` }),
};
type Kind = keyof typeof as;

/** The lines of a form that starts without any and saves nothing without one. */
const LINES: Record<string, Record<string, unknown>> = {
  'landedCosts.new': { formLines: [{ id: 'line', grNumber: 'GR-1', receivedAt: '2031-01-01', supplierName: null, itemId: 'other', itemName: 'Andere', qty: 1, valueMinor: 100, heldBy: null }] },
};

function hold(form: string, filled: [Leaf, Held][]) {
  let fields: Record<string, unknown> = { ...LINES[form] };
  const starts = seen.starts.get(form) ?? {};
  for (const [leaf, { held }] of filled) {
    const name = String(leaf.at[0]);
    if (!(name in fields)) fields = { ...fields, [name]: starts[name] };
    fields = put(fields, leaf.at, held) as Record<string, unknown>;
  }
  window.localStorage.clear();
  window.sessionStorage.clear();
  writeKept(keptName('user_test', 'ws_1', form), { v: 2, key: KEY, fields, beside: {}, sent: null, state: 'typing', saves: 0 }, 'browser');
}
const KEY = '00000000-aaaa-bbbb-cccc-000000000000';
const inSight = (el: Element) => { for (let up: Element | null = el; up !== null; up = up.parentElement) if (up instanceof HTMLDetailsElement && !up.open) return false; return true; };
const shown = (): string =>
  [...document.querySelectorAll('input, textarea, [data-kept], [role=dialog]')]
    .filter(inSight)
    .map((el) => (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? `${el.value}\n${el.placeholder}` : el.textContent))
    .join('\n');

/** The same with every tick and pressed button: two states that read alike are told apart. */
const seenNow = (): string => `${shown()}\n${[...document.querySelectorAll('input[type="checkbox"], input[type="radio"], [aria-checked], [aria-pressed], [aria-selected], [aria-expanded]')].map((el) => (el instanceof HTMLInputElement ? el.checked : ['checked', 'pressed', 'selected', 'expanded'].map((a) => el.getAttribute(`aria-${a}`)).join())).join(' ')}`;

const GONE = /^(Artikel )?nicht in der Liste$/i;
/** How many places say that their choice has left the list. */
const goneShown = (): number => [...document.querySelectorAll('input, span, button, p')].filter((el) => inSight(el) && GONE.test((el instanceof HTMLInputElement ? el.placeholder : el.childElementCount === 0 ? el.textContent : '') ?? '')).length;
/** Empties every text field once, as somebody does who types it again, and names those that do not wait for it. */
const emptied = (form: string): string[] => {
  const root = formOf(form)?.closest('[role=dialog], form') ?? formOf(form);
  const gone: string[] = [];
  for (const el of root?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input:not([type="checkbox"], [type="radio"], [type="file"]), textarea') ?? []) {
    const was = el.value;
    if (was === '' || el.disabled || el.readOnly || !el.isConnected) continue;
    const name = el.getAttribute('aria-label') ?? el.closest('label')?.textContent ?? el.id;
    fireEvent.change(el, { target: { value: '' } });
    if (el.isConnected) fireEvent.change(el, { target: { value: was } });
    else gone.push(name);
  }
  return gone;
};
/** The buttons of the form, its drawer's foot included; a question over the form comes first, and a drawer that asks once more keeps its buttons. */
const place = (form: string) => [...((document.querySelector('[role=alertdialog]') ?? formOf(form)?.closest('[role=dialog], form') ?? formOf(form) ?? document.querySelector('[role=dialog]'))?.querySelectorAll('button') ?? [])];
/** A form shows a time of the person's clock and sends the moment in UTC: beside each moment stands what the form showed, in every time zone. */
const withLocalTimes = (out: string): string => out.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, (at) => {
  const d = new Date(at);
  return `${at} ${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
});
/** Presses what saves, and answers with what went out under the entry's key; null: the form refuses. */
async function send(form: string): Promise<string | null> {
  const rank = (b: HTMLButtonElement) => (b.type === 'submit' ? 0 : b.className.includes('primary') ? 1 : b.closest('.drawer-foot, .modal-foot') !== null ? 2 : 3);
  const pressed = new Set(['false Abbrechen', 'true Abbrechen']);
  for (;;) {
    const next = place(form).filter((b) => !b.disabled && rank(b) < 3 && !pressed.has(`${b.closest('[role=alertdialog]') !== null} ${words(b)}`)).reverse().sort((x, y) => rank(x) - rank(y))[0];
    if (next === undefined) return null;
    pressed.add(`${next.closest('[role=alertdialog]') !== null} ${words(next)}`);
    // As the button would, but past the browser's own check of an e-mail or a number: what TILL sends counts here.
    if (next.type === 'submit' && next.form !== null) fireEvent.submit(next.form);
    else fireEvent.click(next);
    await settle();
    const out = calls.find((c) => String(c.input.idempotencyKey).startsWith(KEY));
    if (out !== undefined) return withLocalTimes(JSON.stringify(out.input));
  }
}

/** Forms no address and button opens, each with the test that holds it to the same rule. */
const OWN_TEST: Record<string, string> = {
  // Quantities per line of one agreement, under its row: `Purchasing/PurchasingPicks.engine.test.tsx`, «goes out as it is shown».
  'purchasing.callOff': 'a kept quantity goes out as it is shown',
  // Nothing of it is kept (`on: false`, it only asks for a bill's own fields) and a setting opens it: `CreditorPayments/WithoutBillForm.test.tsx`.
  'creditorPayments.withoutBill': 'offers debts and deposits, never the company money, Kreditoren or income, and books what was typed',
  // No button saves it (S23): it is written down when a field is left and the verb has what it needs. `StockRepeats/StockRepeats.test.tsx`.
  'stockRepeats.new': 'a kept new repeat is found again and goes out as it is shown, under the key it was kept with',
};
/** Places a person never fills: ids TILL writes into a draft that is not kept (an order being changed, a call-off, a request being changed). */
const NOT_TYPED: Record<string, readonly string[]> = { 'purchasing.new': ['draft.poId', 'draft.blanketId'], 'requisitions.new': ['draft.id'] };
/** Choices whose value is a word of its own (a code, a currency, a reason as it was written, a name somebody typed): they show it. */
const OWN_WORD = /currency|taxCode|^reason$|assignee|recurrenceRule/i;
/** Forms that send nothing while a choice has left its list, or its list was not read: what they hold cannot go out unseen. */
const REFUSES: readonly string[] = [
  // Buchen waits for two accounts of the chart and the engine's answer.
  'journal.new lost', 'journal.new unread',
  // A payment names an account: with none read the page says that one is missing.
  'payments.new unread',
  // A project names a customer: with no contacts read, Speichern stands still.
  'projects.new unread',
  // A VAT code reads the codes there are when it is saved, so none is overwritten unseen: with none read nothing is saved.
  'vat.code.new unread',
];
/** For each word a form starts with, another one it can hold. */
const OTHER: Record<string, string> = {
  CHF: 'EUR', expense: 'income', customer: 'vendor', company: 'person', days: 'month_end_days', full: 'cycle', fixed: 'per_contact_lang', 'de-CH': 'en', synthetic: 'live', local: 'served', straight_line: 'declining_balance', owned: 'leased', satz: 'grid', in: 'out', freight: 'duty',
  incoming: 'outgoing', guthaben: 'anzahlung', other: '7999', hourly: 'fixed', client: 'internal', order: 'blanket', own: 'customer', shrinkage: 'damage', monthly: 'yearly', normal: 'high', output: 'input', '{}': '{"a":1}',
};
/** Places a form shows and does not send, each with its reason. */
const NOT_SENT: Record<string, readonly string[]> = {};
/** Marks that a value the form shows was typed there and not proposed (D02 section 7e): the value stands in its field, and by design the page says nothing more. */
const TYPED_MARKS: Record<string, readonly string[]> = { 'purchasing.new': ['draft.lines.0.priceTyped'] };
/** Places a form does not show with these start values, in both cases or in the one named: each belongs to another choice in the form, and does not go out. */
const NOT_SHOWN: Record<string, readonly string[]> = {
  // The degressive rate, the total output and the unit belong to a method, the lease to a leased asset.
  'assets.asset.new': ['draft.decliningRatePct', 'draft.leaseEndDate', 'draft.leaseRemainingMajor', 'draft.totalUnits', 'draft.unitName'],
  'assets.category.new': ['draft.decliningRatePct'],
  // The file's rate, typed over only with a foreign currency.
  // What the vendor's currency was when it was shown: it counts for that vendor alone.
  'bills.new': ['fxRate', 'rateTyped', 'shownCurrency'],
  // The company of a person: the form starts as a company. The template of every new customer and the rule it brings are the
  // settings' word, read anew each time the form opens (Contacts.templates.test.tsx); that the person chose another one goes out
  // as `templateId` alone.
  'contacts.new': ['chosenTemplate', 'companyContactId', 'templateId'],
  // The grid belongs to the other face; the code, its day and the partner to an account that asks for them; the receipt is read first. The Vorlage that left the list stands in place of both faces.
  'journal.new': [
    'beleg', 'face', 'partner', 'satz.costCenterOpen', 'satz.statesSupplyDate', 'satz.supplyDate', 'satz.taxCode',
    ...[0, 1].flatMap((n) => ['account', 'costCenter', 'credit', 'debit', 'partner', 'supplyDate', 'statesSupplyDate', 'taxCode', 'verbatim'].map((f) => `lines.${n}.${f}`)),
  ],
  // With no account read there is no picker, and the page says that one is missing; the parked amount shows by itself.
  // The reason for a payment that looks typed twice stands there, and goes out, only when TILL asked for it.
  'payments.new': ['duplicateReason', 'showOnAccount', 'unread: chosenAccountId'],
  // The share belongs to the import tax, the rate to a foreign currency.
  'landedCosts.new': ['formCosts.0.deductiblePercent', 'formRate'],
  // The day the customer asked for belongs to the setting that keeps it: without it the field is not there and does not go out.
  'orders.new': ['header.wantedOn'],
  // The rate belongs to a foreign currency, the fee to a fixed price; with no customer read there is none to pick.
  'projects.new': ['fixedFee', 'fxRate', 'unread: contactId'],
  // Term, delivery address and the agreement line belong to an agreement and a direct delivery; `statedPer` is the price unit shown beside the price, asked with the proposal; `derivedOn` and `suggested*` are what TILL proposed, kept to tell it from what was typed.
  'purchasing.new': ['draft.deliverToContactId', 'draft.derivedOn', 'draft.lines.0.blanketLineId', 'draft.lines.0.statedPer', 'draft.lines.0.suggestedCurrency', 'draft.lines.0.suggestedFactor', 'draft.lines.0.suggestedMissing', 'draft.lines.0.suggestedSource', 'draft.lines.0.suggestedUnit', 'draft.validFrom', 'draft.validTo'],
  // Only a series that exists changes from a day on, and only its stored lines have an id; the days belong to a rhythm of its own. Sending by itself belongs to a series that issues by itself.
  'recurring.new': ['value.autoSend', 'value.customDays', 'value.effectiveFrom', 'value.lines.0.lineId'],
};

/**
 * D239 «kept entries»: what goes out equals what is shown. The forms are read from the code, so a new one is judged
 * without being listed. Every empty place of a form is filled, the form is opened again over lists that lost the
 * choice (`lost`) or could not be read (`unread`), and saved: no value may go out that the form does not show, and a
 * choice without its option says so.
 */
describe('every kept form sends what it shows', () => {
  it('reads the forms from the code', () => expect(FORMS.size).toBeGreaterThan(20));

  it.each([...FORMS].filter(([form]) => !(form in OWN_TEST)))('%s', async (form, file) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const way = await wayTo(file, form);
    if (way === null) throw new Error(`no address and button opens ${form}`);
    const reads = [...new Set(calls.map((c) => c.action))];
    const name = formOf(form)?.getAttribute('data-kept') ?? form;
    const all = leaves(seen.starts.get(name)).filter((l) => !(NOT_TYPED[form] ?? []).includes(l.at.join('.')));
    expect(all.length).toBeGreaterThan(0);
    const failing = new Set<string>();
    const wrong: string[] = [];
    const refuses: string[] = [];
    const hidden = { lost: [] as string[], unread: [] as string[] };
    type Filled = [Leaf, Held & { gone?: true }];
    for (const variant of ['lost', 'unread'] as const) {
      // Every read fails with which the form still opens.
      if (variant === 'unread') for (const read of reads) { failing.add(read); hold(name, []); if (!(await open(way, name, failing))) failing.delete(read); }
      const found = new Map<Leaf, Filled[1]>();
      const look = async (some: Leaf[], kind: Kind, alone: boolean) => {
        const now = some.flatMap((l): Filled[] => { const h = as[kind](l, all.indexOf(l)); return h === null ? [] : [[l, h]]; });
        hold(name, now);
        if (now.length === 0 || !(await open(way, name, failing))) return;
        const text = shown();
        for (const [l, h] of now) if (text.includes(h.reads)) found.set(l, h);
        else if (alone && goneShown() > 0) found.set(l, { ...h, gone: true });
      };
      const left = () => all.filter((l) => !found.has(l));
      for (const kind of ['number', 'day'] as const) await look(left(), kind, false);
      for (const l of left()) for (const kind of Object.keys(as) as Kind[]) if (!found.has(l)) await look([l], kind, true);

      const judge = async (filled: Filled[]) => {
        hold(name, filled);
        if (!(await open(way, name, failing))) return void wrong.push(`${variant}: does not open with ${filled.at(-1)?.[0].at.join('.')}`);
        const text = shown();
        const gone = goneShown();
        const triggers = [...document.querySelectorAll('.select-trigger')].map((b) => b.textContent ?? '');
        for (const [l, h] of filled) if (!isChoice(h.held) && !OWN_WORD.test(String(l.at.at(-1))) && triggers.some((b) => b.includes(h.reads))) wrong.push(`${variant}: ${l.at.join('.')} reads as its id`);
        const out = await send(name);
        if (out === null) return void refuses.push(variant);
        const went = filled.filter(([, { held }]) => { const id = isChoice(held) ? held.id : String(held); return out.includes(id) || out.includes(id.replace('.', '')); });
        for (const [l, h] of went) if (h.gone !== true && !text.includes(h.reads)) wrong.push(`${variant}: ${l.at.join('.')} goes out unseen`);
        const kept = filled.filter((f) => !went.includes(f) && f[1].gone !== true && text.includes(f[1].reads)).map(([l]) => l.at.join('.'));
        for (const l of kept) if (!(NOT_SENT[form] ?? []).includes(l)) wrong.push(`${variant}: ${l} stands there and does not go out`);
        if (went.filter(([, h]) => h.gone === true).length > gone) wrong.push(`${variant}: ${went.length} choices went out, ${gone} say that they left the list`);
      };
      hold(name, [...found]);
      if (await open(way, name, failing)) wrong.push(...emptied(name).map((f) => `${variant}: ${f} is gone while it is typed again`));
      await judge([...found]);
      const state = async (filled: Filled[]) => { hold(name, filled); if (!(await open(way, name, failing))) return null; const looks = seenNow(); return { looks, out: await send(name) }; };
      const plain = await state([...found]);
      for (const l of picks(seen.starts.get(name))) {
        const place = l.at.join('.');
        const other = typeof l.start === 'boolean' ? !l.start : OTHER[String(l.start)];
        if (other === undefined) { wrong.push(`${place}: name another word than «${String(l.start)}»`); continue; }
        const turned = await state([...found, [l, { held: other, reads: '' }]]);
        if (plain === null || turned === null) wrong.push(`${variant}: does not open with ${place}`);
        else if (plain.out !== null && turned.out !== null && plain.out !== turned.out && plain.looks === turned.looks && !(TYPED_MARKS[form] ?? []).includes(place)) wrong.push(`${variant}: ${place} goes out unseen`);
        else if (plain.out !== null && turned.out === plain.out && plain.looks !== turned.looks && !(NOT_SENT[form] ?? []).includes(place)) wrong.push(`${variant}: ${place} stands there and does not go out`);
        else if (plain.out === turned.out && plain.looks === turned.looks) hidden[variant].push(place);
      }
      for (const l of left()) hidden[variant].push(l.at.join('.'));
      for (const l of left()) for (const kind of ['number', 'day'] as const) await judge([...found, [l, as[kind](l, all.indexOf(l)) as Held]]);
    }
    expect(wrong).toEqual([]);
    const both = hidden.lost.filter((l) => hidden.unread.includes(l));
    const one = (['lost', 'unread'] as const).flatMap((v) => hidden[v].filter((l) => !both.includes(l)).map((l) => `${v}: ${l}`));
    expect([...both, ...one].sort()).toEqual([...(NOT_SHOWN[form] ?? [])].sort());
    expect([...new Set(refuses)].map((v) => `${form} ${v}`)).toEqual(REFUSES.filter((r) => r.startsWith(`${form} `)));
  }, 60_000);
});
