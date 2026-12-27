/**
 * The second round of the non-author critic on early choices (24.12.2026): the arranged pages, favourites, two companies.
 * SYNTHETIC BY CONSTRUCTION: invented views, widths and pins.
 */
import { act, renderHook } from '@testing-library/react';
import { type ReactNode } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { DEMO } from '../../test-support/workspaceDemo';
import { I18nProvider } from '../i18n';
import { prefDef } from '../../../src/core/customization/prefDefs/index.js';
import { useNavFavourites, useRailPrefs, useNavSections, resetNavPrefsForTests } from '../app/nav-prefs';
import { WorkspaceProvider, useWorkspace as useCompany } from '../app/workspace';
import { useWorkspace } from '../components/workspace/useWorkspace';
import { boxesOf, packed, startBox } from '../components/workspace/grid';
import { TillClient } from './client';
import { TillClientProvider } from './client-context';
import { COLUMNS_PREF, useColumnLayout, type LayoutColumn } from './columnLayout';
import { COLUMN_WIDTHS_PREF } from './columnWidths';
import { PrefsProvider, PrefsStore, resetPrefsModuleForTests, usePrefsStore, type PrefValue } from './prefs';

type G = { open: () => void; p: Promise<void> };
const gate = (): G => { let open = () => undefined as void; const p = new Promise<void>((r) => (open = r)); return { open, p }; };
const KEYS = ['nav.rail', 'nav.menu_layout', 'nav.expanded', 'nav.sections', 'nav.favourites', 'forms.hidden_groups', 'area.layout', 'items.page_arrangement', 'items.list_columns', COLUMNS_PREF, COLUMN_WIDTHS_PREF];
function engine(stored: Record<string, PrefValue>, o: { lists?: G[]; refuse?: number[]; refuseKey?: string[]; cache?: boolean } = {}) {
  const sets: { key: string; value: any; ws: string }[] = []; const log: string[] = []; let n = 0;
  const client = new TillClient((async (name: string, input: any) => {
    log.push(name);
    if (name === 'prefs_list') {
      const at = n++;
      const prefs = KEYS.map((key) => ({ ...prefDef(key), key, value: structuredClone(stored[key] ?? prefDef(key)!.default), isDefault: !(key in stored), area: { id: 'x' } }));
      await o.lists?.[at]?.p;
      if (o.refuse?.includes(at)) return { status: 500, body: { ok: false, error: 'internal' } };
      return { status: 200, body: { ok: true, prefs } };
    }
    if (name === 'prefs_reset') { delete stored[input.key]; return { status: 200, body: { ok: true } }; }
    if (name !== 'prefs_set') return { status: 404, body: { ok: false, error: 'unknown_action' } };
    if (o.refuseKey?.includes(input.key)) return { status: 422, body: { ok: false, error: 'invalid_value' } };
    sets.push({ key: input.key, value: input.value, ws: input.workspaceId }); stored[input.key] = structuredClone(input.value);
    return { status: 200, body: { ok: true, key: input.key, value: input.value, isDefault: false } };
  }) as any);
  const store = new PrefsStore(client, 'ws_test', { useCache: o.cache === true });
  const wrapper = ({ children }: { children: ReactNode }) => (<I18nProvider initialLocale="de-CH"><MemoryRouter><TillClientProvider client={client}><WorkspaceProvider initialId="ws_test"><PrefsProvider store={store}>{children}</PrefsProvider></WorkspaceProvider></TillClientProvider></MemoryRouter></I18nProvider>);
  const own = ({ children }: { children: ReactNode }) => (<I18nProvider initialLocale="de-CH"><MemoryRouter><TillClientProvider client={client}><WorkspaceProvider initialId="ws_a"><PrefsProvider>{children}</PrefsProvider></WorkspaceProvider></TillClientProvider></MemoryRouter></I18nProvider>);
  return { sets, log, stored, store, client, wrapper, own };
}
const settle = (ms = 5) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
beforeEach(() => { localStorage.clear(); resetPrefsModuleForTests(); resetNavPrefsForTests(); });
const PA = 'items.page_arrangement';

describe('while the first read is out, second round', () => {
  it('favourite dragged by index over a stale cache moves the one dragged', async () => {
    const ids = ['journal', 'accounts', 'bills'];
    localStorage.setItem('till-prefs-cache', JSON.stringify({ v: 1, person: {}, ws: { ws_test: { 'nav.favourites': ids.map((navId) => ({ navId })) } } }));
    const g = gate(); const e = engine({ 'nav.favourites': ['mwst', ...ids].map((navId) => ({ navId })) as any }, { lists: [g], cache: true });
    const { result } = renderHook(() => useNavFavourites(), { wrapper: e.wrapper });
    await settle(); expect(result.current.favourites.map((f) => f.navId)).toEqual(ids);
    act(() => result.current.reorder(0, 2)); await settle(); g.open(); await settle();
    const now = (e.stored['nav.favourites'] as any).map((f: any) => f.navId);
    expect(now.indexOf('journal')).toBeGreaterThan(now.indexOf('bills'));
  });
  it('favourites after two refused reads: a second pin keeps the stored ones', async () => {
    const e = engine({ 'nav.favourites': [{ navId: 'journal' }] as any }, { refuse: [0, 1] });
    const { result } = renderHook(() => useNavFavourites(), { wrapper: e.wrapper });
    await settle(); act(() => result.current.pin('accounts')); await settle(); act(() => result.current.pin('bills')); await settle();
    expect(JSON.stringify(e.stored['nav.favourites'])).toContain('journal');
  });
  const BOXES = () => { const s = DEMO.boxes.map(startBox); return s.map((b, i) => (i === 0 ? { ...b, off: true } : b)); };
  const VIEW = () => ({ cur: 'v1', views: [{ id: 'v1', name: 'Mein Blatt', b: boxesOf(BOXES().map(packed), DEMO.boxes).map(packed), f: [...DEMO.startFields] }] }) as unknown as PrefValue;
  it('a box moved before the read leaves the other boxes of the open named view', async () => {
    const g = gate(); const e = engine({ [PA]: VIEW() }, { lists: [g] });
    const was = JSON.stringify((e.stored[PA] as any).views[0].b[0]);
    const { result } = renderHook(() => useWorkspace(PA, DEMO), { wrapper: e.wrapper });
    await settle(); act(() => { const b = [...result.current.now.boxes]; b[1] = { ...b[1]!, y: b[1]!.y + 20 }; result.current.setBoxes(b, 'moved' as any, 'x'); }); await settle(); g.open(); await settle();
    const after = JSON.stringify((e.stored[PA] as any).views[0].b[0]);
    expect(after).toBe(was);
  });
  it('a view kept and removed again before the read removes that one only', async () => {
    const g = gate(); const e = engine({ [PA]: VIEW() }, { lists: [g] });
    const { result } = renderHook(() => useWorkspace(PA, DEMO), { wrapper: e.wrapper });
    await settle(); act(() => void result.current.keepView('Neu')); await settle(); act(() => result.current.removeView(result.current.view)); await settle(); g.open(); await settle();
    const names = ((e.stored[PA] as any).views ?? []).map((v: any) => v.name);
    expect(names).toEqual(['Mein Blatt']);
  });
  it('two early changes, then another company: both are kept', async () => {
    const g0 = gate(), g1 = gate(); const e = engine({}, { lists: [g0, g1] });
    const { result } = renderHook(() => ({ w: useWorkspace(PA, DEMO), go: useCompany().setWorkspaceId }), { wrapper: e.own });
    await settle(); const [a, b] = DEMO.startFields as string[];
    act(() => result.current.w.pin(a!, false)); act(() => result.current.w.pin(b!, false)); act(() => result.current.go('ws_b'));
    await settle(); g0.open(); await settle(); g1.open(); await settle(20);
    const f = (e.stored[PA] as any)?.start?.f; expect(f).not.toContain(a); expect(f).not.toContain(b);
    expect(result.current.w.now.fields).not.toContain(a); expect(result.current.w.now.fields).not.toContain(b);
  });
  it('same, next answers first', async () => {
    const g0 = gate(), g1 = gate(); const e = engine({}, { lists: [g0, g1] });
    const { result } = renderHook(() => ({ w: useWorkspace(PA, DEMO), go: useCompany().setWorkspaceId }), { wrapper: e.own });
    await settle(); const [a, b] = DEMO.startFields as string[];
    act(() => result.current.w.pin(a!, false)); act(() => result.current.w.pin(b!, false)); act(() => result.current.go('ws_b'));
    await settle(); g1.open(); await settle(); g0.open(); await settle(20);
    const f = (e.stored[PA] as any)?.start?.f; expect(f).not.toContain(a); expect(f).not.toContain(b);
  });
  it('one of two keys refused: the other is kept, the refused goes back', async () => {
    const cols: LayoutColumn[] = ['name', 'supplier', 'cost'].map((key) => ({ key, label: key }));
    const g = gate(); const e = engine({ 'items.list_columns': ['cost'] }, { lists: [g], refuseKey: ['items.list_columns'] });
    const { result } = renderHook(() => useColumnLayout('items', cols, { choice: { pref: 'items.list_columns', of: ['supplier', 'cost'] } }), { wrapper: e.wrapper });
    await settle(); act(() => result.current.toggle('supplier')); await settle(); g.open(); await settle();
    expect(e.store.value('items.list_columns')).toEqual(['cost']); expect(e.store.error('items.list_columns')?.error).toBe('invalid_value'); expect(e.stored[COLUMNS_PREF]).toBeDefined();
  });
  it('through no company at all: the act is written and the next store has it', async () => {
    const g0 = gate(), g1 = gate(); const e = engine({ 'area.layout': { sales: [] } }, { lists: [g0, g1] });
    const { result } = renderHook(() => ({ s: usePrefsStore()!, go: useCompany().setWorkspaceId as (x: any) => void }), { wrapper: e.own });
    await settle(); const a = result.current.s;
    act(() => void a.set('area.layout', { purchasing: [] })); act(() => result.current.go(null)); act(() => result.current.go('ws_b'));
    await settle(); g0.open(); await settle(); g1.open(); await settle();
    await act(async () => void (await result.current.s.set('area.layout', { ...(result.current.s.value('area.layout') as any), stock: [] })));
    expect(Object.keys(e.stored['area.layout'] as object).sort()).toEqual(['purchasing', 'sales', 'stock']);
  });
  it('sections folded twice, rail collapse on stored width', async () => {
    const g = gate(); const e = engine({ 'nav.sections': { menu: true }, 'nav.rail': { width: 320, collapsed: false } }, { lists: [g] });
    const { result } = renderHook(() => ({ s: useNavSections(), r: useRailPrefs() }), { wrapper: e.wrapper });
    await settle(); act(() => result.current.s.toggleSection('favourites')); act(() => result.current.s.toggleSection('favourites')); act(() => result.current.r.setCollapsed(true)); await settle(); g.open(); await settle();
    expect(e.stored['nav.sections']).toEqual({ menu: true }); expect(e.stored['nav.rail']).toEqual({ width: 320, collapsed: true });
  });
  it('a third read refused while the second one is good', async () => {
    const g = [gate(), gate(), gate()]; const e = engine({ 'forms.hidden_groups': { contact: ['bank'] } }, { lists: g, refuse: [0, 2] });
    void e.store.load(); void e.store.set('forms.hidden_groups', { asset: ['vat'] }); g[0]!.open(); await settle(); void e.store.load(); g[1]!.open(); await settle(); g[2]!.open(); await settle(20);
    expect(e.stored['forms.hidden_groups']).toMatchObject({ asset: ['vat'], contact: ['bank'] });
  });
});
