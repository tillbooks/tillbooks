/** The fourth round of the non-author critic (24.12.2026): choices given up, reset, two companies. SYNTHETIC BY CONSTRUCTION. */
import { act, renderHook } from '@testing-library/react';
import { type ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it } from 'vitest';
import { DEMO } from '../../test-support/workspaceDemo';
import { I18nProvider } from '../i18n';
import { PREF_DEFS } from '../../../src/core/customization/prefDefs/index.js';
import { useMenuLayout, useNavFavourites, resetNavPrefsForTests } from '../app/nav-prefs';
import { useWorkspace as useCompany, WorkspaceProvider } from '../app/workspace';
import { useWorkspace } from '../components/workspace/useWorkspace';
import { TillClient } from './client';
import { TillClientProvider } from './client-context';
import { PrefsProvider, PrefsStore, resetPrefsModuleForTests } from './prefs';
const PA = 'items.page_arrangement';
type At = { lists?: number; sets?: number; setGate?: Promise<void>; listGate?: Record<string, Promise<void>> };
function engine(stored: Record<string, any>, at: At, own = false) {
  const client = new TillClient((async (name: string, input: any) => {
    const ws = input?.workspaceId ?? ''; const k = (key: string) => (own ? `${ws}:${key}` : key);
    if (name === 'prefs_list') { await at.listGate?.[ws]; if ((at.lists ?? 0) > 0) { at.lists!--; return { status: 500, body: { ok: false, error: 'internal' } }; } return { status: 200, body: { ok: true, prefs: PREF_DEFS.map((d) => ({ ...d, value: structuredClone(stored[k(d.key)] ?? d.default), isDefault: !(k(d.key) in stored) })) } }; }
    if (name !== 'prefs_set' && name !== 'prefs_reset') return { status: 404, body: { ok: false, error: 'unknown_action' } };
    const no = (at.sets ?? 0) > 0; if (no) at.sets!--;
    if (at.setGate) await at.setGate; else await new Promise((r) => setTimeout(r, 3));
    if (no) return { status: 500, body: { ok: false, error: 'internal' } };
    if (name === 'prefs_reset') { delete stored[k(input.key)]; return { status: 200, body: { ok: true, changed: [] } }; }
    stored[k(input.key)] = structuredClone(input.value); return { status: 200, body: { ok: true, key: input.key, value: input.value, isDefault: false } };
  }) as any);
  const store = own ? null : new PrefsStore(client, 'ws_test', { useCache: false });
  const wrapper = ({ children }: { children: ReactNode }) => (<I18nProvider initialLocale="de-CH"><MemoryRouter><TillClientProvider client={client}><WorkspaceProvider initialId="ws_test"><PrefsProvider {...(store ? { store } : {})}>{children}</PrefsProvider></WorkspaceProvider></TillClientProvider></MemoryRouter></I18nProvider>);
  return { stored, store: store as PrefsStore, wrapper };
}
const settle = (ms = 20) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
beforeEach(() => { localStorage.clear(); resetPrefsModuleForTests(); resetNavPrefsForTests(); });
const ids = (l: any) => (l ?? []).map((f: any) => f.navId).join();
const gate = () => { let open: () => void = () => undefined; const p = new Promise<void>((r) => (open = r)); return { p, open }; };
it('between the refused second read and a later good one: a new pin lands beside the stored', async () => {
  const at: At = { lists: 2 }; const e = engine({ 'nav.favourites': [{ navId: 'mwst' }] }, at); const { result } = renderHook(() => useNavFavourites(), { wrapper: e.wrapper });
  act(() => result.current.pin('journal')); await settle(); expect(at.lists).toBe(0);
  const g = gate(); at.listGate = { ws_test: g.p };
  act(() => result.current.pin('bills')); act(() => void e.store.load()); await settle(); act(() => result.current.move('bills', 'up')); g.open(); await settle();
  expect(ids(e.stored['nav.favourites']).split(',').sort().join()).toBe('bills,mwst'); expect(result.current.error).toBeNull();
});
it('the same with the later read refused once more, then good', async () => {
  const at: At = { lists: 3 }; const e = engine({ 'nav.favourites': [{ navId: 'mwst' }] }, at); const { result } = renderHook(() => useNavFavourites(), { wrapper: e.wrapper });
  act(() => result.current.pin('journal')); await settle(); act(() => result.current.pin('bills')); await settle();
  act(() => result.current.pin('accounts')); await settle(); expect(ids(e.stored['nav.favourites'])).toBe('mwst,accounts'); expect(ids(result.current.favourites)).toBe('mwst,accounts');
});
it('the write sent with the first answer is refused: it goes back, the next write leaves what is stored', async () => {
  const e = engine({ 'nav.favourites': [{ navId: 'mwst' }] }, { sets: 1 }); const { result } = renderHook(() => useNavFavourites(), { wrapper: e.wrapper });
  act(() => result.current.pin('journal')); await settle();
  act(() => result.current.pin('bills')); await settle(); expect(ids(e.stored['nav.favourites'])).toBe(ids(result.current.favourites)); expect(ids(e.stored['nav.favourites'])).toContain('mwst');
});
it('reset(seen) after a refused write, then the value seen back', async () => {
  const at: At = { sets: 1 }; const e = engine({ 'nav.menu_layout': { v: 1, hidden: ['accounts'] } }, at); const { result } = renderHook(() => useMenuLayout(), { wrapper: e.wrapper }); await settle();
  act(() => result.current.setLayout((l) => ({ ...l, hidden: [...l.hidden, 'journal'] }))); await settle(); expect(result.current.layout.hidden).toEqual(['accounts', 'journal']);
  let was: any; act(() => result.current.resetLayout((w) => { was = w; })); await settle(); expect(e.stored['nav.menu_layout']).toBeUndefined();
  act(() => result.current.setLayout(() => was)); await settle(); expect(e.stored['nav.menu_layout'].hidden).toEqual(['accounts', 'journal']);
});
it('reset refused after the read: still shows a menu that agrees with the next write', async () => {
  const at: At = {}; const e = engine({ 'nav.menu_layout': { v: 1, hidden: ['accounts'] } }, at); const { result } = renderHook(() => useMenuLayout(), { wrapper: e.wrapper }); await settle(); at.sets = 1;
  act(() => result.current.resetLayout()); await settle();
  act(() => result.current.setLayout((l) => ({ ...l, hidden: [...l.hidden, 'bills'] }))); await settle(); expect(e.stored['nav.menu_layout'].hidden).toEqual(['accounts', 'bills']);
});
for (const quick of [true, false]) it(`refused in company A while B ${quick ? 'is not read yet' : 'is read'}, back to A`, async () => {
  const g = gate(), b = gate(); const at: At = {}; const e = engine({ 'ws_test:nav.favourites': [{ navId: 'mwst' }], 'ws_b:nav.favourites': [{ navId: 'accounts' }] }, at, true);
  const { result } = renderHook(() => ({ f: useNavFavourites(), go: useCompany().setWorkspaceId }), { wrapper: e.wrapper }); await settle(); expect(ids(result.current.f.favourites)).toBe('mwst');
  at.sets = 1; at.setGate = g.p; if (quick) at.listGate = { ws_b: b.p };
  act(() => result.current.f.pin('journal')); await settle(); act(() => result.current.go('ws_b')); await settle(); g.open(); await settle(); b.open(); await settle(); expect(ids(result.current.f.favourites)).toBe('accounts'); delete at.setGate;
  act(() => result.current.go('ws_test')); await settle();
  act(() => result.current.f.pin('bills')); await settle();
  expect(ids(e.stored['ws_b:nav.favourites'])).toBe('accounts'); expect(ids(e.stored['ws_test:nav.favourites'])).toContain('mwst'); expect(ids(e.stored['ws_test:nav.favourites'])).toBe('mwst,journal,bills');
});
it('kept refused value in A, a pin in B, back in A', async () => {
  const at: At = {}; const e = engine({ 'ws_test:nav.favourites': [{ navId: 'mwst' }], 'ws_b:nav.favourites': [{ navId: 'accounts' }] }, at, true);
  const { result } = renderHook(() => ({ f: useNavFavourites(), go: useCompany().setWorkspaceId }), { wrapper: e.wrapper }); await settle(); at.sets = 1;
  act(() => result.current.f.pin('journal')); await settle(); expect(ids(result.current.f.favourites)).toBe('mwst,journal'); act(() => result.current.go('ws_b')); act(() => result.current.f.pin('bills')); await settle();
  expect(ids(e.stored['ws_b:nav.favourites'])).toBe('accounts,bills'); expect(ids(e.stored['ws_test:nav.favourites'])).toBe('mwst');
});
for (const [name, at] of [['first read refused', { lists: 1 }], ['both reads refused', { lists: 2 }], ['write refused', { sets: 1 }]] as [string, At][]) for (const between of [false, true]) it(`two early arrangement changes, ${name}, ${between ? 'apart' : 'together'}, then a third`, async () => {
  const e = engine({}, { ...at }); const { result } = renderHook(() => useWorkspace(PA, DEMO), { wrapper: e.wrapper }); const [a, b, c] = DEMO.startFields as string[];
  act(() => result.current.pin(a!, false)); if (between) await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); }); act(() => result.current.pin(b!, false)); await settle(40);
  const mid = result.current.now.fields; const st = e.stored[PA]?.start?.f ?? [...DEMO.startFields]; expect(mid).toEqual(st);
  act(() => result.current.pin(c!, false)); await settle(40); expect(e.stored[PA].start.f).toEqual(st.filter((f: string) => f !== c)); expect(result.current.now.fields).toEqual(e.stored[PA].start.f);
  act(() => result.current.undo()); await settle(40); expect(e.stored[PA]?.start?.f ?? [...DEMO.startFields]).toEqual(st);
});
it('first change given up, the second one kept: what is said, and two undos leave the stored arrangement', async () => {
  const mineView = { cur: 'v1', views: [{ id: 'v1', name: 'Mein Blatt', b: [], f: [...DEMO.startFields].slice(1) }] };
  const at: At = { lists: 2 }; const e = engine({ [PA]: mineView }, at); const { result } = renderHook(() => useWorkspace(PA, DEMO), { wrapper: e.wrapper }); const [, b, c] = DEMO.startFields as string[];
  const g = gate(); act(() => result.current.pin(b!, false)); at.listGate = undefined; await act(async () => { for (let i = 0; i < 40 && at.lists === 2; i++) await Promise.resolve(); }); at.listGate = { ws_test: g.p };
  act(() => result.current.pin(c!, false)); await settle(); g.open(); await settle(40);
  act(() => result.current.undo()); await settle(40); act(() => result.current.undo()); await settle(40);
  expect(e.stored[PA]?.views).toHaveLength(1);
});
