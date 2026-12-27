/** Another person at the same computer never finds what somebody else has half typed: the whole frame, answers in the order they were asked. */
import { it, beforeEach, afterEach, expect, vi } from 'vitest';
import { act, fireEvent, render, screen, cleanup, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { routes } from './router';
import { TillClientProvider } from '../lib/client-context';
import { TillClient, type RestResponse } from '../lib/client';
import { PrefsProvider } from '../lib/prefs';
import { SettingsLive } from '../lib/SettingsLive';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from './theme';
import { DensityProvider } from './density';
import { WorkspaceProvider } from './workspace';
import { FeedbackProvider } from '../components/FeedbackProvider';
import { resetBookZones } from '../lib/bookDay';
import { keptName, readKept, writeKept } from '../lib/keptStore';
import { forgetPerson, personIs } from '../lib/person';
import { PERSON_TIMEOUT_MS } from '../lib/PersonGate';
import listAccounts from '../surfaces/Payments/list-accounts.fixture.json';
import suggestMatches from '../surfaces/Payments/suggest-matches.fixture.json';
beforeEach(() => { sessionStorage.clear(); resetBookZones(); forgetPerson(); });
afterEach(cleanup);
const ok = (d: object): RestResponse => ({ status: 200, body: { ok: true, ...d } }) as RestResponse;
const KEY = (who: string) => keptName(who, 'ws_1', 'payments.new');
const typedByA = () => writeKept(KEY('user_a'), { v: 2, key: 'k_a', fields: { amount: '4711.50', reference: 'Beispiel privat' }, beside: {}, sent: null, state: 'typing', saves: 0 }, 'browser');

/** The frame on «Zahlung erfassen»; `who` answers `whoami` (null: no answer at all), after `late` ms. */
function frame(who: () => string | null, late = 3) {
  let line: Promise<unknown> = Promise.resolve();
  const client = new TillClient((action) => {
    if (action === 'whoami' && who() === null) return new Promise(() => undefined);
    const turn = line.then(() => new Promise((r) => setTimeout(r, action === 'whoami' ? late : 3)));
    if (action !== 'whoami') line = turn;
    return turn.then(() => {
      const bookZone = 'Europe/Zurich';
      if (action === 'whoami') return { ...ok({ actor: who(), isMember: true, provisioned: true, identitySource: 'served', subject: 'b', role: 'owner', capabilities: ['post', 'pay', 'read'] }), bookZone };
      if (action === 'list_workspaces') return ok({ workspaces: [{ workspaceId: 'ws_1', id: 'ws_1', name: 'Demo' }] });
      if (action === 'list_accounts') return { ...ok(listAccounts), bookZone };
      if (action === 'suggest_payment_matches') return { ...ok(suggestMatches), bookZone };
      return { status: 422, body: { ok: false, error: 'unavailable' }, bookZone } as RestResponse;
    });
  });
  const router = createMemoryRouter(routes, { initialEntries: ['/payments/new'] });
  render(<TillClientProvider client={client}><I18nProvider><WorkspaceProvider initialId="ws_1"><PrefsProvider><SettingsLive /><ThemeProvider><DensityProvider><FeedbackProvider><RouterProvider router={router} /></FeedbackProvider></DensityProvider></ThemeProvider></PrefsProvider></WorkspaceProvider></I18nProvider></TillClientProvider>);
}
const amount = async () => within(await screen.findByRole('dialog', { name: 'Zahlung erfassen' }, { timeout: 5000 })).getByLabelText('Betrag');

it.each([3, 300])('the next person finds an empty form, and what they type is theirs alone (whoami after %i ms)', async (late) => {
  typedByA();
  frame(() => 'user_b', late);
  const field = await amount();
  expect(field).toHaveValue('');
  await userEvent.type(field, '5');
  expect(readKept(KEY('user_b'))?.fields).toEqual({ amount: '5' });
  expect(readKept(KEY('user_a'))).toBeNull();
}, 20000);

it('the same person finds it again, and the page waits inside the frame until the person is known', async () => {
  typedByA();
  frame(() => 'user_a', 300);
  await waitFor(() => expect(screen.getByRole('main')).toBeInTheDocument());
  expect(screen.queryByRole('dialog', { name: 'Zahlung erfassen' })).toBeNull();
  expect(await amount()).toHaveValue('4711.50');
}, 20000);

it('somebody else signs in while the form is open: it is mounted anew, empty', async () => {
  frame(() => 'user_a');
  await userEvent.type(await amount(), '4711.50');
  act(() => personIs('user_b'));
  expect(await amount()).toHaveValue('');
}, 20000);

it('without an answer the page opens after a while and keeps nothing; a name that comes later leaves the form alone', async () => {
  typedByA();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    frame(() => null);
    await act(() => vi.advanceTimersByTimeAsync(PERSON_TIMEOUT_MS + 100));
    const field = await amount();
    expect(field).toHaveValue('');
    fireEvent.change(field, { target: { value: '7' } });
    await act(async () => {
      personIs('user_b');
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(await amount()).toHaveValue('7');
    expect(readKept(KEY('user_b'))).toBeNull();
  } finally {
    vi.useRealTimers();
  }
}, 20000);
