/**
 * Geplante Anschaffungen on the page Anlagen (H01 US-H01.29, the owner's pick of 26.12.2026): what is written, when, and
 * what stays when the book does not answer. The invented engine below keeps plans and answers figures of its own, so a
 * figure on the screen that is not the book's would show. Synthetic data only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../../i18n';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { useState } from 'react';
import { useUndoToast } from '../../components/UndoToast';
import { usePlanVoice } from './usePlanDesk';
import { planDeskOf } from './planDeskStore';
import { AssetPlans, type PlanView } from './AssetPlans';
import { addMonths, laterDay, movedBy, parsePlan, parseYear, type Plan } from './assetPlans';

const TODAY = '2026-12-26';
type Raw = Record<string, unknown>;
interface Book {
  plans: Raw[];
  writes: Raw[];
  /** One entry per write, taken in order: null answers as usual. */
  answers: (Err | 'lost' | 'dark' | null)[];
  /** Holds the answers of the writes back until it ends. */
  hold?: Promise<void>;
  /** The list does not answer. */
  noList?: boolean;
  /** How often the year was read. */
  years?: number;
  /** The day of the book, when it is another one. */
  today?: string;
  /** Set, every write waits here until the test lets it answer. */
  waiting?: (() => void)[];
}
type Err = { ok: false; error: string };
/** The call never reached the book; `'lost'` is one it carried out whose answer did
 * not come back; after `'dark'` the list does not answer either, until `noList` is taken away. */
const NOT_THERE: Err = { ok: false, error: 'transport_error' };

const plan = (id: string, name: string, plannedOn: string, costRappen: number, more: Raw = {}): Raw => ({
  id, name, categoryId: 'cat_mf', categoryName: 'Motorfahrzeuge', plannedOn, payOn: plannedOn, ownPayOn: null, costRappen, taxCode: 'VST-I', payRappen: costRappen + 777,
  ownUsefulLifeMonths: null, ownResidualRappen: null, usefulLifeMonths: 60, residualValueRappen: 0,
  depreciation: { firstRappen: 12_345, years: [{ year: Number(plannedOn.slice(0, 4)), months: 7, amountRappen: 86_415 }, { year: Number(plannedOn.slice(0, 4)) + 1, months: 12, amountRappen: 148_140 }], endsOn: '2032-05' },
  note: null, status: 'planned', late: plannedOn < TODAY, assetId: null, assetNumber: null, ...more,
});
const book = (): Book => ({
  plans: [plan('p1', 'Lieferwagen', '2027-06-15', 4_500_000), plan('p2', 'Fräse', '2027-03-01', 2_000_000, { categoryName: 'Maschinen', payOn: '2027-04-30', ownPayOn: '2027-04-30' }), plan('p3', 'Regal', '2026-12-15', 900_000)],
  writes: [],
  answers: [],
});

function serve(b: Book): Transport {
  return async (action, input): Promise<RestResponse> => {
    const i = input as Raw;
    const ok = (body: Raw): RestResponse => ({ status: 200, body: { ok: true, ...body } as RestResponse['body'] });
    if (action === 'asset_plan_list' && b.noList === true) return { status: 0, body: { ok: false, error: 'transport_error' } as RestResponse['body'] };
    if (action === 'asset_depreciation_forecast') b.years = (b.years ?? 0) + 1;
    if (action === 'explain_member_access') return ok({ holders: [{ displayName: 'Nora Keller', kind: 'human' }, { displayName: 'Bot', kind: 'agent' }] });
    if (action === 'asset_plan_list') return ok({ today: b.today ?? TODAY, plans: b.plans.map((p) => ({ ...p })) });
    if (action === 'asset_category_list') return ok({ categories: [{ id: 'cat_mf', name: 'Motorfahrzeuge', usefulLifeMonths: 60, residualValueRappen: null, residualValuePct: 0, active: true }] });
    if (action === 'vat_codes') return ok({ taxCodes: [{ code: 'VST-M', kind: 'input', rateBp: 810, label: 'Material', active: true }, { code: 'VST-I', kind: 'input', rateBp: 810, label: 'Investitionen', active: true }, { code: 'UST', kind: 'output', rateBp: 810, label: 'Umsatz', active: true }] });
    if (action === 'asset_depreciation_forecast') {
      const y = String(i.fromPeriod).slice(0, 4);
      return ok({
        periods: [{ period: `${y}-01`, totalAmountRappen: 0, bookedAmountRappen: 5_000, plannedAmountRappen: 0 }, { period: `${y}-06`, totalAmountRappen: 7_000, bookedAmountRappen: 0, plannedAmountRappen: 12_345 }],
        booked: [{ assetId: 'a1', number: '0001', name: 'Presse', lines: [{ period: `${y}-01`, amountRappen: 5_000 }] }],
        detail: [{ assetId: 'a1', number: '0001', name: 'Presse', lines: [{ period: `${y}-06`, amountRappen: 7_000 }] }],
        planned: [{ planId: 'p1', name: 'Lieferwagen', lines: [{ period: `${y}-06`, amountRappen: 12_345 }] }],
        assetsWithoutUnits: [{ number: '0009', name: 'Spritzguss' }],
      });
    }
    if (action === 'asset_plan_set') {
      b.writes.push(i);
      if (b.waiting !== undefined) await new Promise<void>((go) => b.waiting?.push(go));
      const say = b.answers.shift() ?? null;
      if (say !== null && say !== 'lost' && say !== 'dark') return { status: 409, body: say as RestResponse['body'] };
      // As the real engine: one key stands for one set of fields.
      const twin = b.writes.find((w) => w !== i && w.idempotencyKey === i.idempotencyKey);
      if (twin !== undefined && JSON.stringify(twin) !== JSON.stringify(i)) return { status: 409, body: { ok: false, error: 'idempotency_key_conflict' } as RestResponse['body'] };
      const known = b.plans.find((p) => p.id === i.planId || (p.key !== undefined && p.key === i.idempotencyKey));
      const target = known ?? { ...plan(`p${b.plans.length + 1}`, '', '2027-01-01', 1), key: i.idempotencyKey };
      if (known === undefined || i.planId !== undefined) {
        const { workspaceId: _w, planId: _p, idempotencyKey: _k, payOn, ...rest } = i;
        Object.assign(target, rest);
        if (payOn !== undefined) target.ownPayOn = payOn;
        if (rest.residualValueRappen !== undefined) target.ownResidualRappen = rest.residualValueRappen;
        if (rest.usefulLifeMonths !== undefined) target.ownUsefulLifeMonths = rest.usefulLifeMonths;
        target.payOn = target.ownPayOn ?? target.plannedOn;
        target.late = String(target.plannedOn) < (b.today ?? TODAY);
        if (i.assetId !== undefined) target.assetNumber = i.assetId === null ? null : '0007';
      }
      if (known === undefined) b.plans.push(target);
      const answer = ok({ plan: { ...target } });
      await b.hold;
      if (say === 'dark') b.noList = true;
      if (say === 'lost' || say === 'dark') return { status: 0, body: { ok: false, error: 'transport_error' } as RestResponse['body'] };
      return answer;
    }
    return { status: 404, body: { ok: false, error: 'unknown_action' } as RestResponse['body'] };
  };
}

const ASSETS = [
  { id: 'a7', number: '0007', name: 'Lieferwagen neu', categoryId: 'cat_mf', acquisitionDate: '2027-01-02' },
  { id: 'a2', number: '0002', name: 'Alter Bus', categoryId: 'cat_mf', acquisitionDate: '2020-01-02' },
  { id: 'a3', number: '0003', name: 'Drehbank', categoryId: 'cat_x', acquisitionDate: '2027-01-02' },
];
function Host({ view, canWrite, assets }: { view: PlanView; canWrite: boolean; assets: typeof ASSETS }) {
  const toast = useUndoToast();
  const [away, setAway] = useState(false);
  usePlanVoice('ws_test', toast);
  return (
    <main>
      <button type="button" onClick={() => setAway((a) => !a)}>
        Andere Ansicht
      </button>
      {!away && <AssetPlans workspaceId="ws_test" view={view} assets={assets} canWrite={canWrite} toast={toast} />}
      {toast.toast}
    </main>
  );
}
async function show(b: Book, view: PlanView = 'register', canWrite = true, assets = ASSETS) {
  const client = new TillClient(serve(b));
  const shown = render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <MemoryRouter>
          <Host view={view} canWrite={canWrite} assets={assets} />
        </MemoryRouter>
      </I18nProvider>
    </TillClientProvider>,
  );
  await screen.findByText('Anschaffung planen');
  return { ...shown, desk: () => planDeskOf(client, 'ws_test').snapshot() };
}
const openRow = async (name: string) => {
  fireEvent.click(await screen.findByText(name));
  return screen.findByRole('textbox', { name: 'Anschaffung' });
};
const type = (label: string, text: string) => {
  const el = screen.getByRole('textbox', { name: label });
  fireEvent.change(el, { target: { value: text } });
  if (document.activeElement === el) act(() => el.blur());
  else fireEvent.blur(el);
};
const pass = (ms: number) => act(async () => new Promise<void>((r) => setTimeout(r, ms)));
const sent = (b: Book, n: number) => {
  const { workspaceId: _w, idempotencyKey: _k, ...rest } = b.writes[n] ?? {};
  return rest;
};

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('till.locale', 'de-CH');
});
afterEach(() => vi.restoreAllMocks());

describe('the list', () => {
  it('shows the figures of the book; a late plan stands apart from the sum', async () => {
    await show(book());
    expect(screen.getByText('3 Anschaffungen')).toBeTruthy();
    const foot = (await screen.findByText('Summe, 2 von 3')).closest('tr') as HTMLElement;
    expect(within(foot).getByText("65'015.54")).toBeTruthy();
    expect(within(foot).getByText("65'000.00")).toBeTruthy();
    expect(within(foot).getByText('246.90')).toBeTruthy();
  });

  it('stores a field when it is left, only that field, and takes it back', async () => {
    const b = book();
    await show(b);
    await openRow('Lieferwagen');
    type('Preis ohne MWST, CHF', "46'000");
    await screen.findByText('Lieferwagen geändert');
    expect(sent(b, 0)).toEqual({ planId: 'p1', costRappen: 4_600_000 });
    fireEvent.click(screen.getByRole('button', { name: /Rückgängig/ }));
    await waitFor(() => expect(b.writes).toHaveLength(2));
    expect(sent(b, 1)).toEqual({ planId: 'p1', costRappen: 4_500_000 });
  });

  it('writes nothing for an unchanged or a wrong field, and says what is wrong', async () => {
    const b = book();
    await show(b);
    await openRow('Lieferwagen');
    type('Preis ohne MWST, CHF', "45'000.00");
    type('Preis ohne MWST, CHF', '0');
    type('Restwert CHF', "45'000.01");
    type('Nutzungsdauer, Monate', '1.5');
    type('Anschaffung', '');
    for (const words of ['Ein Betrag über 0', 'Höchstens der Preis', 'Ganze Monate', 'Ein Name fehlt']) expect(screen.getByText(words)).toBeTruthy();
    await act(async () => {});
    expect(b.writes).toHaveLength(0);
  });

  it('keeps what was typed when the book does not answer, and sends it again', async () => {
    const b = book();
    b.answers = [{ ok: false, error: 'transport_error' }];
    await show(b);
    await openRow('Lieferwagen');
    type('Notiz', 'Offerte da');
    await screen.findByText(/Das Buch antwortet nicht/);
    expect((screen.getByRole('textbox', { name: 'Notiz' }) as HTMLInputElement).value).toBe('Offerte da');
    fireEvent.click(screen.getByRole('button', { name: 'Nochmals' }));
    await screen.findByText('Lieferwagen geändert');
    expect(sent(b, 1)).toEqual({ planId: 'p1', note: 'Offerte da' });
    expect(screen.queryByText(/Das Buch antwortet nicht/)).toBeNull();
  });

  it('moves a late plan to the next month that has not passed', async () => {
    const b = book();
    await show(b);
    await openRow('Regal');
    fireEvent.click(screen.getByRole('button', { name: 'Auf 15.01.2027 verschieben' }));
    await waitFor(() => expect(sent(b, 0)).toEqual({ planId: 'p3', plannedOn: '2027-01-15' }));
  });

  it('is bought as an asset of its category, the newest first, and can be taken back', async () => {
    const b = book();
    await show(b);
    await openRow('Lieferwagen');
    fireEvent.click(screen.getByRole('button', { name: 'Ist gekauft' }));
    expect((await screen.findAllByRole('menuitem')).map((m) => m.textContent)).toEqual(['0007 Lieferwagen neu', '0002 Alter Bus', 'Anlage noch nicht erfasst']);
    fireEvent.click(screen.getByRole('menuitem', { name: '0007 Lieferwagen neu' }));
    await screen.findByText('2 Anschaffungen');
    expect(sent(b, 0)).toEqual({ planId: 'p1', status: 'bought', assetId: 'a7' });
    fireEvent.click(screen.getByRole('button', { name: /Rückgängig/ }));
    await screen.findByText('3 Anschaffungen');
    expect(sent(b, 1)).toEqual({ planId: 'p1', status: 'planned', assetId: null });
  });

  it('searches the assets once there are more than eight', async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ id: `b${i}`, number: `01${String(i).padStart(2, '0')}`, name: i === 0 ? 'Kran' : 'Wagen', categoryId: 'cat_mf', acquisitionDate: `2026-01-${String(i + 1).padStart(2, '0')}` }));
    const b = book();
    await show(b, 'register', true, many);
    await openRow('Lieferwagen');
    fireEvent.click(screen.getByRole('button', { name: 'Ist gekauft' }));
    const field = await screen.findByRole('textbox', { name: 'Anlage suchen' });
    expect(screen.queryByRole('button', { name: '0100 Kran' })).toBeNull();
    fireEvent.change(field, { target: { value: 'kran' } });
    fireEvent.click(screen.getByRole('button', { name: '0100 Kran' }));
    await waitFor(() => expect(sent(b, 0)).toEqual({ planId: 'p1', status: 'bought', assetId: 'b0' }));
  });

  it('without the right nothing can be typed and the button says why', async () => {
    const b = book();
    await show(b, 'register', false);
    expect(((await openRow('Lieferwagen')) as HTMLInputElement).disabled).toBe(true);
    expect(await screen.findByText('Nur lesen. Das Recht «Firmen- und Mandanteneinstellungen» vergibt Nora Keller.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Streichen' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Anschaffung planen' }));
    expect(screen.queryByText('Verwerfen')).toBeNull();
  });
});

describe('a filtered list', () => {
  it('keeps the open plan when a change takes it out of the filter', async () => {
    const b = book();
    await show(b);
    fireEvent.click(screen.getByRole('button', { name: 'Filter Kategorie' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /Motorfahrzeuge/ }));
    await waitFor(() => expect(screen.queryByText('Fräse')).toBeNull());
    await openRow('Lieferwagen');
    (b.plans[0] as Raw).categoryName = 'Maschinen';
    const life = screen.getByRole<HTMLInputElement>('textbox', { name: 'Nutzungsdauer, Monate' });
    type('Notiz', 'neu');
    fireEvent.change(life, { target: { value: '4' } });
    await screen.findByText('Lieferwagen geändert');
    expect(document.contains(life)).toBe(true);
    expect(life.value).toBe('4');
    expect(b.writes).toHaveLength(1);
  });

  it('keeps the open plan at its place in the order, and shows one whose change was not stored', async () => {
    const b = book();
    b.waiting = [];
    b.plans.push(plan('p4', 'Hobel', '2027-02-01', 300_000, { categoryName: 'Maschinen' }), plan('p5', 'Bus', '2027-01-15', 300_000));
    await show(b);
    await openRow('Hobel');
    type('Preis ohne MWST, CHF', '4000');
    fireEvent.click(screen.getByText('Hobel'));
    fireEvent.click(screen.getByRole('button', { name: 'Filter Kategorie' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /Motorfahrzeuge/ }));
    await waitFor(() => expect(screen.queryByText('Hobel')).toBeNull());
    await openRow('Lieferwagen');
    b.answers = [NOT_THERE];
    b.waiting.shift()?.();
    await screen.findByRole('img', { name: 'Nicht gespeichert' });
    // In the order of the book: before the bus.
    expect(['Lieferwagen', 'Regal', 'Hobel', 'Bus'].map((n) => screen.getByText(n)).every((e, i, all) => i === 0 || (all[i - 1]?.compareDocumentPosition(e) ?? 0) === 4)).toBe(true);
  });
});

describe('a new plan', () => {
  const start = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Anschaffung planen' }));
    await screen.findByText('Es fehlt: Anschaffung, Kategorie, In Gebrauch ab, Preis');
  };
  const fill = async (name: string) => {
    type('Anschaffung', name);
    fireEvent.click(screen.getByRole('combobox', { name: 'Kategorie' }));
    fireEvent.click(await screen.findByRole('option', { name: /Motorfahrzeuge/ }));
    type('In Gebrauch ab', '01.09.2027');
    type('Preis ohne MWST, CHF', '1200');
  };

  it('is stored once it is complete, with the code for investments, and opens', async () => {
    const b = book();
    await show(b);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Anschaffung planen' })).toBeTruthy());
    await start();
    await fill('Hubstapler');
    await screen.findByText('Hubstapler geplant');
    expect(b.writes).toHaveLength(1);
    expect(sent(b, 0)).toEqual({ name: 'Hubstapler', categoryId: 'cat_mf', plannedOn: '2027-09-01', costRappen: 120_000, taxCode: 'VST-I' });
    expect(screen.getByText('4 Anschaffungen')).toBeTruthy();
    expect((await screen.findByRole('textbox', { name: 'Anschaffung' }) as HTMLInputElement).value).toBe('Hubstapler');
  });

  it('is made once when the answer got lost, and what was typed since goes after it', async () => {
    const b = book();
    b.answers = ['dark'];
    await show(b);
    await start();
    await fill('Kran');
    await screen.findByText(/Das Buch antwortet nicht/);
    expect(b.writes).toHaveLength(1);
    type('Notiz', 'gross');
    await act(async () => {});
    b.noList = false;
    fireEvent.click(await screen.findByRole('button', { name: 'Nochmals' }));
    await waitFor(() => expect(b.plans.find((p) => p.name === 'Kran')?.note).toBe('gross'));
    expect(b.plans.filter((p) => p.name === 'Kran')).toHaveLength(1);
    expect(new Set(b.writes.filter((w) => w.planId === undefined).map((w) => w.idempotencyKey)).size).toBe(1);
    await waitFor(() => expect(screen.queryByText(/Es fehlt|Das Buch antwortet nicht/)).toBeNull());
  });

  it('S2: what is being typed when the book has the plan stays under the cursor, whole; left, the plan opens as a row', async () => {
    const b = book();
    await show(b);
    await start();
    await fill('Hubstapler');
    const residual = screen.getByRole('textbox', { name: 'Restwert CHF' });
    act(() => residual.focus());
    fireEvent.change(residual, { target: { value: '5' } });
    await screen.findByText('Hubstapler geplant');
    expect(document.activeElement).toBe(residual);
    fireEvent.change(residual, { target: { value: '500' } });
    act(() => screen.getByRole('textbox', { name: 'Notiz' }).focus());
    await waitFor(() => expect(b.writes).toHaveLength(2));
    expect(sent(b, 1)).toEqual({ planId: 'p4', residualValueRappen: 50_000 });
    expect(screen.getAllByRole('textbox', { name: 'Notiz' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Verwerfen' })).toBeNull();
    act(() => (document.activeElement as HTMLElement).blur());
    await waitFor(() => expect(document.contains(residual)).toBe(false));
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Restwert CHF' }).value).toBe('500.00');
  });

  it('B1: a new plan that arrives late does not close the row somebody types in, nor does a failure of another one', async () => {
    const b = book();
    await show(b);
    await start();
    let free = () => {};
    b.hold = new Promise((r) => {
      free = r;
    });
    await fill('Hubstapler');
    fireEvent.click(screen.getByText('Lieferwagen'));
    const note = screen.getAllByRole('textbox', { name: 'Notiz' }).at(-1) as HTMLInputElement;
    act(() => note.focus());
    fireEvent.change(note, { target: { value: 'hal' } });
    b.hold = undefined;
    await act(async () => free());
    await screen.findByText('Hubstapler geplant');
    await pass(200);
    expect(document.activeElement).toBe(note);
    expect(note.value).toBe('hal');
    expect(b.writes).toHaveLength(1);
  });

  it('left, it opens as a row though another plan failed meanwhile', async () => {
    const b = book();
    await show(b);
    await openRow('Lieferwagen');
    b.waiting = [];
    b.answers = [NOT_THERE];
    type('Notiz', 'weg');
    await start();
    await fill('Hubstapler');
    const residual = screen.getByRole('textbox', { name: 'Restwert CHF' });
    act(() => residual.focus());
    b.waiting.splice(0).forEach((go) => go());
    await screen.findByRole('img', { name: 'Nicht gespeichert' });
    await waitFor(() => expect(b.waiting).toHaveLength(1));
    b.waiting.splice(0).forEach((go) => go());
    await screen.findByText('Hubstapler geplant');
    act(() => residual.blur());
    await waitFor(() => expect(document.contains(residual)).toBe(false));
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Anschaffung' }).value).toBe('Hubstapler');
  });

  it('B1: a change that fails late is marked on its closed row and leaves the open one alone', async () => {
    const b = book();
    b.answers = [NOT_THERE];
    await show(b);
    await openRow('Lieferwagen');
    type('Notiz', 'weg');
    fireEvent.click(screen.getByText('Fräse'));
    const note = screen.getByRole<HTMLInputElement>('textbox', { name: 'Notiz' });
    fireEvent.change(note, { target: { value: 'hal' } });
    await screen.findByRole('img', { name: 'Nicht gespeichert' });
    expect(document.contains(note)).toBe(true);
    expect(note.value).toBe('hal');
  });

  it('B2: another row chosen right after a new plan stays open, however long the press', async () => {
    const b = book();
    await show(b);
    await start();
    await fill('Hubstapler');
    const residual = screen.getByRole('textbox', { name: 'Restwert CHF' });
    act(() => residual.focus());
    await screen.findByText('Hubstapler geplant');
    // Its row is closed while its fields stand above the list.
    expect(screen.getAllByRole('textbox', { name: 'Notiz' })).toHaveLength(1);
    fireEvent.pointerDown(screen.getByText('Fräse'));
    act(() => residual.blur());
    await pass(400);
    expect(document.contains(residual)).toBe(true);
    fireEvent.pointerUp(screen.getByText('Fräse'));
    fireEvent.click(screen.getByText('Fräse'));
    await waitFor(() => expect(document.contains(residual)).toBe(false));
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Anschaffung' }).value).toBe('Fräse');
  });

  it('a text the new plan\'s field refuses keeps the fields where they are, until it is right', async () => {
    const b = book();
    await show(b);
    await start();
    await fill('Hubstapler');
    const residual = screen.getByRole<HTMLInputElement>('textbox', { name: 'Restwert CHF' });
    act(() => residual.focus());
    await screen.findByText('Hubstapler geplant');
    fireEvent.change(residual, { target: { value: '90000' } });
    act(() => residual.blur());
    await pass(250);
    expect(screen.getByText('Höchstens der Preis')).toBeTruthy();
    expect(residual.value).toBe('90000');
    expect(b.writes).toHaveLength(1);
    // Its own row chosen: it goes there.
    fireEvent.click(screen.getByText('Hubstapler'));
    await waitFor(() => expect(document.contains(residual)).toBe(false));
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Anschaffung' }).value).toBe('Hubstapler');
  });

  it('a menu opened from the new plan is part of it; what the book refuses is said there, not in a second place', async () => {
    const b = book();
    b.answers = [null, { ok: false, error: 'invalid_input' }];
    await show(b);
    await start();
    await fill('Hubstapler');
    const note = screen.getByRole<HTMLInputElement>('textbox', { name: 'Notiz' });
    act(() => note.focus());
    await screen.findByText('Hubstapler geplant');
    fireEvent.click(screen.getByRole('button', { name: /Ist gekauft/ }));
    const item = await screen.findByRole('menuitem', { name: 'Anlage noch nicht erfasst' });
    act(() => item.focus());
    await pass(250);
    expect(document.contains(note)).toBe(true);
    act(() => note.focus());
    type('Notiz', 'x');
    await screen.findByText(/^Nicht gespeichert: /);
    expect(screen.getAllByRole('textbox', { name: 'Notiz' })).toEqual([note]);
  });

  it('a list opened from the new plan is part of it, and the next new plan has fields of its own', async () => {
    const b = book();
    await show(b);
    await start();
    await fill('Hubstapler');
    act(() => screen.getByRole('combobox', { name: 'Kategorie' }).focus());
    await screen.findByText('Hubstapler geplant');
    const note = screen.getByRole<HTMLInputElement>('textbox', { name: 'Notiz' });
    fireEvent.click(screen.getByRole('combobox', { name: 'Kategorie' }));
    const option = await screen.findByRole('option', { name: /Motorfahrzeuge/ });
    act(() => (option.closest<HTMLElement>('[role=listbox]') as HTMLElement).focus());
    await pass(250);
    expect(document.contains(note)).toBe(true);
    fireEvent.change(note, { target: { value: 'alt' } });
    fireEvent.click(screen.getByRole('button', { name: 'Anschaffung planen' }));
    await screen.findByText('Es fehlt: Anschaffung, Kategorie, In Gebrauch ab, Preis');
    expect(screen.getAllByRole<HTMLInputElement>('textbox', { name: 'Notiz' }).map((n) => n.value)).toEqual(['']);
    await waitFor(() => expect(b.plans.find((p) => p.name === 'Hubstapler')?.note).toBe('alt'));
  });

  it('is thrown away with «Verwerfen», and nothing was written', async () => {
    const b = book();
    await show(b);
    await start();
    type('Anschaffung', 'Doch nicht');
    fireEvent.click(screen.getByRole('button', { name: 'Verwerfen' }));
    expect(screen.queryByText(/Es fehlt/)).toBeNull();
    expect(b.writes).toHaveLength(0);
  });
});

describe('Ausblick', () => {
  it('adds what is booked and what is open, names the assets without a forecast, and opens a month', async () => {
    await show(book(), 'outlook');
    expect(await screen.findByText('CHF 120.00')).toBeTruthy();
    expect(screen.getByText('CHF 243.45')).toBeTruthy();
    expect(screen.getByRole('img', { name: /0009 Spritzguss/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Juni 2027, CHF 193.45' }));
    const table = screen.getByRole('table', { name: 'Der Monat' });
    expect(within(table).getByText('0001 Presse')).toBeTruthy();
    expect(within(table).getByText('193.45')).toBeTruthy();
    expect(screen.getByText('Davon geplant CHF 123.45')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'Zahlungen' }));
    // April and June pay; the late one pays nowhere.
    expect(screen.getByRole('button', { name: "April 2027, CHF 20'007.77" })).toBeTruthy();
    expect(screen.getByText("CHF 65'015.54")).toBeTruthy();
  });

  it('goes from this year four years on', async () => {
    await show(book(), 'outlook');
    await screen.findByText('CHF 120.00');
    fireEvent.click(screen.getByRole('button', { name: /Ein Jahr zurück/ }));
    expect((screen.getByRole('button', { name: /Ein Jahr zurück/ }) as HTMLButtonElement).disabled).toBe(true);
    for (let i = 0; i < 4; i += 1) fireEvent.click(screen.getByRole('button', { name: /Ein Jahr weiter/ }));
    await screen.findByText('CHF 120.00');
    await act(async () => {});
    expect(screen.getByText('2030')).toBeTruthy();
    expect((screen.getByRole('button', { name: /Ein Jahr weiter/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('Jahresplan', () => {
  it('moves a purchase and its own payment day with the arrows; two fast presses are two months', async () => {
    const b = book();
    await show(b, 'year');
    const block = () => screen.getByRole('button', { name: /^Fräse, / });
    act(() => block().focus());
    fireEvent.keyDown(block(), { key: 'ArrowRight' });
    fireEvent.keyDown(block(), { key: 'ArrowRight' });
    await waitFor(() => expect(b.writes).toHaveLength(2));
    expect(sent(b, 0)).toEqual({ planId: 'p2', plannedOn: '2027-04-01', payOn: '2027-05-30' });
    expect(sent(b, 1)).toEqual({ planId: 'p2', plannedOn: '2027-05-01', payOn: '2027-06-30' });
    await screen.findByText('Fräse: 01.05.2027, Zahlung 30.06.2027');
    expect(document.activeElement?.getAttribute('aria-label')).toMatch(/^Fräse, Mai 2027/);
    fireEvent.click(screen.getByRole('button', { name: /Rückgängig/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /^Fräse, April 2027/ })).toBeTruthy());
  });

  it('refuses a day that has passed and writes nothing', async () => {
    const b = book();
    b.plans = [plan('p9', 'Tisch', '2026-12-28', 100_000)];
    await show(b, 'year');
    fireEvent.keyDown(screen.getByRole('button', { name: /^Tisch, / }), { key: 'ArrowLeft' });
    await screen.findByText('Der 28.11.2026 ist vorbei');
    expect(b.writes).toHaveLength(0);
  });

  it('a block the book did not move stands where it was, its plan open with the new day; the next arrow counts from the block', async () => {
    const b = book();
    b.answers = [NOT_THERE, NOT_THERE];
    await show(b, 'year');
    fireEvent.keyDown(screen.getByRole('button', { name: /^Lieferwagen, / }), { key: 'ArrowRight' });
    await screen.findByText(/Das Buch antwortet nicht/);
    expect(screen.getByText("45'007.77").parentElement?.children[6]?.textContent).toBe("45'007.77");
    expect((screen.getByRole('textbox', { name: 'In Gebrauch ab' }) as HTMLInputElement).value).toBe('15.07.2027');
    fireEvent.click(screen.getByRole('button', { name: /^Lieferwagen Nicht gespeichert/ }));
    expect(screen.queryByText(/Das Buch antwortet nicht/)).toBeNull();
    expect(screen.getByRole('img', { name: 'Nicht gespeichert' })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('button', { name: /^Lieferwagen, Juni 2027/ }), { key: 'ArrowRight' });
    await screen.findByText(/Das Buch antwortet nicht/);
    expect(sent(b, 1)).toEqual({ planId: 'p1', plannedOn: '2027-07-15' });
  });

  it('a move counts from a payment day that is not stored yet', async () => {
    const b = book();
    b.answers = [NOT_THERE];
    await show(b, 'year');
    fireEvent.click(screen.getByText('Fräse'));
    type('Zahlung am', '15.05.2027');
    await screen.findByText(/Das Buch antwortet nicht/);
    fireEvent.keyDown(screen.getByRole('button', { name: /^Fräse, / }), { key: 'ArrowRight' });
    await waitFor(() => expect(sent(b, 1)).toEqual({ planId: 'p2', plannedOn: '2027-04-01', payOn: '2027-06-15' }));
  });
});

describe('while the cursor stands in a field, only the person takes it out', () => {
  // The rule of docs/planning/design/asset-plan-cursor-paper.md, not its cases: whatever the person left behind and whatever answers.
  const random = (seed: number) => {
    let x = seed * 2654435761 + 1;
    const next = () => {
      x = (x ^ (x << 13)) >>> 0;
      x = (x ^ (x >>> 17)) >>> 0;
      x = (x ^ (x << 5)) >>> 0;
      return x / 4294967296;
    };
    return { next, one: <T,>(of: readonly T[]): T => of[Math.floor(next() * of.length)] as T };
  };
  const NAMES = ['Lieferwagen', 'Fräse', 'Regal'] as const;
  const FIELDS = [
    ['Notiz', 'halb'],
    ['Restwert CHF', '23'],
    ['Nutzungsdauer, Monate', '17'],
    ['Anschaffung', 'Lie'],
    ['Zahlung am', '15.0'],
    ['Zahlung am', '15.05.2028'],
    ['In Gebrauch ab', '15.05.2028'],
    ['Kategorie', null],
  ] as const;
  const tick = () => act(async () => new Promise<void>((r) => setTimeout(r, 0)));
  const row = (name: string) => screen.queryAllByText(name).map((e) => e.closest('button, tr')).find((e) => e !== null) as HTMLElement | undefined;
  const holdsHalf = (w: Raw) => w.note === 'halb' || w.residualValueRappen === 2_300 || w.usefulLifeMonths === 17 || w.name === 'Lie' || w.payOn === '2028-05-15' || w.plannedOn === '2028-05-15';

  const run = async (seed: number) => {
    const { next, one } = random(seed);
    const view = one<PlanView>(['register', 'year', 'year', 'outlook']);
    const b = book();
    b.today = one(['2026-12-26', '2027-06-10', '2027-03-20', '2027-01-05']);
    b.waiting = [];
    const { desk, unmount } = await show(b, view);
    let undos = 0;
    const said = (what: string) => `seed ${seed}, ${view}, ${b.today}: ${what}`;
    const marked = () => {
      const s = desk();
      const failed = (s.plans ?? []).filter((p) => p.status === 'planned' && s.failed[p.id] !== undefined);
      expect(screen.queryAllByRole('img', { name: 'Nicht gespeichert' }).length, said('what is not stored is marked')).toBe(failed.length);
    };
    const answer = async () => {
      if (b.waiting?.length === 0) return;
      b.answers = [one<Book['answers'][number]>([null, null, 'lost', NOT_THERE, { ok: false, error: 'invalid_input' }])];
      b.waiting?.shift()?.();
      await tick();
    };
    // 1. What the person did before, and what it left on its way.
    for (let i = 0; i < 5; i += 1) {
      const name = one(NAMES);
      const act1 = one(['arrow', 'arrow', 'arrow', 'note', 'undo', 'answer', 'filter', 'add']);
      const block = view === 'year' ? screen.queryByRole('button', { name: new RegExp(`^${name}, `) }) : null;
      if (act1 === 'arrow' && block !== null) {
        act(() => block.focus());
        fireEvent.keyDown(block, { key: one(['ArrowLeft', 'ArrowLeft', 'ArrowRight']) });
      } else if (act1 === 'note') {
        const r = row(name);
        if (r !== undefined && screen.queryByRole('textbox', { name: 'Notiz' }) === null) fireEvent.click(r);
        const note = screen.queryAllByRole<HTMLInputElement>('textbox', { name: 'Notiz' })[0];
        if (note !== undefined) {
          act(() => note.focus());
          fireEvent.change(note, { target: { value: `alt ${i}` } });
          act(() => note.blur());
        }
      } else if (act1 === 'undo' && undos === 0 && screen.queryByRole('button', { name: /Rückgängig/ }) !== null) {
        undos += 1;
        fireEvent.click(screen.getByRole('button', { name: /Rückgängig/ }));
      } else if (act1 === 'answer') await answer();
      else if (act1 === 'filter' && screen.queryByRole('checkbox') === null && screen.queryByRole('button', { name: 'Filter Kategorie' }) !== null) {
        fireEvent.click(screen.getByRole('button', { name: 'Filter Kategorie' }));
        fireEvent.click(await screen.findByRole('checkbox', { name: /Motorfahrzeuge/ }));
        fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      } else if (act1 === 'add' && !b.plans.some((p) => p.name === 'Kran') && screen.queryByRole('button', { name: 'Verwerfen' }) === null) {
        fireEvent.click(screen.getByRole('button', { name: 'Anschaffung planen' }));
        type('Anschaffung', 'Kran');
        fireEvent.click(screen.getAllByRole('combobox', { name: 'Kategorie' })[0] as HTMLElement);
        fireEvent.click(await screen.findByRole('option', { name: /Motorfahrzeuge/ }));
        type('In Gebrauch ab', '01.09.2027');
        type('Preis ohne MWST, CHF', '1200');
      }
      await tick();
      marked();
    }
    // 2. A field, half a text.
    const target = NAMES.map((n) => [n, row(n)] as const).filter(([, r]) => r !== undefined);
    const [name, at] = one(target);
    const id = `p${NAMES.indexOf(name) + 1}`;
    const isOpen = () => (at?.getAttribute('aria-expanded') ?? at?.querySelector('[aria-expanded]')?.getAttribute('aria-expanded')) === 'true';
    if (!isOpen()) fireEvent.click(at as HTMLElement);
    await tick();
    const [label, half] = one(FIELDS);
    // The fields of the row come after those of a new plan.
    const field = screen.getAllByRole<HTMLInputElement>(half === null ? 'combobox' : 'textbox', { name: label }).at(-1) as HTMLInputElement;
    act(() => field.focus());
    const before = field.value;
    if (half === null) fireEvent.click(field);
    else fireEvent.change(field, { target: { value: half } });
    const cursor = document.activeElement;
    await tick();
    const steps: string[] = [];
    const holds = () => {
      const why = said(`${name}, ${label}, after ${steps.join(', ')}`);
      expect(document.contains(field), `${why}: the field`).toBe(true);
      expect(document.activeElement, `${why}: the cursor`).toBe(cursor);
      if (half !== null) expect(field.value, `${why}: the text`).toBe(half);
      else expect(field.getAttribute('aria-expanded'), `${why}: the list`).toBe('true');
      expect(b.writes.some(holdsHalf), `${why}: the book`).toBe(false);
    };
    holds();
    // 3. What is not theirs.
    for (let i = 0; i < 9; i += 1) {
      const step = one(['answer', 'answer', 'answer', 'their day', 'their category', 'their plan', 'list off', 'list on', 'time']);
      steps.push(step);
      const some = one(b.plans);
      if (step === 'answer') await answer();
      else if (step === 'their day') Object.assign(some, { plannedOn: '2027-10-01', payOn: some.ownPayOn ?? '2027-10-01', late: false });
      else if (step === 'their category') some.categoryName = one(['Maschinen', 'Motorfahrzeuge', 'Werkzeuge']);
      else if (step === 'their plan') b.plans.push(plan(`x${i}`, `Neu ${i}`, '2027-08-01', 100_000));
      else if (step === 'time' && next() < 0.4) await pass(170);
      else b.noList = step === 'list off' ? true : step === 'list on' ? false : b.noList === true;
      await tick();
      holds();
      marked();
    }
    // 4. The person leaves: whole, and to this plan only.
    b.noList = false;
    if (half !== null && half !== '15.0') {
      act(() => field.blur());
      for (let i = 0; i < 20 && ((b.waiting?.length ?? 0) > 0 || i < 4); i += 1) {
        b.answers = [];
        b.waiting?.shift()?.();
        await tick();
      }
      const got = b.writes.filter(holdsHalf);
      if (before !== half) expect(new Set(got.map((w) => w.planId)), said(`${label}: leaving stores it`)).toEqual(new Set([id]));
    }
    b.waiting?.splice(0).forEach((go) => go());
    await tick();
    unmount();
    localStorage.clear();
    localStorage.setItem('till.locale', 'de-CH');
  };

  for (let from = 1; from <= 81; from += 20) {
    it(`whatever was left behind and whatever answers, runs ${from} to ${from + 19}`, async () => {
      for (let seed = from; seed < from + 20; seed += 1) await run(seed);
    }, 60_000);
  }
});

describe('the cursor and the block', () => {
  const block = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}, `) });
  const arrow = (name: string, key: string) => {
    act(() => block(name).focus());
    fireEvent.keyDown(block(name), { key });
  };
  const settle = () => act(async () => new Promise<void>((go) => setTimeout(go, 0)));

  it('D1: an arrow that was refused leaves nothing behind', async () => {
    const b = book();
    b.plans = [plan('p9', 'Tisch', '2026-12-28', 100_000)];
    await show(b, 'year');
    arrow('Tisch', 'ArrowLeft');
    fireEvent.click(block('Tisch'));
    const day = await screen.findByRole('textbox', { name: 'In Gebrauch ab' });
    act(() => day.focus());
    fireEvent.change(day, { target: { value: '15.03.2027' } });
    const cost = screen.getByRole('textbox', { name: 'Preis ohne MWST, CHF' });
    act(() => cost.focus());
    await screen.findByText('Tisch geändert');
    expect(document.activeElement).toBe(cost);
  });

  it('goes with the block over the end of the year; a block that falls back out of the year hands it to the name', async () => {
    const b = book();
    b.plans = [plan('p9', 'Tisch', '2027-12-10', 100_000)];
    await show(b, 'year');
    b.waiting = [];
    arrow('Tisch', 'ArrowRight');
    await settle();
    expect(document.activeElement?.getAttribute('aria-label')).toMatch(/^Tisch, Januar 2028/);
    b.answers = [NOT_THERE];
    b.waiting.shift()?.();
    await screen.findByRole('img', { name: 'Nicht gespeichert' });
    expect(document.activeElement?.className).toBe('fa-pl-name');
    // Nothing is kept: the block that comes back takes nothing.
    act(() => (document.activeElement as HTMLElement).blur());
    fireEvent.click(screen.getByRole('button', { name: /Jahr zurück|Voriges Jahr/ }));
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it('a block that vanished while the cursor was elsewhere takes nothing', async () => {
    const b = book();
    await show(b, 'year');
    b.waiting = [];
    arrow('Lieferwagen', 'ArrowRight');
    await settle();
    act(() => (document.activeElement as HTMLElement).blur());
    b.answers = [NOT_THERE];
    b.waiting.shift()?.();
    await screen.findByRole('img', { name: 'Nicht gespeichert' });
    expect(document.activeElement).toBe(document.body);
  });

  it('K3: half a figure is not stored on a plan that has just been struck', async () => {
    const b = book();
    await show(b);
    await openRow('Lieferwagen');
    b.waiting = [];
    fireEvent.click(screen.getByRole('button', { name: 'Streichen' }));
    const residual = screen.getByRole('textbox', { name: 'Restwert CHF' });
    act(() => residual.focus());
    fireEvent.change(residual, { target: { value: '23' } });
    await settle();
    b.waiting.shift()?.();
    await waitFor(() => expect(document.contains(residual)).toBe(false));
    await settle();
    expect(b.writes).toHaveLength(1);
  });

  it('another window in front stores no half text', async () => {
    const b = book();
    await show(b);
    await openRow('Lieferwagen');
    const residual = screen.getByRole<HTMLInputElement>('textbox', { name: 'Restwert CHF' });
    act(() => residual.focus());
    fireEvent.change(residual, { target: { value: '23' } });
    // The browser says blur, and the field is still the active one.
    fireEvent.blur(residual);
    await settle();
    expect(b.writes).toHaveLength(0);
    expect(residual.value).toBe('23');
    fireEvent.change(residual, { target: { value: '2300' } });
    act(() => residual.blur());
    await waitFor(() => expect(b.writes).toHaveLength(1));
    expect(sent(b, 0)).toEqual({ planId: 'p1', residualValueRappen: 230_000 });
  });

  it('Jahresplan on a phone shows every plan, whatever filter a wide window left', async () => {
    const wide = await show(book(), 'year');
    fireEvent.click(screen.getByRole('button', { name: 'Filter Kategorie' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /Motorfahrzeuge/ }));
    await waitFor(() => expect(screen.queryByText('Fräse')).toBeNull());
    wide.unmount();
    const media = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: q.includes('max-width'), media: q, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
    try {
      await show(book(), 'year');
      expect(screen.queryByRole('button', { name: 'Filter Kategorie' })).toBeNull();
      expect(screen.getByText('Fräse')).toBeTruthy();
    } finally {
      window.matchMedia = media;
    }
  });

  it('an emptied day shows the day of the book again, with the cursor in it', async () => {
    const b = book();
    await show(b);
    await openRow('Lieferwagen');
    const day = screen.getByRole<HTMLInputElement>('textbox', { name: 'In Gebrauch ab' });
    act(() => day.focus());
    fireEvent.change(day, { target: { value: '' } });
    fireEvent.keyDown(day, { key: 'Enter' });
    expect(day.value).toBe('15.06.2027');
    expect(document.activeElement).toBe(day);
    expect(b.writes).toHaveLength(0);
  });
});

describe('an answer that is lost or slow', () => {
  const away = () => fireEvent.click(screen.getByRole('button', { name: 'Andere Ansicht' }));
  const priceOf = (b: Book, id = 'p1') => b.plans.find((p) => p.id === id)?.costRappen;
  const held = (b: Book) => {
    let free = () => {};
    b.hold = new Promise((r) => {
      free = r;
    });
    return async () => {
      b.hold = undefined;
      await act(async () => free());
    };
  };
  const typePlan = async (name: string) => {
    fireEvent.click(screen.getByRole('button', { name: 'Anschaffung planen' }));
    type('Anschaffung', name);
    fireEvent.click(screen.getByRole('combobox', { name: 'Kategorie' }));
    fireEvent.click(await screen.findByRole('option', { name: /Motorfahrzeuge/ }));
    type('In Gebrauch ab', '01.09.2027');
    type('Preis ohne MWST, CHF', '1200');
  };

  it('the old value typed again after a lost answer is sent: the book may hold the other one', async () => {
    const b = book();
    b.answers = ['dark'];
    await show(b);
    await openRow('Lieferwagen');
    type('Preis ohne MWST, CHF', '46000');
    await screen.findByText(/Das Buch antwortet nicht/);
    expect(priceOf(b)).toBe(4_600_000);
    b.noList = false;
    type('Preis ohne MWST, CHF', '45000');
    await waitFor(() => expect(priceOf(b)).toBe(4_500_000));
    await waitFor(() => expect(screen.queryByText(/Das Buch antwortet nicht/)).toBeNull());
  });

  it('a refusal after a lost answer is said, and the next value stands', async () => {
    const b = book();
    b.answers = ['dark', { ok: false, error: 'invalid_input' }];
    await show(b);
    await openRow('Lieferwagen');
    type('Preis ohne MWST, CHF', '46000');
    await screen.findByText(/Das Buch antwortet nicht/);
    b.noList = false;
    type('Notiz', 'x');
    await screen.findByText(/^Nicht gespeichert: (?!Das Buch)/);
    type('Preis ohne MWST, CHF', '45000');
    await waitFor(() => expect(priceOf(b)).toBe(4_500_000));
  });

  it('what was typed last stands and is sent last while an answer is open', async () => {
    const b = book();
    await show(b);
    await openRow('Lieferwagen');
    const free = held(b);
    type('Preis ohne MWST, CHF', '46000');
    await waitFor(() => expect(b.writes).toHaveLength(1));
    expect((screen.getByRole('textbox', { name: 'Preis ohne MWST, CHF' }) as HTMLInputElement).value).toBe("46'000.00");
    type('Preis ohne MWST, CHF', '45000');
    await free();
    await waitFor(() => expect(b.writes).toHaveLength(2));
    await waitFor(() => expect(priceOf(b)).toBe(4_500_000));
  });

  it('«Verwerfen» after a lost answer strikes the plan the book made, and the year is read again', async () => {
    const b = book();
    b.answers = ['dark'];
    await show(b, 'outlook');
    await typePlan('Kran');
    await screen.findByText(/Das Buch antwortet nicht/);
    b.noList = false;
    const read = b.years ?? 0;
    fireEvent.click(screen.getByRole('button', { name: 'Verwerfen' }));
    await screen.findByText('Kran: Gestrichen');
    expect(b.plans.filter((p) => p.name === 'Kran').map((p) => p.status)).toEqual(['dropped']);
    expect(b.years ?? 0).toBeGreaterThan(read);
    expect(screen.queryByText(/Es fehlt|Das Buch antwortet nicht/)).toBeNull();
  });

  it('«Verwerfen» while the book is making it: struck when the answer comes, also when that is lost', async () => {
    for (const lost of [false, true]) {
      const b = book();
      if (lost) b.answers = ['lost'];
      const free = held(b);
      const shown = await show(b);
      await typePlan('Kran');
      await waitFor(() => expect(b.writes).toHaveLength(1));
      fireEvent.click(screen.getByRole('button', { name: 'Verwerfen' }));
      await free();
      await screen.findByText('Kran: Gestrichen');
      expect(b.plans.filter((p) => p.name === 'Kran').map((p) => p.status)).toEqual(['dropped']);
      shown.unmount();
    }
  });

  it('«Verwerfen» while the book does not answer keeps the new plan and its key', async () => {
    const b = book();
    b.answers = ['dark'];
    await show(b);
    await typePlan('Kran');
    await screen.findByText(/Das Buch antwortet nicht/);
    fireEvent.click(screen.getByRole('button', { name: 'Verwerfen' }));
    await act(async () => {});
    expect((screen.getByRole('textbox', { name: 'Anschaffung' }) as HTMLInputElement).value).toBe('Kran');
    b.noList = false;
    fireEvent.click(screen.getByRole('button', { name: 'Nochmals' }));
    await screen.findByText('Kran geplant');
    expect(b.plans.filter((p) => p.name === 'Kran')).toHaveLength(1);
  });

  it('leaving the view drops nothing: the failure, the half new plan and the queued change are there again', async () => {
    const b = book();
    b.answers = [NOT_THERE];
    await show(b);
    await openRow('Lieferwagen');
    type('Notiz', 'Offerte');
    await screen.findByText(/Das Buch antwortet nicht/);
    fireEvent.click(screen.getByRole('button', { name: 'Anschaffung planen' }));
    type('Anschaffung', 'Halb');
    away();
    away();
    await waitFor(() => expect((screen.getAllByRole('textbox', { name: 'Anschaffung' })[0] as HTMLInputElement).value).toBe('Halb'));
    await screen.findByText(/Das Buch antwortet nicht/);
    expect((screen.getAllByRole('textbox', { name: 'Notiz' }).at(-1) as HTMLInputElement).value).toBe('Offerte');
  });

  it('two fast changes are both sent though the view is gone, and what fails then is said', async () => {
    const b = book();
    await show(b);
    await openRow('Lieferwagen');
    const free = held(b);
    type('Notiz', 'Offerte');
    type('Preis ohne MWST, CHF', '47000');
    // Still typing when the view goes: that counts as left.
    fireEvent.change(screen.getByRole('textbox', { name: 'Nutzungsdauer, Monate' }), { target: { value: '72' } });
    b.answers = [null, null, NOT_THERE];
    await waitFor(() => expect(b.writes).toHaveLength(1));
    away();
    await free();
    await screen.findByText('Lieferwagen: nicht gespeichert. Deine Eingabe steht noch bei der Anschaffung.');
    expect(b.writes.map((_, i) => sent(b, i))).toEqual([
      { planId: 'p1', note: 'Offerte' },
      { planId: 'p1', costRappen: 4_700_000 },
      { planId: 'p1', usefulLifeMonths: 72 },
    ]);
  });

  it('«Rückgängig» works after the view was left', async () => {
    const b = book();
    await show(b);
    await openRow('Lieferwagen');
    type('Preis ohne MWST, CHF', '46000');
    await screen.findByText('Lieferwagen geändert');
    away();
    fireEvent.click(screen.getByRole('button', { name: /Rückgängig/ }));
    await waitFor(() => expect(priceOf(b)).toBe(4_500_000));
  });

  it('a new plan changed after its answer got lost: the book has one, with the last price', async () => {
    const b = book();
    b.answers = ['dark'];
    await show(b);
    await typePlan('Bagger');
    await screen.findByText(/Das Buch antwortet nicht/);
    b.noList = false;
    type('Preis ohne MWST, CHF', '1500');
    await waitFor(() => expect(b.plans.filter((p) => p.name === 'Bagger').map((p) => p.costRappen)).toEqual([150_000]));
    expect(sent(b, 1)).toEqual(sent(b, 0));
    expect(b.writes[2]).toMatchObject({ planId: 'p4', costRappen: 150_000 });
    await waitFor(() => expect(screen.queryByText(/Nicht gespeichert|Das Buch antwortet nicht/)).toBeNull());
  });

  it('M1: the plan of a draft whose answer got lost closes the draft as soon as the list shows it', async () => {
    const b = book();
    b.answers = ['dark'];
    await show(b);
    await typePlan('Preisfall');
    await screen.findByText(/Das Buch antwortet nicht/);
    b.noList = false;
    away();
    away();
    await screen.findByText('4 Anschaffungen');
    expect(screen.queryByText(/Das Buch antwortet nicht/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Verwerfen' })).toBeNull();
    type('Preis ohne MWST, CHF', '1500');
    await screen.findByText('Preisfall geändert');
    expect(b.plans.filter((p) => p.name === 'Preisfall').map((p) => p.costRappen)).toEqual([150_000]);
  });

  it('«Verwerfen» strikes the plan the book made, whatever was typed since', async () => {
    const b = book();
    b.answers = ['dark'];
    await show(b);
    await typePlan('Bagger');
    await screen.findByText(/Das Buch antwortet nicht/);
    type('Preis ohne MWST, CHF', '1500');
    await act(async () => {});
    b.noList = false;
    fireEvent.click(await screen.findByRole('button', { name: 'Verwerfen' }));
    await screen.findByText('Bagger: Gestrichen');
    expect(b.plans.filter((p) => p.name === 'Bagger').map((p) => p.status)).toEqual(['dropped']);
  });

  it('an undo of «Streichen» whose answer got lost: the book is read, the plan is back', async () => {
    const b = book();
    b.answers = [null, 'lost'];
    await show(b);
    await openRow('Lieferwagen');
    fireEvent.click(screen.getByRole('button', { name: 'Streichen' }));
    await screen.findByText('Lieferwagen: Gestrichen');
    expect(screen.getByText('2 Anschaffungen')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Rückgängig/ }));
    await screen.findByText('3 Anschaffungen');
  });

  it('an undo of «Streichen» that never reached the book is said, though the plan has no row', async () => {
    for (const noList of [false, true]) {
      const b = book();
      b.answers = [null, NOT_THERE];
      const shown = await show(b);
      await openRow('Lieferwagen');
      fireEvent.click(screen.getByRole('button', { name: 'Streichen' }));
      await screen.findByText('Lieferwagen: Gestrichen');
      b.noList = noList;
      fireEvent.click(screen.getByRole('button', { name: /Rückgängig/ }));
      await screen.findByText('Nicht zurückgenommen: Das Buch antwortet nicht.');
      expect(b.plans.find((p) => p.id === 'p1')?.status).toBe('dropped');
      shown.unmount();
    }
  });

  it('a list that cannot be read again says so above what stands there', async () => {
    const b = book();
    await show(b);
    away();
    b.noList = true;
    away();
    await screen.findByRole('alert');
    expect(screen.getByText('3 Anschaffungen')).toBeTruthy();
    b.noList = false;
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: /Neu laden|Erneut versuchen/ }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('a field changed after a «Streichen» that failed does not strike the plan', async () => {
    const b = book();
    b.answers = [NOT_THERE];
    await show(b);
    await openRow('Lieferwagen');
    fireEvent.click(screen.getByRole('button', { name: 'Streichen' }));
    await screen.findByText(/Das Buch antwortet nicht/);
    if (screen.queryByRole('textbox', { name: 'Notiz' }) === null) await openRow('Lieferwagen');
    type('Notiz', 'doch');
    await screen.findByText('Lieferwagen geändert');
    expect(b.plans.find((p) => p.id === 'p1')).toMatchObject({ note: 'doch', status: 'planned' });
  });
});

describe('the rules of the screen', () => {
  it('a month without the day gives its last one', () => {
    expect(addMonths('2027-01-31', 1)).toBe('2027-02-28');
    expect(addMonths('2027-01-31', -2)).toBe('2026-11-30');
    expect(laterDay('2026-12-26', TODAY)).toBe('2026-12-26');
    expect(laterDay('2024-02-29', TODAY)).toBe('2026-12-29');
  });
  it('a payment on the day of use moves without being written', () => {
    expect(movedBy(parsePlan(plan('x', 'x', '2027-06-15', 1)) as Plan, 1)).toEqual({ plannedOn: '2027-07-15' });
  });
  it('an answer without months is no year', () => {
    expect(parseYear({ ok: true }, 2027)).toBeNull();
  });
});
