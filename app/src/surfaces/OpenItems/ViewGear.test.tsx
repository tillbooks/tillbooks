/** The gear of Offene Posten: one's own view, and for whoever may change the company's settings what everybody starts with. */
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse } from '../../lib/client';
import { CAP, CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import { I18nProvider } from '../../i18n';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { WorkspaceProvider } from '../../app/workspace';
import { ViewGear } from './ViewGear';

afterEach(cleanup);

async function open(mayStart: boolean, answer: RestResponse = { status: 200, body: { ok: true } }) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const store = new PrefsStore(null, null, { useCache: false });
  store.seed('open_items.page_layout', 'timeline');
  const client = new TillClient(async (action, input): Promise<RestResponse> => {
    calls.push({ action, input });
    return action === 'settings_set' ? answer : { status: 422, body: { ok: false, error: 'not_found' } };
  });
  const onLayout = vi.fn();
  const caps = { role: 'x', can: (c: string) => mayStart || c !== CAP.manageSettings } as unknown as Capabilities;
  render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws">
          <PrefsProvider store={store}>
            <CapabilitiesContext.Provider value={caps}>
              <MemoryRouter>
                <ViewGear workspaceId="ws" layout="timeline" onLayout={onLayout} />
              </MemoryRouter>
            </CapabilitiesContext.Provider>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
  return { calls, store, onLayout };
}

it('without the right there is one choice, one\'s own', async () => {
  await open(false);
  expect(screen.getByRole('radiogroup', { name: 'Layout' })).toBeInTheDocument();
  expect(screen.queryByRole('radiogroup', { name: 'Start für alle' })).toBeNull();
});

it('the company start is stored at once, once, and leaves one\'s own view alone', async () => {
  const { calls, store } = await open(true);
  await userEvent.click(within(screen.getByRole('radiogroup', { name: 'Start für alle' })).getByRole('radio', { name: 'Kundenakte' }));
  await waitFor(() => expect(calls.filter((c) => c.action === 'settings_set')).toHaveLength(1));
  expect(calls.find((c) => c.action === 'settings_set')!.input).toMatchObject({ workspaceId: 'ws', key: 'open_items.company.page_layout', value: 'account', idempotencyKey: expect.any(String) });
  expect(store.value('open_items.page_layout')).toBe('timeline');
});

it('says so when the start was not stored', async () => {
  await open(true, { status: 422, body: { ok: false, error: 'permission_denied' } });
  await userEvent.click(within(screen.getByRole('radiogroup', { name: 'Start für alle' })).getByRole('radio', { name: 'Kundenakte' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Nicht gespeichert.');
});
