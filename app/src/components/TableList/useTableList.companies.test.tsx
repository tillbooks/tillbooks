/** One person, two companies: the list stays mounted while the company changes, and the chosen columns hold for both. */
import { useMemo, useState } from 'react';
import { act, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it } from 'vitest';

import { ITEM_LIST_COLUMNS, ITEM_LIST_COLUMNS_BEFORE } from '../../../../src/core/customization/prefDefs/items.js';
import { PREF_DEFS } from '../../../../src/core/customization/prefDefs/index.js';
import { useWorkspace, WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { useMountedLists, type ColumnLayoutApi } from '../../lib/columnLayout';
import { PrefsProvider, resetPrefsModuleForTests } from '../../lib/prefs';
import { useTableList, type TableColumn, type TableList } from './index';

type Row = Record<string, string | null> & { id: string };
type Setup = { empty?: string; without?: string };
type Person = Record<string, unknown>;

const LIST = 'items.list_columns';
const KEYS = ['sku', 'category', 'unit', 'stock', 'margin', 'quantity', 'turnover', 'price', 'tax_code'];
const CHOICE = { pref: LIST, of: ITEM_LIST_COLUMNS as readonly string[], before: ITEM_LIST_COLUMNS_BEFORE as readonly string[] };

let list: TableList<Row>;
let gear: ColumnLayoutApi;
let go: (company: string) => void;
let set: (setup: Setup) => void;

function Page({ first }: { first: Setup }) {
  const [setup, setSetup] = useState(first);
  set = setSetup;
  go = useWorkspace().setWorkspaceId as (company: string) => void;
  gear = useMountedLists()[0]?.api as ColumnLayoutApi;
  const columns = useMemo((): TableColumn<Row>[] => [{ key: 'name', header: 'Artikel', name: true }, ...KEYS.filter((key) => key !== setup.without).map((key) => ({ key, header: key }))], [setup]);
  const rows = useMemo(() => ['a', 'b'].map((id): Row => ({ id, name: id, ...Object.fromEntries(KEYS.map((key) => [key, key === setup.empty ? null : key + id])) })), [setup]);
  list = useTableList<Row>({ id: 'items', rowKey: (row) => row.id, loads: 'all', rows, columns, choice: CHOICE });
  return null;
}

const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 5))));
const shown = () => list.columns.map((column) => column.key);

function open(person: Person, setup: Setup = {}, read: Promise<void> = Promise.resolve()) {
  const client = new TillClient((async (verb: string, input: { key: string; value: unknown }) => {
    if (verb === 'prefs_list') {
      await read;
      return { status: 200, body: { ok: true, prefs: PREF_DEFS.map((def) => ({ ...def, value: structuredClone(person[def.key] ?? def.default), isDefault: !(def.key in person) })) } };
    }
    if (verb !== 'prefs_set') return { status: 404, body: { ok: false, error: 'unknown_action' } };
    person[input.key] = structuredClone(input.value);
    return { status: 200, body: { ok: true, key: input.key, value: input.value, isDefault: false } };
  }) as never);
  render(
    <TillClientProvider client={client}>
      <I18nProvider initialLocale="de-CH">
        <WorkspaceProvider initialId="ws_a">
          <MemoryRouter>
            <PrefsProvider>
              <Page first={setup} />
            </PrefsProvider>
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  resetPrefsModuleForTests();
});

it('the company changes, the list does not: a column switched on in the list, then one in the gear, both show', async () => {
  open({});
  await settle();
  act(() => go('ws_b'));
  await settle();
  act(() => list.layout.toggle('margin'));
  await settle();
  expect(shown()).toContain('margin');
  act(() => gear.toggle('quantity'));
  await settle();
  expect(shown()).toContain('quantity');
});

it('a click in a company without the margin leaves the margin chosen for the others', async () => {
  const person: Person = { [LIST]: ['sku', 'margin', 'price'] };
  open(person);
  await settle();
  act(() => {
    go('ws_b');
    set({ without: 'margin' });
  });
  await settle();
  expect(shown()).not.toContain('margin');
  act(() => list.layout.toggle('unit'));
  await settle();
  expect(shown()).toContain('unit');
  act(() => {
    go('ws_a');
    set({});
  });
  await settle();
  expect(shown()).toEqual(expect.arrayContaining(['unit', 'margin']));
});

it('an empty column the person placed first keeps its place through a click on another one before the choices are read', async () => {
  let answer = () => undefined as void;
  const read = new Promise<void>((done) => (answer = done));
  open(
    { [LIST]: ['category', 'sku', 'price'], 'tables.columns': { items: { on: ['category', 'name', 'sku', 'price'], off: ['unit', 'stock', 'margin', 'quantity', 'turnover', 'tax_code'] } } },
    { empty: 'category' },
    read,
  );
  await settle();
  act(() => list.layout.toggle('unit'));
  await settle();
  answer();
  await settle();
  expect(shown()[0]).toBe('category');
});
