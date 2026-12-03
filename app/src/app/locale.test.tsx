/**
 * D257 item 6: `LocaleStamp` hands the person's `appearance.language` to the i18n context, at load and on change.
 */
import { describe, expect, it } from 'vitest';
import { act, render, screen } from '@testing-library/react';

import { PrefsProvider, PrefsStore } from '../lib/prefs';
import { TillClientProvider } from '../lib/client-context';
import { TillClient, type Transport } from '../lib/client';
import { WorkspaceProvider } from './workspace';
import { I18nProvider, useI18n } from '../i18n';
import { LocaleStamp, localeOf } from './locale';

const NOTHING: Transport = async () => ({ status: 404, body: { ok: false, error: 'unknown_action' } });

function Probe() {
  const { locale, t } = useI18n();
  return <p data-testid="probe" data-locale={locale}>{t('nav.journal')}</p>;
}

function mount(store: PrefsStore) {
  return render(
    <TillClientProvider client={new TillClient(NOTHING)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={store}>
            <LocaleStamp />
            <Probe />
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

function storeWith(seed: Record<string, string>): PrefsStore {
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [key, value] of Object.entries(seed)) store.seed(key, value);
  return store;
}

describe('LocaleStamp (D257 item 6)', () => {
  it('the default is de-CH', () => {
    mount(storeWith({}));
    expect(screen.getByTestId('probe').dataset.locale).toBe('de-CH');
    expect(document.documentElement.lang).toBe('de-CH');
  });

  it('a person who chose English sees English at load, and German again after switching back', async () => {
    const store = storeWith({ 'appearance.language': 'en' });
    mount(store);
    expect(screen.getByTestId('probe').dataset.locale).toBe('en');
    expect(screen.getByTestId('probe')).toHaveTextContent('Journal');
    expect(document.documentElement.lang).toBe('en');
    await act(async () => {
      await store.set('appearance.language', 'de-CH');
    });
    expect(screen.getByTestId('probe').dataset.locale).toBe('de-CH');
  });

  it('a value the Studio does not carry reads as de-CH', () => {
    expect(localeOf('fr')).toBe('de-CH');
    expect(localeOf('en')).toBe('en');
  });
});
