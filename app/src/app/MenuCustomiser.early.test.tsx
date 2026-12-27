/** The menu editor used before the preferences were read: its change and its way back leave what was stored. SYNTHETIC BY CONSTRUCTION. */
import { act, screen } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';
import { resetPrefsModuleForTests } from '../lib/prefs';
import { useMenuEdits, MenuReset, MenuUndoToast } from './MenuCustomiser';
import { resetNavPrefsForTests, useRail } from './nav-prefs';
import { fakePrefsEngine, renderWithRail } from './rail-test-kit';
import userEvent from '@testing-library/user-event';
const WS = 'ws_a';
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 5))));
beforeEach(() => { localStorage.clear(); resetPrefsModuleForTests(); resetNavPrefsForTests(); });
let edits: ReturnType<typeof useMenuEdits>; let rail: ReturnType<typeof useRail>;
function Probe() { edits = useMenuEdits(); rail = useRail(); return <><MenuReset edits={edits} isCustom={rail.menu.isCustom} className="" /><MenuUndoToast host="rail" /></>; }
async function up(put: Record<string, unknown>) {
  const engine = fakePrefsEngine(); for (const [k, v] of Object.entries(put)) engine.put(WS, k, v as never);
  let open: () => void = () => undefined; const g = new Promise<void>((r) => (open = r)); const { transport } = engine;
  engine.transport = async (a, i) => { if (a === 'prefs_list') await g; return transport(a, i); };
  renderWithRail(<Probe />, { path: '/overview', engine, workspaceId: WS }); await settle();
  return { engine, open };
}
const hidden = (e: any) => (e.get(WS, 'nav.menu_layout') as any)?.hidden ?? [];
it('hide early: laid on the stored menu, and nothing is said (owner, 24.12.2026)', async () => {
  const { engine, open } = await up({ 'nav.menu_layout': { v: 1, hidden: ['accounts'] } });
  act(() => edits.changeLayout((l) => ({ ...l, hidden: [...l.hidden, 'journal'] }))); await settle(); open(); await settle();
  expect(hidden(engine).sort()).toEqual(['accounts', 'journal']);
  expect(document.querySelector('.rail-undo-toast')).toBeNull();
});
it('favourite pinned in the menu editor early keeps the stored ones', async () => {
  const { engine, open } = await up({ 'nav.favourites': [{ navId: 'accounts' }, { navId: 'bills' }] });
  act(() => edits.toggleFavourite('journal')); await settle(); open(); await settle();
  expect(engine.get(WS, 'nav.favourites')).toHaveLength(3);
});
it('the same through the rail star', async () => {
  const { engine, open } = await up({ 'nav.favourites': [{ navId: 'accounts' }, { navId: 'bills' }] });
  act(() => rail.favourites.toggleFavourite('journal')); await settle(); open(); await settle();
  expect(engine.get(WS, 'nav.favourites')).toHaveLength(3);
});
for (const when of ['after', 'before'] as const) it(`reset early, undo ${when} the read: the stored menu is back`, async () => {
  const { engine, open } = await up({ 'nav.menu_layout': { v: 1, hidden: ['accounts'] } });
  act(() => edits.reset()); await settle(); if (when === 'after') { open(); await settle(); expect(hidden(engine)).toEqual([]); }
  await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' })); await settle(); open(); await settle();
  expect(hidden(engine)).toEqual(['accounts']);
});
it('two edits early, both on the stored menu', async () => {
  const { engine, open } = await up({ 'nav.menu_layout': { v: 1, hidden: ['accounts'] } });
  act(() => edits.changeLayout((l) => ({ ...l, hidden: [...l.hidden, 'journal'] }))); await settle(); act(() => edits.changeLayout((l) => ({ ...l, hidden: [...l.hidden, 'bills'] }))); await settle(); open(); await settle();
  expect(hidden(engine).sort()).toEqual(['accounts', 'bills', 'journal']);
});
it('a refused hide, then another hide', async () => {
  const { engine, open } = await up({ 'nav.menu_layout': { v: 1, hidden: ['accounts'] } }); open(); await settle(); engine.refuseNext('internal');
  act(() => edits.changeLayout((l) => ({ ...l, hidden: [...l.hidden, 'journal'] }))); await settle();
  expect(hidden(engine)).toEqual(['accounts']); expect(rail.menu.error).not.toBeNull();
  act(() => edits.changeLayout((l) => ({ ...l, hidden: [...l.hidden.filter((x) => x !== 'journal'), 'bills'] }))); await settle(); expect(hidden(engine).sort()).toEqual(['accounts', 'bills']);
});
