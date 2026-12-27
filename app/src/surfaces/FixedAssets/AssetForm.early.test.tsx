/**
 * A group of the asset form hidden before the person's preferences were read: `forms.hidden_groups` holds the groups of
 * every form in one map. SYNTHETIC BY CONSTRUCTION: an invented form.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { expect, it } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import { useAssetFormLayout } from './AssetForm';

const group = (key: string, de: string) => ({ key, label: { en: de, 'de-CH': de }, hiddenBy: null, personMayHide: true });

function Gear() {
  return <>{useAssetFormLayout('ws_test').gear}</>;
}

it('keeps the groups of the other forms and the ones hidden here before', async () => {
  const stored = { asset: ['notes'], contact: ['bank'] };
  const sets: unknown[] = [];
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const client = new TillClient(async (name: string, input: unknown) => {
    if (name === 'forms_get') return { status: 200, body: { ok: true, form: { groups: [group('vat', 'Steuer'), group('notes', 'Notizen')] } } };
    if (name === 'prefs_list') {
      await gate;
      return { status: 200, body: { ok: true, prefs: [{ key: 'forms.hidden_groups', value: stored, isDefault: false, scope: 'person', area: { id: 'forms' } }] } };
    }
    const { key, value } = input as { key: string; value: unknown };
    sets.push({ key, value });
    return { status: 200, body: { ok: true, key, value, isDefault: false } };
  });
  render(
    <I18nProvider>
      <MemoryRouter>
        <TillClientProvider client={client}>
          <WorkspaceProvider initialId="ws_test">
            <PrefsProvider>
              <Gear />
            </PrefsProvider>
          </WorkspaceProvider>
        </TillClientProvider>
      </MemoryRouter>
    </I18nProvider>,
  );
  await userEvent.click(await screen.findByRole('button'));
  await userEvent.click(await screen.findByRole('checkbox', { name: 'Steuer' }));
  expect(sets).toEqual([]);
  await act(async () => open());
  await waitFor(() => expect(sets).toEqual([{ key: 'forms.hidden_groups', value: { asset: ['notes', 'vat'], contact: ['bank'] } }]));
});
