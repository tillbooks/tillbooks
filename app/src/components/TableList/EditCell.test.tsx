/**
 * `TableColumn.edit`: a value changed in its cell, through a real `DataTable`.
 *
 * What is asserted: each kind stores what was meant, once, and as the type the engine takes; what cannot be read is never
 * stored; a refusal stands in words and nothing reads as changed; the change is taken back with the value that stood there,
 * and never over somebody else's later one; without the right, for a row that is closed, on the column that names the row
 * and with the setting off the value is plain text. SYNTHETIC BY CONSTRUCTION: invented shelves.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { useCallback, useMemo, useState } from 'react';
import { MemoryRouter } from 'react-router-dom';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CAP } from '../../lib/capabilities';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { TillClient, type Err } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { DataTable } from '../DataTable';
import { readTyped, typedOf, type EditValue } from './EditCell';
import { useTableList, type TableColumn } from './index';

interface Shelf { id: string; code: string; note: string | null; zone: string | null; places: number; fee: number | null; since: string | null; open: boolean }

const START: Shelf[] = [
  { id: 's1', code: 'R-1', note: 'Schrauben', zone: 'n', places: 12, fee: 5000, since: '2026-03-01', open: true },
  { id: 's2', code: 'R-2', note: null, zone: null, places: 3, fee: null, since: null, open: false },
];
const ZONES = [{ value: 'n', label: 'Nord' }, { value: 's', label: 'Süd' }];

let stored: { id: string; key: string; next: EditValue; by?: number }[] = [];
/** The page's acts change (a facet moved): the columns are built anew. */
let newer: () => void = () => undefined;
/** The rows as the engine has them; the page shows what it read last. */
let engine: Shelf[] = START;
let reads = 0;
let answer: (key: string, next: EditValue) => Promise<Err | null>;
let reading: () => Err | null = () => null;
/** The page reads again by itself (another act of it, a new search). */
let reread: () => void = () => undefined;
let search: (needle: string) => void = () => undefined;
const elsewhere = (change: Partial<Shelf>) => { engine = engine.map((r) => (r.id === 's1' ? { ...r, ...change } : r)); };

function Page({ id = 'shelves' }: { id?: string }) {
  const [rows, setRows] = useState(START);
  const [needle, setNeedle] = useState('');
  const [by, setBy] = useState(0);
  newer = () => setBy(1);
  reread = () => setRows(engine);
  search = setNeedle;
  const again = useCallback(async () => {
    reads += 1;
    const failed = reading();
    if (failed !== null) return failed;
    setRows(engine);
    return engine;
  }, []);
  const keep = useCallback((r: Shelf) => r.code.includes(needle), [needle]);
  const columns = useMemo<TableColumn<Shelf>[]>(() => {
    const at = <K extends keyof Shelf>(key: K) => ({
      needs: CAP.manageMasterData,
      can: (r: Shelf) => r.open,
      now: (r: Shelf) => r[key] as EditValue,
      store: async (r: Shelf, next: EditValue) => {
        stored.push({ id: r.id, key, next, ...(by === 0 ? {} : { by }) });
        const refused = await answer(key, next);
        if (refused === null) engine = engine.map((x) => (x.id === r.id ? { ...x, [key]: next } : x));
        return refused;
      },
    });
    return [
      { key: 'code', header: 'Regal', name: true, edit: { kind: 'text', ...at('code') } },
      { key: 'note', header: 'Notiz', edit: { kind: 'text', empty: true, max: 40, ...at('note') } },
      { key: 'zone', header: 'Zone', kind: 'category', value: (r) => ZONES.find((z) => z.value === r.zone)?.label ?? null, edit: { kind: 'choice', empty: true, options: () => ZONES, ...at('zone') } },
      { key: 'places', header: 'Plätze', kind: 'number', edit: { kind: 'number', ...at('places') } },
      { key: 'fee', header: 'Miete', kind: 'amount', value: (r) => (r.fee === null ? null : { minor: r.fee, currency: 'CHF' }), edit: { kind: 'amount', currency: () => 'CHF', ...at('fee') } },
      { key: 'since', header: 'Seit', kind: 'date', edit: { kind: 'date', empty: true, after: () => '2000-01-01', ...at('since') } },
    ];
  }, [by]);
  const list = useTableList<Shelf>({ id, columns, rows, rowKey: (r) => r.id, loads: 'all', keep, again  });
  return <DataTable list={list} caption="Regale" />;
}

let leave: () => void = () => undefined;
function Leaving() {
  const [here, setHere] = useState(true);
  leave = () => setHere(false);
  return here ? <Page id="more" /> : null;
}

function show({ rights = ['read_master_data', 'manage_master_data'], prefs = {}, two = false }: { rights?: string[]; prefs?: Record<string, string>; two?: boolean } = {}) {
  const client = new TillClient(async (action) =>
    action === 'whoami'
      ? { status: 200, body: { ok: true, actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: rights } }
      : { status: 200, body: { ok: true, prefs: Object.entries(prefs).map(([key, value]) => ({ key, value, isDefault: false })) } },
  );
  const store = new PrefsStore(client, 'ws_test', { useCache: false });
  return render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <PrefsProvider store={store}>
              <MemoryRouter><Page />{two && <Leaving />}</MemoryRouter>
            </PrefsProvider>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const cell = (column: string) => screen.findByRole('button', { name: new RegExp(`^${column} ändern, R-1: `) });
/** Who is here and the settings are read by now: «no button» is an answer then, not a moment before one. */
const answered = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 60); }); });
const field = (name: string) => screen.getByRole('textbox', { name });
const beside = (user: ReturnType<typeof userEvent.setup>) => user.click(document.body);
const inTable = () => within(screen.getByRole('table'));

beforeEach(() => {
  stored = [];
  engine = START;
  reads = 0;
  reading = () => null;
  answer = async () => null;
  localStorage.clear();
});

describe('what is typed becomes the value the engine takes, or nothing', () => {
  it('numbers in Swiss and plain writing; never a guess', () => {
    expect(readTyped('number', "1'250")).toBe(1250);
    expect(readTyped('number', '2,5', { decimals: 1 })).toBe(2.5);
    expect(readTyped('number', '-3')).toBe(-3);
    for (const no of ['2.5', '1e3', '12 Stk', '', '--1', '0x10']) expect(readTyped('number', no)).toBeNull();
    expect(readTyped('amount', "1'234.5")).toBe(123450);
    for (const no of ['12.345', '-5', 'fünf']) expect(readTyped('amount', no)).toBeNull();
    expect(readTyped('amount', '-10.50', { signed: true })).toBe(-1050);
    expect([typedOf('amount', -1050), typedOf('amount', 123405), typedOf('amount', null)]).toEqual(['-10.50', "1'234.05", '']);
    expect(readTyped('text', '  Regal hinten ')).toBe('Regal hinten');
  });
});

describe('each kind stores the one value, once', () => {
  it('a choice stores at once; the one in force is ticked and stores nothing', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await cell('Zone'));
    expect(screen.getByRole('radio', { name: 'Nord' })).toBeChecked();
    await user.click(screen.getByRole('radio', { name: 'Nord' }));
    expect(stored).toEqual([]);
    await user.click(await cell('Zone'));
    await user.click(screen.getByRole('radio', { name: 'Süd' }));
    await waitFor(() => expect(inTable().getByText('Süd')).toBeInTheDocument());
    expect(stored).toEqual([{ id: 's1', key: 'zone', next: 's' }]);
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('a value that may be missing is taken away with «Ohne», a text by emptying it', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await cell('Zone'));
    await user.click(screen.getByRole('radio', { name: 'Ohne' }));
    await user.click(await cell('Notiz'));
    await user.clear(screen.getByRole('textbox', { name: 'Notiz' }));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(stored).toEqual([{ id: 's1', key: 'zone', next: null }, { id: 's1', key: 'note', next: null }]));
  });

  it('an amount is stored in Rappen, a number as a number, a day as its ISO day', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await cell('Miete'));
    await user.clear(screen.getByRole('textbox', { name: 'Miete' }));
    await user.type(screen.getByRole('textbox', { name: 'Miete' }), "1'234.55{Enter}");
    await user.click(await cell('Plätze'));
    await user.clear(screen.getByRole('textbox', { name: 'Plätze' }));
    await user.type(screen.getByRole('textbox', { name: 'Plätze' }), '20{Enter}');
    await user.click(await cell('Seit'));
    await user.clear(screen.getByRole('textbox', { name: 'Seit' }));
    await user.type(screen.getByRole('textbox', { name: 'Seit' }), '15.04.2026{Enter}');
    await waitFor(() => expect(stored).toEqual([
      { id: 's1', key: 'fee', next: 123455 },
      { id: 's1', key: 'places', next: 20 },
      { id: 's1', key: 'since', next: '2026-04-15' },
    ]));
  });

  it('what cannot be read stores nothing and says so; a needed value is not emptied', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await cell('Plätze'));
    await user.clear(screen.getByRole('textbox', { name: 'Plätze' }));
    await user.type(screen.getByRole('textbox', { name: 'Plätze' }), 'viele{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('«viele» lässt sich hier nicht lesen.');
    await user.clear(screen.getByRole('textbox', { name: 'Plätze' }));
    await user.keyboard('{Enter}');
    expect(await screen.findByText('Dieses Feld darf nicht leer sein.')).toBeInTheDocument();
    expect(stored).toEqual([]);
  });

  it('two presses in one moment, before the list is drawn again, are one change', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await cell('Zone'));
    const south = screen.getByRole('radio', { name: 'Süd' });
    await act(async () => { south.click(); south.click(); });
    expect(stored).toHaveLength(1);
  });

  it('a day is taken away by emptying it; too early twice is said twice', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await cell('Seit'));
    await user.clear(field('Seit'));
    await user.type(field('Seit'), '01.01.1999{Enter}');
    expect(await screen.findByText('Der Tag liegt zu früh.')).toBeInTheDocument();
    await user.clear(field('Seit'));
    expect(screen.queryByText('Der Tag liegt zu früh.')).toBeNull();
    await user.type(field('Seit'), '02.01.1999');
    await beside(user);
    expect(await screen.findByText('Der Tag liegt zu früh.')).toBeInTheDocument();
    await user.clear(field('Seit'));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(stored).toEqual([{ id: 's1', key: 'since', next: null }]));
  });

  it('two presses while it stores are one change', async () => {
    const user = userEvent.setup();
    let done: (e: Err | null) => void = () => undefined;
    answer = () => new Promise((resolve) => { done = resolve; });
    show();
    await user.click(await cell('Notiz'));
    await user.type(screen.getByRole('textbox', { name: 'Notiz' }), ' M6{Enter}');
    await user.keyboard('{Enter}');
    expect(stored).toHaveLength(1);
    done(null);
    await waitFor(() => expect(inTable().getByText('Schrauben M6')).toBeInTheDocument());
  });
});

describe('the engine decides', () => {
  it('a refusal stands in the list in words, and the value stays', async () => {
    const user = userEvent.setup();
    answer = async () => ({ ok: false, error: 'not_found' }) as Err;
    show();
    await user.click(await cell('Zone'));
    await user.click(screen.getByRole('radio', { name: 'Süd' }));
    expect(await screen.findByRole('alert')).not.toBeEmptyDOMElement();
    expect(inTable().getByText('Nord')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull();
  });

  it('a call that breaks is a refusal too, and the cell can be used again', async () => {
    const user = userEvent.setup();
    answer = async () => { throw new Error('away'); };
    show();
    await user.click(await cell('Zone'));
    await user.click(screen.getByRole('radio', { name: 'Süd' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    answer = async () => null;
    await user.click(screen.getByRole('radio', { name: 'Süd' }));
    await waitFor(() => expect(inTable().getByText('Süd')).toBeInTheDocument());
  });
});

describe('taken back', () => {
  it('with the value that stood there', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await cell('Zone'));
    await user.click(screen.getByRole('radio', { name: 'Süd' }));
    expect(await screen.findByText('Zone geändert (R-1)')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(inTable().getByText('Nord')).toBeInTheDocument());
    expect(stored.map((s) => s.next)).toEqual(['s', 'n']);
  });

  it('never over what somebody wrote since, also when this window has not read it yet', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await cell('Plätze'));
    await user.clear(field('Plätze'));
    await user.type(field('Plätze'), '20{Enter}');
    const back = await screen.findByRole('button', { name: 'Rückgängig' });
    elsewhere({ places: 99 });
    await user.click(back);
    expect(await screen.findByText(/seither nochmals geändert/)).toBeInTheDocument();
    expect(stored).toHaveLength(1);
    expect(inTable().getByText('99')).toBeInTheDocument();
  });

  it.each([['is closed', () => elsewhere({ open: false })], ['is gone', () => { engine = engine.filter((r) => r.id !== 's1'); }]])('not in a row that %s by now', async (_, change) => {
    const user = userEvent.setup();
    show();
    await user.click(await cell('Zone'));
    await user.click(screen.getByRole('radio', { name: 'Süd' }));
    const back = await screen.findByRole('button', { name: 'Rückgängig' });
    change();
    await user.click(back);
    expect(await screen.findByText(/lässt sich nicht mehr zurücknehmen/)).toBeInTheDocument();
    expect(stored).toHaveLength(1);
  });

  it('a refused way back is said, and never read as taken back', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await cell('Zone'));
    await user.click(screen.getByRole('radio', { name: 'Süd' }));
    const back = await screen.findByRole('button', { name: 'Rückgängig' });
    answer = async () => ({ ok: false, error: 'not_found' }) as Err;
    await user.click(back);
    expect(await screen.findByRole('alert')).not.toBeEmptyDOMElement();
    expect(screen.queryByText(/Zurückgenommen/)).toBeNull();
    expect(inTable().getByText('Süd')).toBeInTheDocument();
  });

  it('Ctrl+Z takes back the last change of the whole page, one list after the other', async () => {
    const user = userEvent.setup();
    show({ two: true });
    const zones = await screen.findAllByRole('button', { name: /^Zone ändern, R-1/ });
    await user.click(zones[1] as HTMLElement);
    await user.click(screen.getByRole('radio', { name: 'Ohne' }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Rückgängig' })).toHaveLength(1));
    await user.click((await screen.findAllByRole('button', { name: /^Notiz ändern, R-1/ }))[0] as HTMLElement);
    await user.clear(field('Notiz'));
    await user.type(field('Notiz'), 'Muttern{Enter}');
    await screen.findByText('Notiz geändert (R-1)');
    await user.keyboard('{Control>}z{/Control}');
    await waitFor(() => expect(stored).toHaveLength(3));
    await answered();
    expect(stored[2]).toEqual({ id: 's1', key: 'note', next: 'Schrauben' });
    await user.keyboard('{Control>}z{/Control}');
    await waitFor(() => expect(stored).toHaveLength(4));
    expect(stored[3]).toEqual({ id: 's1', key: 'zone', next: 'n' });
  });
});

describe('leaving the list', () => {
  it.each([['Notiz', { note: 'Muttern ' }], ['Plätze', { places: 99 }], ['Miete', { fee: 9900 }], ['Seit', { since: '2026-05-05' }]] as const)('%s opened, read anew behind it and left untouched stores nothing', async (column, change) => {
    const user = userEvent.setup();
    show();
    await user.click(await cell(column));
    elsewhere(change);
    act(() => reread());
    await beside(user);
    await answered();
    expect(stored).toEqual([]);
  });

  it('a text with a blank at its end is not trimmed by looking at it', async () => {
    const user = userEvent.setup();
    elsewhere({ note: 'Schrauben ' });
    show();
    await cell('Notiz');
    act(() => reread());
    await user.click(await cell('Notiz'));
    await beside(user);
    await answered();
    expect(stored).toEqual([]);
  });

  it('typed over a value that changed meanwhile: said, not stored', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await cell('Plätze'));
    await user.clear(field('Plätze'));
    await user.type(field('Plätze'), '20');
    elsewhere({ places: 99 });
    act(() => reread());
    await user.keyboard('{Enter}');
    expect(await screen.findByText(/Hier steht seit eben ein anderer Wert: 99/)).toBeInTheDocument();
    expect(stored).toEqual([]);
  });

  it('what was typed is stored once by a press beside it', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await cell('Miete'));
    await user.clear(field('Miete'));
    await user.type(field('Miete'), '75');
    await beside(user);
    await waitFor(() => expect(stored).toEqual([{ id: 's1', key: 'fee', next: 7500 }]));
  });

  it.each([['Plätze', 'viele'], ['Miete', '12.345'], ['Seit', '32.13.2026']])('%s: what cannot be read brings the list back with the words, never silence', async (column, typed) => {
    const user = userEvent.setup();
    show();
    await user.click(await cell(column));
    await user.clear(field(column));
    await user.type(field(column), typed);
    await beside(user);
    expect(await screen.findByText(`«${typed}» lässt sich hier nicht lesen.`)).toBeInTheDocument();
    if (column !== 'Seit') expect(field(column)).toHaveValue(typed);
    expect(stored).toEqual([]);
  });

  it('a needed amount left empty says so', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await cell('Miete'));
    await user.clear(field('Miete'));
    await user.keyboard('{Enter}');
    expect(await screen.findByText('Dieses Feld darf nicht leer sein.')).toBeInTheDocument();
  });
});

describe('the rows after an answer', () => {
  it('are read again after a store and after a refusal, whose answer may have got lost', async () => {
    const user = userEvent.setup();
    answer = async () => { elsewhere({ zone: 's' }); return { ok: false, error: 'transport' } as Err; };
    show();
    await user.click(await cell('Zone'));
    await user.click(screen.getByRole('radio', { name: 'Süd' }));
    await waitFor(() => expect(reads).toBe(1));
    expect(await inTable().findByText('Süd')).toBeInTheDocument();
  });

  it('cannot be read: the change is said as stored, with its way back, and the list stands', async () => {
    const user = userEvent.setup();
    reading = () => ({ ok: false, error: 'transport' }) as Err;
    show();
    await user.click(await cell('Zone'));
    await user.click(screen.getByRole('radio', { name: 'Süd' }));
    expect(await screen.findByText(/Zone geändert \(R-1\)\. Die Liste liess sich danach nicht neu lesen/)).toBeInTheDocument();
    reading = () => null;
    await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(stored.map((s) => s.next)).toEqual(['s', 'n']));
  });

  it('a refusal for a row that left the list is said at the foot', async () => {
    const user = userEvent.setup();
    let done: (e: Err | null) => void = () => undefined;
    answer = () => new Promise((resolve) => { done = resolve; });
    show();
    await user.click(await cell('Zone'));
    await user.click(screen.getByRole('radio', { name: 'Süd' }));
    act(() => search('R-2'));
    await act(async () => done({ ok: false, error: 'not_found' } as Err));
    expect(await screen.findByText(/^Zone nicht geändert \(R-1\): /)).toBeInTheDocument();
  });
});

describe('what the rows say after the answer', () => {
  const south = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await cell('Zone'));
    await user.click(screen.getByRole('radio', { name: 'Süd' }));
  };

  it.each([['closed', () => elsewhere({ open: false })], ['gone', () => { engine = engine.filter((r) => r.id !== 's1'); }]])('refused because somebody else changed the row, %s by now: said at the foot, once', async (_, change) => {
    const user = userEvent.setup();
    answer = async () => { change(); return { ok: false, error: 'not_found' } as Err; };
    show();
    await south(user);
    expect(await screen.findByText(/^Zone nicht geändert \(R-1\): /)).toBeInTheDocument();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('a refusal the person read and closed is not said again when the row leaves', async () => {
    const user = userEvent.setup();
    answer = async () => ({ ok: false, error: 'not_found' }) as Err;
    show();
    await south(user);
    await screen.findByRole('alert');
    await user.keyboard('{Escape}');
    act(() => search('R-2'));
    await answered();
    expect(screen.queryByText(/Zone nicht geändert/)).toBeNull();
  });

  it('an answer that got lost over a change that was stored: said as stored, with its way back', async () => {
    const user = userEvent.setup();
    answer = async () => { elsewhere({ zone: 's' }); return { ok: false, error: 'transport_error' } as Err; };
    show();
    await south(user);
    expect(await screen.findByText('Zone geändert (R-1)')).toBeInTheDocument();
    expect(screen.queryByText(/nichts geändert/i)).toBeNull();
    answer = async () => null;
    await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
    expect(await inTable().findByText('Nord')).toBeInTheDocument();
  });

  it('an answer that got lost and no rows to look it up in: not known, and said so', async () => {
    const user = userEvent.setup();
    answer = async () => ({ ok: false, error: 'transport_error' }) as Err;
    reading = () => ({ ok: false, error: 'transport_error' }) as Err;
    show();
    await south(user);
    expect(await screen.findByRole('alert')).toHaveTextContent('weiss nicht, ob Zone (R-1) geändert ist');
  });

  it('taken back, but the rows could not be read after: said', async () => {
    const user = userEvent.setup();
    show();
    await south(user);
    const back = await screen.findByRole('button', { name: 'Rückgängig' });
    answer = async () => { reading = () => ({ ok: false, error: 'transport_error' }) as Err; return null; };
    await user.click(back);
    expect(await screen.findByText(/Zone zurückgenommen \(R-1\)\. Die Liste liess sich/)).toBeInTheDocument();
  });

  it('the rows cannot be read before taking back: said, nothing stored, and it can be tried again', async () => {
    const user = userEvent.setup();
    show();
    await south(user);
    await screen.findByRole('button', { name: 'Rückgängig' });
    reading = () => ({ ok: false, error: 'transport_error' }) as Err;
    await user.keyboard('{Control>}z{/Control}');
    expect(await screen.findByRole('alert')).not.toBeEmptyDOMElement();
    expect(stored).toHaveLength(1);
    reading = () => null;
    await user.keyboard('{Control>}z{/Control}');
    await waitFor(() => expect(stored).toHaveLength(2));
  });

  it('takes back by what the page says now, not by what it said when the change was made', async () => {
    const user = userEvent.setup();
    show();
    await south(user);
    await screen.findByRole('button', { name: 'Rückgängig' });
    act(() => newer());
    await user.keyboard('{Control>}z{/Control}');
    await waitFor(() => expect(stored).toHaveLength(2));
    expect(stored[1]?.by).toBe(1);
  });
});

describe('what is said when the cell is gone', () => {
  it('a figure that cannot be read, typed and left by the very press that filters the row away', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await cell('Miete'));
    await user.clear(field('Miete'));
    await user.type(field('Miete'), '12.345');
    const filters = () => search('R-2');
    document.body.addEventListener('click', filters, { once: true });
    await beside(user);
    expect(await screen.findByText('Miete nicht geändert (R-1): «12.345» lässt sich hier nicht lesen.')).toBeInTheDocument();
    expect(stored).toEqual([]);
  });

  it.each([['the rows cannot be read either', () => { reading = () => ({ ok: false, error: 'transport_error' }) as Err; }], ['the row is not among them', () => { engine = engine.filter((r) => r.id !== 's1'); }]])('no answer, and %s: never «nicht geändert»', async (_, change) => {
    const user = userEvent.setup();
    let done: () => void = () => undefined;
    answer = () => new Promise((resolve) => { done = () => { change(); resolve({ ok: false, error: 'transport_error' } as Err); }; });
    show();
    await user.click(await cell('Zone'));
    await user.click(screen.getByRole('radio', { name: 'Süd' }));
    act(() => search('R-2'));
    await act(async () => done());
    expect(await screen.findByRole('alert')).toHaveTextContent('weiss nicht, ob Zone (R-1) geändert ist');
    expect(screen.queryByText(/nicht geändert/)).toBeNull();
    expect(screen.queryByText(/nichts geändert/)).toBeNull();
  });

  it('a card left open in a row that is filtered away does not open by itself when the row is back', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await cell('Zone'));
    act(() => search('R-2'));
    await answered();
    act(() => search(''));
    await cell('Zone');
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('the press and the cursor', () => {
  const waits = () => {
    let done: (e: Err | null) => void = () => undefined;
    answer = (key) => (key === 'note' ? new Promise((resolve) => { done = resolve; }) : Promise.resolve(null));
    return (e: Err | null) => act(async () => done(e));
  };

  it('what cannot be read stays said when the value itself is pressed to close the card; the next press closes it', async () => {
    const user = userEvent.setup();
    show();
    const value = await cell('Miete');
    await user.click(value);
    await user.clear(field('Miete'));
    await user.type(field('Miete'), '12.345');
    await user.click(value);
    expect(await screen.findByText('«12.345» lässt sich hier nicht lesen.')).toBeInTheDocument();
    await user.click(value);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(stored).toEqual([]);
  });

  it('a refusal that comes late is said at the foot and leaves the cursor where the person types by now', async () => {
    const user = userEvent.setup();
    const done = waits();
    show();
    await user.click(await cell('Notiz'));
    await user.clear(field('Notiz'));
    await user.type(field('Notiz'), 'neu{Enter}{Escape}');
    await user.click(await cell('Plätze'));
    await user.clear(field('Plätze'));
    await user.type(field('Plätze'), '55');
    await done({ ok: false, error: 'not_found' } as Err);
    expect(await screen.findByText(/^Notiz nicht geändert \(R-1\): /)).toBeInTheDocument();
    await user.keyboard('0{Enter}');
    await waitFor(() => expect(stored).toHaveLength(2));
    expect(stored.map((s) => [s.key, s.next])).toEqual([['note', 'neu'], ['places', 550]]);
    // What was typed waits, and looking at it stores nothing.
    await user.click(await cell('Notiz'));
    expect(field('Notiz')).toHaveValue('neu');
    await beside(user);
    await answered();
    expect(stored).toHaveLength(2);
  });

  it('one open card: left with the keyboard while it stores, a refusal does not take the cursor back', async () => {
    const user = userEvent.setup();
    const done = waits();
    show();
    const places = await cell('Plätze');
    await user.click(await cell('Notiz'));
    await user.clear(field('Notiz'));
    await user.type(field('Notiz'), 'neu{Enter}');
    act(() => places.focus());
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('textbox', { name: 'Notiz' })).toBeNull();
    await user.clear(field('Plätze'));
    await user.type(field('Plätze'), '55');
    await done({ ok: false, error: 'not_found' } as Err);
    expect(await screen.findByText(/^Notiz nicht geändert \(R-1\): /)).toBeInTheDocument();
    await user.keyboard('0{Enter}');
    await waitFor(() => expect(stored.map((s) => [s.key, s.next])).toEqual([['note', 'neu'], ['places', 550]]));
  });

  it('one open card for two lists as well; words already read are not said again', async () => {
    const user = userEvent.setup();
    show({ two: true });
    const [first] = await screen.findAllByRole('button', { name: /^Miete ändern, R-1/ });
    const [, second] = await screen.findAllByRole('button', { name: /^Plätze ändern, R-1/ });
    await user.click(first as HTMLElement);
    await user.clear(field('Miete'));
    await user.type(field('Miete'), '12.345{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('«12.345» lässt sich hier nicht lesen.');
    act(() => (second as HTMLElement).focus());
    await user.keyboard('{Enter}');
    expect(screen.getAllByRole('textbox')).toEqual([field('Plätze')]);
    expect(screen.queryByText(/12\.345/)).toBeNull();
  });

  it('what cannot be read, left by pressing the next value: said at the foot, and the next card is open alone', async () => {
    const user = userEvent.setup();
    show();
    const places = await cell('Plätze');
    await user.click(await cell('Miete'));
    await user.clear(field('Miete'));
    await user.type(field('Miete'), '12.345');
    await user.click(places);
    expect(await screen.findByText('Miete nicht geändert (R-1): «12.345» lässt sich hier nicht lesen.')).toBeInTheDocument();
    expect(screen.getAllByRole('textbox')).toEqual([field('Plätze')]);
  });

  it('closed and opened again while it stores: the same act, no second store, and the field keeps the text', async () => {
    const user = userEvent.setup();
    const done = waits();
    show();
    await user.click(await cell('Notiz'));
    await user.type(field('Notiz'), ' M6{Enter}{Escape}');
    await user.click(await cell('Notiz'));
    expect(field('Notiz')).toHaveValue('Schrauben M6');
    await user.type(field('Notiz'), 'x{Enter}');
    expect(field('Notiz')).toHaveValue('Schrauben M6');
    expect(stored).toHaveLength(1);
    await done(null);
    expect(await inTable().findByText('Schrauben M6')).toBeInTheDocument();
  });

  it('a list that has left the page says nothing over the lines of another', async () => {
    const user = userEvent.setup();
    const done = waits();
    show({ two: true });
    await user.click((await screen.findAllByRole('button', { name: /^Notiz ändern, R-1/ }))[1] as HTMLElement);
    await user.type(field('Notiz'), ' M6{Enter}{Escape}');
    act(() => leave());
    await user.click(await cell('Zone'));
    await user.click(screen.getByRole('radio', { name: 'Süd' }));
    await screen.findByText('Zone geändert (R-1)');
    await done(null);
    await answered();
    expect(screen.getByText('Zone geändert (R-1)')).toBeInTheDocument();
  });
});

describe('two lists on a page', () => {
  it('only the newest line shows, and a refused way back does not lie in the way of the change before it', async () => {
    const user = userEvent.setup();
    show({ two: true });
    await user.click((await screen.findAllByRole('button', { name: /^Zone ändern, R-1/ }))[0] as HTMLElement);
    await user.click(screen.getByRole('radio', { name: 'Ohne' }));
    await screen.findByText('Zone geändert (R-1)');
    await user.click((await screen.findAllByRole('button', { name: /^Plätze ändern, R-1/ }))[1] as HTMLElement);
    await user.clear(field('Plätze'));
    await user.type(field('Plätze'), '20{Enter}');
    await screen.findByText('Plätze geändert (R-1)');
    expect(screen.queryByText('Zone geändert (R-1)')).toBeNull();
    answer = async (key) => (key === 'places' ? ({ ok: false, error: 'not_found' } as Err) : null);
    await user.keyboard('{Control>}z{/Control}');
    await screen.findByRole('alert');
    await user.keyboard('{Control>}z{/Control}');
    await waitFor(() => expect(stored.at(-1)).toMatchObject({ key: 'zone', next: 'n' }));
    expect(await screen.findByText('Zurückgenommen: Zone geändert (R-1)')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('plain text', () => {
  it('an amount below zero, where the column takes none', async () => {
    elsewhere({ fee: -1050 });
    show();
    await cell('Zone');
    act(() => reread());
    expect(screen.queryByRole('button', { name: /^Miete ändern/ })).toBeNull();
  });

  it('without the right no cell can be changed', async () => {
    show({ rights: ['read_master_data'] });
    await screen.findByText('Schrauben');
    await answered();
    expect(screen.queryByRole('button', { name: / ändern, / })).toBeNull();
  });

  it('a closed row and the column that names the row', async () => {
    show();
    await cell('Zone');
    expect(screen.queryByRole('button', { name: /ändern, R-2/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Regal ändern, R-1' })).toBeNull();
  });

  it('with the setting off', async () => {
    show({ prefs: { 'tables.edit_cells': 'off' } });
    await screen.findByText('Schrauben');
    await answered();
    expect(screen.queryByRole('button', { name: / ändern, / })).toBeNull();
  });
});

it('a screen reader hears the value, and there is no accessibility violation', async () => {
  const { container } = show();
  expect(await cell('Zone')).toHaveAccessibleName('Zone ändern, R-1: Nord');
  expect(await axe(container)).toHaveNoViolations();
});
