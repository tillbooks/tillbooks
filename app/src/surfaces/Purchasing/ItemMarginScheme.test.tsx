/** The margin-scheme switch reads for the version of the item's desk: an older answer never comes over a newer one. */
import { act, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';

import { I18nProvider } from '../../i18n';
import { TillClient, type RestResponse } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { deskOf } from '../../lib/desk';
import { ItemMarginScheme } from './ItemMarginScheme';

it('an older answer that comes last is dropped', async () => {
  const answers: ((flag: boolean) => void)[] = [];
  const client = new TillClient((action) =>
    action === 'settings_get'
      ? Promise.resolve({ status: 200, body: { ok: true, setting: { key: 'purchasing.margin_scheme', value: true } } } as unknown as RestResponse)
      : new Promise((r) => answers.push((marginScheme) => r({ status: 200, body: { ok: true, marginScheme } } as unknown as RestResponse))),
  );
  render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <ItemMarginScheme workspaceId="ws_test" itemId="it_1" />
      </I18nProvider>
    </TillClientProvider>,
  );
  act(() => void deskOf(client, { book: 'ws_test', kind: 'item', id: 'it_1' }).raise());
  await act(async () => answers[1]!(true));
  expect(screen.getByRole('button', { pressed: true })).toBeInTheDocument();
  await act(async () => answers[0]!(false));
  expect(screen.getByRole('button', { pressed: true })).toBeInTheDocument();
});
