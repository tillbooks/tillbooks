/** The third round of the non-author critic (24.12.2026): refused and overlapping writes. SYNTHETIC BY CONSTRUCTION. */
import { act, renderHook } from '@testing-library/react';
import { type ReactNode } from 'react';
import { beforeEach, expect, it } from 'vitest';
import { DEMO } from '../../test-support/workspaceDemo';
import { I18nProvider } from '../i18n';
import { PREF_DEFS } from '../../../src/core/customization/prefDefs/index.js';
import { useNavFavourites, resetNavPrefsForTests } from '../app/nav-prefs';
import { WorkspaceProvider } from '../app/workspace';
import { useWorkspace } from '../components/workspace/useWorkspace';
import { TillClient } from './client';
import { TillClientProvider } from './client-context';
import { PrefsProvider, PrefsStore, resetPrefsModuleForTests } from './prefs';
const PA = 'items.page_arrangement';
function engine(stored: Record<string, any>, at: { lists?: number; sets?: number; wait?: Promise<void> }) {
  const client = new TillClient((async (name: string, input: any) => {
    if (name === 'prefs_list') { if ((at.lists ?? 0) > 0) { at.lists!--; return { status: 500, body: { ok: false, error: 'internal' } }; } return { status: 200, body: { ok: true, prefs: PREF_DEFS.map((d) => ({ ...d, value: structuredClone(stored[d.key] ?? d.default), isDefault: !(d.key in stored) })) } }; }
    if (name !== 'prefs_set') return { status: 404, body: { ok: false, error: 'unknown_action' } };
    const no = (at.sets ?? 0) > 0; if (no) at.sets!--;
    await new Promise((r) => setTimeout(r, 3));
    if (no) return { status: 500, body: { ok: false, error: 'internal' } };
    stored[input.key] = structuredClone(input.value); return { status: 200, body: { ok: true, key: input.key, value: input.value, isDefault: false } };
  }) as any);
  const store = new PrefsStore(client, 'ws_test', { useCache: false });
  const wrapper = ({ children }: { children: ReactNode }) => (<I18nProvider initialLocale="de-CH"><TillClientProvider client={client}><WorkspaceProvider initialId="ws_test"><PrefsProvider store={store}>{children}</PrefsProvider></WorkspaceProvider></TillClientProvider></I18nProvider>);
  return { stored, store, wrapper };
}
const settle = (ms = 20) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
beforeEach(() => { localStorage.clear(); resetPrefsModuleForTests(); resetNavPrefsForTests(); });
const favs = (e: any) => (e.stored['nav.favourites'] ?? []).map((f: any) => f.navId);
it('after the read: two pins refused on their way, then a third that is kept: all three', async () => {
  const e = engine({}, { sets: 2 }); const { result } = renderHook(() => useNavFavourites(), { wrapper: e.wrapper }); await settle();
  act(() => result.current.pin('journal')); act(() => result.current.pin('accounts')); await settle();
  expect(result.current.favourites.map((f) => f.navId)).toEqual(['journal', 'accounts']);
  act(() => result.current.pin('bills')); await settle();
  expect(favs(e)).toEqual(['journal', 'accounts', 'bills']);
});
it('early: two pins, both reads refused: they go back and say so, a third lands beside what is stored', async () => {
  const at = { lists: 2 }; const e = engine({ 'nav.favourites': [{ navId: 'mwst' }] }, at); const { result } = renderHook(() => useNavFavourites(), { wrapper: e.wrapper });
  act(() => result.current.pin('journal')); act(() => result.current.pin('accounts')); await settle();
  // Nothing could be read, so nothing pretends to be kept.
  expect(result.current.favourites).toEqual([]); expect(result.current.error?.error).toBe('internal');
  act(() => result.current.pin('bills')); await settle(); expect(favs(e)).toEqual(['mwst', 'bills']); expect(result.current.favourites.map((f) => f.navId)).toEqual(['mwst', 'bills']);
});
it('after the read: first refused, second on its way and accepted, then a third move', async () => {
  const e = engine({ 'nav.favourites': ['mwst', 'journal', 'accounts', 'bills'].map((navId) => ({ navId })) }, { sets: 1 }); const { result } = renderHook(() => useNavFavourites(), { wrapper: e.wrapper }); await settle();
  act(() => result.current.move('bills', 'up')); act(() => result.current.setAlias('mwst', 'Kurz')); await settle();
  act(() => result.current.setAlias('journal', 'J')); await settle();
  expect(favs(e)).toEqual(['mwst', 'journal', 'bills', 'accounts']);
});
it('arrangement: refused early, then the read is good, the next change is kept', async () => {
  const at = { lists: 2 }; const e = engine({}, at); const { result } = renderHook(() => useWorkspace(PA, DEMO), { wrapper: e.wrapper }); const [a, b] = DEMO.startFields as string[];
  act(() => result.current.pin(a!, false)); await settle(); expect(at.lists).toBe(0); expect(result.current.now.fields).toContain(a);
  await act(async () => void (await e.store.load())); expect(e.store.status).toBe('ready');
  act(() => result.current.pin(b!, false)); await settle();
  expect(e.stored[PA]?.start?.f).not.toContain(b); expect(result.current.now.fields).not.toContain(b);
});
it('read arrives between two acts, then undo twice', async () => {
  const e = engine({ [PA]: { cur: 'v1', views: [{ id: 'v1', name: 'Mein Blatt', b: [], f: [...DEMO.startFields] }] } }, {}); const { result } = renderHook(() => useWorkspace(PA, DEMO), { wrapper: e.wrapper }); const [a, b] = DEMO.startFields as string[];
  act(() => result.current.pin(a!, false)); await act(async () => { await Promise.resolve(); await Promise.resolve(); }); act(() => result.current.pin(b!, false)); await settle();
  expect(e.stored[PA].views[0].f).toEqual(DEMO.startFields.slice(2));
  act(() => result.current.undo()); act(() => result.current.undo()); await settle(); expect(e.stored[PA].views[0].f).toEqual([...DEMO.startFields]); expect(e.stored[PA].cur).toBe('v1');
});
it('left at once: the early changes are written', async () => {
  const e = engine({}, {}); const { result, unmount } = renderHook(() => useWorkspace(PA, DEMO), { wrapper: e.wrapper }); const [a, b] = DEMO.startFields as string[];
  act(() => result.current.pin(a!, false)); act(() => result.current.pin(b!, false)); unmount(); await settle(); expect(e.stored[PA].start.f).toEqual(DEMO.startFields.slice(2));
});
it('an early write refused by the engine: back to what is stored, the next one is kept', async () => {
  const e = engine({}, { sets: 1 }); const { result } = renderHook(() => useWorkspace(PA, DEMO), { wrapper: e.wrapper }); const [a, b] = DEMO.startFields as string[];
  act(() => result.current.pin(a!, false)); await settle(); expect(result.current.now.fields).toContain(a);
  act(() => result.current.pin(b!, false)); await settle(); expect(e.stored[PA]?.start?.f ?? DEMO.startFields).not.toContain(b);
});
