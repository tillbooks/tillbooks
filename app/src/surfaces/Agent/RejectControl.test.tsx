/**
 * The reject icon's accessible name goes through i18n (it read "Ablehnen" in the English Studio while its
 * siblings read "Approve"). A caller's own `name` (a mined rule's "Nicht vorschlagen") still wins.
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { I18nProvider, type Locale } from '../../i18n';
import { RejectControl } from './RejectControl';

function renderControl(locale: Locale, name?: string) {
  return render(
    <I18nProvider initialLocale={locale}>
      <RejectControl context="" onReject={vi.fn()} {...(name !== undefined ? { name } : {})} />
    </I18nProvider>,
  );
}

describe('RejectControl accessible name', () => {
  it('reads "Reject" in English and "Ablehnen" in German', () => {
    const en = renderControl('en');
    expect(screen.getByRole('button', { name: 'Reject' })).toHaveAttribute('data-icon', 'reject');
    en.unmount();
    renderControl('de-CH');
    expect(screen.getByRole('button', { name: 'Ablehnen' })).toBeInTheDocument();
  });

  it('keeps a caller-supplied name over the default', () => {
    renderControl('en', 'Do not suggest');
    expect(screen.getByRole('button', { name: 'Do not suggest' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
  });
});
