// US-A18.13: a file leaves the page only for a run that still stands and holds no supplier on payment hold. Invented data.
import { describe, expect, it } from 'vitest';
import { renderHook } from '@testing-library/react';
import { I18nProvider, useT, type Locale } from '../../i18n';
import type { Err } from '../../lib/client';
import { payErrorMessage, runFileState } from './runFile';

const makeT = (locale: Locale) => renderHook(() => useT(), { wrapper: ({ children }) => <I18nProvider initialLocale={locale}>{children}</I18nProvider> }).result.current;
const clientOf = (body: unknown) => ({ call: async () => ({ status: 200, body }) }) as unknown as Parameters<typeof runFileState>[0];
const batch = (status: string, holds: (string | null)[]) => ({
  ok: true,
  batch: { status, items: holds.map((vendorHold, i) => ({ vendorName: i === 0 ? 'Malerei Erfunden AG' : 'Zweite Lieferantin GmbH', vendorHold })) },
});

describe('runFileState', () => {
  it('lets the file of a standing run go', async () => {
    expect(await runFileState(clientOf(batch('generated', [null, null])), 'ws', 'b')).toEqual({ kind: 'ok' });
  });
  it.each(['draft', 'paid', 'discarded'])('a run that is %s by now gives no file', async (status) => {
    expect(await runFileState(clientOf(batch(status, [null])), 'ws', 'b')).toEqual({ kind: 'gone' });
  });
  it('a hold set since the file was made is refused, and the words name every supplier held once', async () => {
    const state = await runFileState(clientOf(batch('generated', ['Mangel', 'Streit', 'Streit'])), 'ws', 'b');
    if (state.kind !== 'refused') throw new Error('expected a refusal');
    expect(state.error.error).toBe('vendor_on_hold');
    expect(payErrorMessage(makeT('de-CH'), state.error)).toBe('Zahlungssperre: Malerei Erfunden AG, Zweite Lieferantin GmbH. Nimm die Rechnung aus dem Lauf.');
  });
  it('one bill refused by the engine names its supplier too, and a read that fails is shown as it is', async () => {
    const one: Err = { ok: false, error: 'vendor_on_hold', vendorName: 'Malerei Erfunden AG' };
    expect(payErrorMessage(makeT('en'), one)).toBe('Payment hold: Malerei Erfunden AG. Take the bill out of the run.');
    const denied: Err = { ok: false, error: 'permission_denied' };
    expect(await runFileState(clientOf(denied), 'ws', 'b')).toEqual({ kind: 'refused', error: denied });
  });
});
