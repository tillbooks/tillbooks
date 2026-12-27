/**
 * The attacks of the non-author critic on `prefsEarly.test.tsx` (24.12.2026): what a person does while `prefs_list` is
 * out, in every order it can meet a reset, a refusal, a second read, an old browser value and another company.
 * SYNTHETIC BY CONSTRUCTION: invented tables, widths and views.
 */
import { act, renderHook } from '@testing-library/react';
import { StrictMode, type ReactNode } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO, DEMO_PREF } from '../../test-support/workspaceDemo';
import { I18nProvider } from '../i18n';
import { PREF_DEFS, prefDef } from '../../../src/core/customization/prefDefs/index.js';
import { useMenuLayout, useRailPrefs, importLegacyNavPrefs, resetNavPrefsForTests } from '../app/nav-prefs';
import { WorkspaceProvider, useWorkspace as useCompany } from '../app/workspace';
import { useWorkspace } from '../components/workspace/useWorkspace';
import { useHiddenGroups } from '../surfaces/Items/FormHide';
import { TillClient } from './client';
import { TillClientProvider } from './client-context';
import { COLUMNS_PREF, useColumnLayout, type LayoutColumn } from './columnLayout';
import { COLUMN_WIDTHS_PREF, useColumnWidths } from './columnWidths';
import { PrefsProvider, PrefsStore, WHOLE_PREFS, resetPrefsModuleForTests, usePrefsStore, type PrefValue } from './prefs';

const COLUMNS: LayoutColumn[] = ['nr', 'date', 'note', 'amount'].map((key) => ({ key, label: key }));
type G = { open: () => void; p: Promise<void> };
const gate = (): G => { let open = () => undefined as void; const p = new Promise<void>((r) => (open = r)); return { open, p }; };

/** Answers each list with what stood when it was asked; list n waits for gates[n]. */
function engine(stored: Record<string, PrefValue>, o: { lists?: G[]; refuse?: number[]; reset?: G } = {}) {
  const sets: { key: string; value: any }[] = [];
  const log: string[] = [];
  let n = 0;
  const client = new TillClient((async (name: string, input: any) => {
    log.push(name);
    if (name === 'prefs_list') {
      const at = n++;
      const prefs = ['nav.rail', 'nav.menu_layout', 'nav.expanded', 'nav.favourites', 'forms.hidden_groups', 'area.layout', COLUMNS_PREF, COLUMN_WIDTHS_PREF].map((key) => ({ ...prefDef(key), key, value: structuredClone(stored[key] ?? prefDef(key)!.default), isDefault: !(key in stored), area: { id: 'x' } }));
      await o.lists?.[at]?.p;
      if (o.refuse?.includes(at)) return { status: 500, body: { ok: false, error: 'internal' } };
      return { status: 200, body: { ok: true, prefs } };
    }
    if (name === 'prefs_reset') { delete stored[input.key]; await o.reset?.p; return { status: 200, body: { ok: true } }; }
    if (name !== 'prefs_set') return { status: 404, body: { ok: false, error: 'unknown_action' } };
    sets.push({ key: input.key, value: input.value });
    stored[input.key] = input.value;
    return { status: 200, body: { ok: true, key: input.key, value: input.value, isDefault: false } };
  }) as any);
  const mk = (ws = 'ws_test') => new PrefsStore(client, ws, { useCache: false });
  const store = mk();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <I18nProvider initialLocale="de-CH"><TillClientProvider client={client}><WorkspaceProvider initialId="ws_test"><PrefsProvider store={store}>{children}</PrefsProvider></WorkspaceProvider></TillClientProvider></I18nProvider>
  );
  return { sets, log, stored, store, mk, client, wrapper };
}
const settle = (ms = 5) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
beforeEach(() => { localStorage.clear(); resetPrefsModuleForTests(); resetNavPrefsForTests(); });

describe('while the first read is out', () => {
  it('rail: a drag before the read leaves the rail open at that width', async () => {
    const g = gate(); const e = engine({ 'nav.rail': { width: 320, collapsed: true } }, { lists: [g] });
    const { result } = renderHook(() => useRailPrefs(), { wrapper: e.wrapper });
    await settle();
    act(() => result.current.setWidth(300));
    await settle(500); g.open(); await settle();
    expect(e.stored['nav.rail']).toEqual({ width: 300, collapsed: false });
  });
  it('rail: reset before the read', async () => {
    const g = gate(); const e = engine({ 'nav.rail': { width: 320, collapsed: true } }, { lists: [g] });
    const { result } = renderHook(() => useRailPrefs(), { wrapper: e.wrapper });
    await settle(); act(() => result.current.reset()); await settle(); g.open(); await settle();
    expect(e.stored['nav.rail']).toEqual({ width: 278, collapsed: false });
  });
  it('legacy import does not overwrite a waiting choice', async () => {
    const g = gate(); const e = engine({}, { lists: [g] });
    localStorage.setItem('till-nav-expanded:ws_test', JSON.stringify({ old: true }));
    void importLegacyNavPrefs('ws_test');
    void e.store.load(); await settle();
    void e.store.set('nav.expanded', { banking: true });
    await settle(); g.open(); await settle();
    expect(e.stored['nav.expanded']).toMatchObject({ banking: true });
  });
  it('a first read refused while a choice waits is asked once more', async () => {
    const g = gate(); const e = engine({ [COLUMNS_PREF]: { other: { on: ['x'], off: [] } } }, { lists: [g], refuse: [0] });
    const { result } = renderHook(() => useColumnLayout('mine', COLUMNS), { wrapper: e.wrapper });
    await settle(); act(() => result.current.toggle('note')); g.open(); await settle(20);
    expect(e.log.filter((x) => x === 'prefs_list')).toHaveLength(2);
    expect(e.sets).toHaveLength(1);
  });
  it('same, through set of a map', async () => {
    const g = gate(); const e = engine({ 'forms.hidden_groups': { contact: ['bank'] } }, { lists: [g], refuse: [0] });
    void e.store.load(); void e.store.set('forms.hidden_groups', { asset: ['vat'] }); g.open(); await settle(20);
    expect(e.stored['forms.hidden_groups']).toMatchObject({ asset: ['vat'] });
  });
  it('reset, then a set, before the read', async () => {
    const g = gate(), r = gate(); const e = engine({ 'forms.hidden_groups': { contact: ['bank'] } }, { lists: [g], reset: r });
    void e.store.load(); void e.store.reset('forms.hidden_groups'); void e.store.set('forms.hidden_groups', { asset: ['vat'] });
    await settle(); g.open(); await settle(); r.open(); await settle();
    expect(e.stored['forms.hidden_groups']).toEqual({ asset: ['vat'] });
  });
  const ARR = { cur: 'v1', views: [{ id: 'v1', name: 'Mein Blatt', b: [], f: [] }] } as unknown as PrefValue;
  it('useWorkspace: one early change keeps the named views', async () => {
    const g = gate(); const e = engine({ [DEMO_PREF]: ARR }, { lists: [g] });
    const { result } = renderHook(() => useWorkspace(DEMO_PREF, DEMO), { wrapper: e.wrapper });
    await settle(); act(() => result.current.pin(DEMO.startFields[0]!, false)); await settle(); g.open(); await settle();
    expect((e.stored[DEMO_PREF] as any).views).toHaveLength(1);
  });
  it('useWorkspace: two early changes keep the named views', async () => {
    const g = gate(); const e = engine({ [DEMO_PREF]: ARR }, { lists: [g] });
    const { result } = renderHook(() => useWorkspace(DEMO_PREF, DEMO), { wrapper: e.wrapper });
    await settle(); act(() => result.current.pin(DEMO.startFields[0]!, false)); act(() => result.current.pin(DEMO.startFields[1]!, false)); await settle(); g.open(); await settle();
    expect((e.stored[DEMO_PREF] as any).views).toHaveLength(1);
  });
  it('useWorkspace: an early change taken back leaves what was stored, whenever it is taken back', async () => {
    for (const early of [true, false]) {
      const g = gate(); const e = engine({ [DEMO_PREF]: structuredClone(ARR) }, { lists: [g] });
      const { result, unmount } = renderHook(() => useWorkspace(DEMO_PREF, DEMO), { wrapper: e.wrapper });
      await settle(); act(() => result.current.pin(DEMO.startFields[0]!, false));
      if (early) act(() => result.current.undo());
      g.open(); await settle();
      if (!early) act(() => result.current.undo());
      await settle();
      expect((e.stored[DEMO_PREF] as any).views).toHaveLength(1);
      expect((e.stored[DEMO_PREF] as any).cur).toBe('v1');
      unmount();
    }
  });
  it('item form: hidden groups of the same form stay', async () => {
    const g = gate(); const e = engine({ 'forms.hidden_groups': { item: ['prices'], contact: ['bank'] } }, { lists: [g] });
    const { result } = renderHook(() => useHiddenGroups(), { wrapper: e.wrapper });
    await settle(); act(() => result.current.hide('stock', true)); await settle(); g.open(); await settle();
    expect(e.stored['forms.hidden_groups']).toEqual({ item: ['prices', 'stock'], contact: ['bank'] });
  });
  it('menu: hidden pages stay when another is hidden early', async () => {
    const g = gate(); const e = engine({ 'nav.menu_layout': { v: 1, hidden: ['journal'] } }, { lists: [g] });
    const { result } = renderHook(() => useMenuLayout(), { wrapper: e.wrapper });
    await settle(); act(() => result.current.setLayout((l) => ({ ...l, hidden: [...l.hidden, 'accounts'] }))); await settle(); g.open(); await settle();
    expect((e.stored['nav.menu_layout'] as any).hidden).toEqual(expect.arrayContaining(['journal', 'accounts']));
  });
  it('a drag that holds the other columns (DataTable without a list) keeps their stored widths', async () => {
    const g = gate(); const e = engine({ [COLUMN_WIDTHS_PREF]: { mine: { a: 120, b: 200 } } }, { lists: [g] });
    const { result } = renderHook(() => useColumnWidths('mine', ['a', 'b']), { wrapper: e.wrapper });
    await settle(); act(() => { result.current.hold({ b: 150 }); result.current.setWidth('a', 180); result.current.flush(); }); await settle(); g.open(); await settle();
    expect(e.stored[COLUMN_WIDTHS_PREF]).toEqual({ mine: { a: 180, b: 200 } });
  });
  it('the width just drawn stays on screen while the read is out', async () => {
    const g = gate(); const e = engine({}, { lists: [g] });
    const { result } = renderHook(() => useColumnWidths('mine', ['a', 'b']), { wrapper: e.wrapper });
    await settle(); act(() => result.current.setWidth('a', 180)); act(() => result.current.flush()); await settle();
    expect(result.current.widths).toEqual({ a: 180 });
  });
  it('a column toggled is on screen while the read is out', async () => {
    const g = gate(); const e = engine({}, { lists: [g] });
    const { result } = renderHook(() => useColumnLayout('mine', COLUMNS), { wrapper: e.wrapper });
    await settle(); act(() => result.current.toggle('note')); await settle();
    expect(result.current.shown).not.toContain('note');
  });
  it('two steps with the arrow before the read are two steps', async () => {
    const g = gate(); const e = engine({}, { lists: [g] });
    const { result } = renderHook(() => useColumnLayout('mine', COLUMNS), { wrapper: e.wrapper });
    await settle();
    const step = () => act(() => { const k = result.current.entries.map((x) => x.key); result.current.move('nr', k[k.indexOf('nr') + 1]!); });
    step(); step(); await settle(); g.open(); await settle();
    expect(result.current.entries.map((x) => x.key)).toEqual(['date', 'note', 'nr', 'amount']);
  });
  it('another company opened: a choice for every company goes along, one for this company stays with it', async () => {
    const g0 = gate(), g1 = gate();
    const e = engine({}, { lists: [g0, g1] });
    const { result } = renderHook(() => ({ store: usePrefsStore()!, go: useCompany().setWorkspaceId }), {
      wrapper: ({ children }) => (
        <TillClientProvider client={e.client}><WorkspaceProvider initialId="ws_a"><PrefsProvider>{children}</PrefsProvider></WorkspaceProvider></TillClientProvider>
      ),
    });
    await settle();
    const a = result.current.store;
    act(() => { void a.set('area.layout', { sales: [] }); void a.set('forms.hidden_groups', { asset: ['vat'] }); });
    act(() => result.current.go('ws_b'));
    const b = result.current.store;
    expect(b).not.toBe(a);
    expect(b.value('area.layout')).toEqual({ sales: [] });
    expect(b.value('forms.hidden_groups')).toEqual({});
    g0.open(); g1.open(); await settle();
    await act(async () => void (await b.set('area.layout', (now) => ({ ...(now as object), purchasing: [] }) as unknown as PrefValue)));
    expect(e.stored['area.layout']).toEqual({ sales: [], purchasing: [] });
    expect(e.stored['forms.hidden_groups']).toEqual({ asset: ['vat'] });
    expect(e.log.filter((x) => x === 'prefs_list')).toHaveLength(2);
  });
  it('a set taken back by a reset answers', async () => {
    const g = gate(); const e = engine({}, { lists: [g] });
    void e.store.load(); let done = false; void e.store.set('forms.hidden_groups', { asset: ['vat'] }).then(() => (done = true));
    void e.store.reset('forms.hidden_groups'); g.open(); await settle(20);
    expect(done).toBe(true);
  });
  it('StrictMode, set in idle: one write', async () => {
    const e = engine({ [COLUMNS_PREF]: { other: { on: ['x'], off: [] } } });
    const { result } = renderHook(() => useColumnLayout('mine', COLUMNS), { wrapper: ({ children }) => <StrictMode>{e.wrapper({ children })}</StrictMode> });
    act(() => result.current.toggle('note')); await settle();
    expect(e.sets).toHaveLength(1); expect(e.sets[0]!.value.other).toBeDefined();
  });
  it('a good first answer counts when a second read, asked meanwhile, is refused', async () => {
    const g0 = gate(), g1 = gate(); const e = engine({ 'forms.hidden_groups': { contact: ['bank'] } }, { lists: [g0, g1], refuse: [1] });
    void e.store.load(); void e.store.set('forms.hidden_groups', { asset: ['vat'] }); void e.store.load();
    g0.open(); await settle(); g1.open(); await settle(20);
    expect(e.stored['forms.hidden_groups']).toMatchObject({ asset: ['vat'] });
  });
});

it('every preference that is an object says whether its entries stand for themselves', () => {
  const objects = PREF_DEFS.filter((d) => d.schema.type === 'json' && d.schema.root === 'object').map((d) => d.key);
  const entries = ['appearance.box_sizes', 'area.layout', 'bank.column_widths', 'forms.hidden_groups', 'nav.expanded', 'nav.sections', 'purchasing.order_tabs', 'tables.column_widths', 'tables.columns', 'tables.open_view'];
  expect([...entries, ...WHOLE_PREFS].sort()).toEqual([...objects].sort());
});
