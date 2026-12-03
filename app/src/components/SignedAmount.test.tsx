/**
 * D216 W4: the one signed amount every list draws, and the person's two choices that reach it: the plus at all
 * (`appearance.amount_sign`) and its ink (`money.incoming_plus`). Synthetic figures only.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';

import { I18nProvider, resetFormatPrefs, setFormatPrefs } from '../i18n';
import { PrefsProvider } from '../lib/prefs';
import { TillClientProvider } from '../lib/client-context';
import { TillClient } from '../lib/client';
import { WorkspaceProvider } from '../app/workspace';

/** A person's preferences for a suite: a detached store inside the providers PrefsProvider needs. */
const WithPrefs = ({ store, children }: { store: ReturnType<typeof prefsStore>; children: import('react').ReactNode }) => (
  <TillClientProvider client={new TillClient(async () => ({ status: 200, body: { ok: true } }))}>
    <WorkspaceProvider initialId="ws_test">
      <PrefsProvider store={store}>{children}</PrefsProvider>
    </WorkspaceProvider>
  </TillClientProvider>
);
import { FormatPrefsStamp } from '../app/formatPrefs';
import { prefsStore } from '../surfaces/Bank/test-prefs';
import { SignedAmount } from './SignedAmount';

afterEach(() => {
  resetFormatPrefs();
  delete document.documentElement.dataset.incomingPlus;
});

describe('D216 W4: one SignedAmount', () => {
  it('money in: a plus with the shared in-class (green by the stylesheet), the figure in ink; money out: the minus alone', () => {
    const { container } = render(
      <I18nProvider>
        <SignedAmount minor={12000} currency="CHF" cls="bz-amount" />
        <SignedAmount minor={-4870} currency="CHF" cls="bz-amount" />
      </I18nProvider>,
    );
    const [inn, out] = Array.from(container.querySelectorAll('.bz-amount'));
    expect(inn?.querySelector('.money-sign--in')).toHaveTextContent('+');
    expect(inn).toHaveTextContent('CHF+120.00');
    expect(out?.querySelector('.money-sign--out')).toHaveTextContent('−');
    expect(out?.querySelector('.money-sign--in')).toBeNull();
  });

  it('`appearance.amount_sign = minus_only` drops the plus on every surface; a posting total never carries one', () => {
    setFormatPrefs({ amountSign: 'minus_only' });
    const { container } = render(
      <I18nProvider>
        <SignedAmount minor={12000} currency="CHF" cls="pl-amount" signCls="pl-sign" spaced />
      </I18nProvider>,
    );
    expect(container.querySelector('.pl-amount')?.textContent).toBe('CHF 120.00');
    resetFormatPrefs();
    const again = render(
      <I18nProvider>
        <SignedAmount minor={12000} currency="CHF" plus={false} cls="x" />
      </I18nProvider>,
    );
    expect(again.container.querySelector('.money-sign')).toBeNull();
  });

  it('`money.incoming_plus`: green by default (no root stamp), `ink` stamps the root so the plus takes the figure\'s ink', () => {
    const { unmount } = render(
      <WithPrefs store={prefsStore()}>
        <FormatPrefsStamp />
      </WithPrefs>,
    );
    expect(document.documentElement.dataset.incomingPlus).toBeUndefined();
    unmount();
    render(
      <WithPrefs store={prefsStore({ 'money.incoming_plus': 'ink' })}>
        <FormatPrefsStamp />
      </WithPrefs>,
    );
    expect(document.documentElement.dataset.incomingPlus).toBe('ink');
  });

  it("Bank's table keeps its typographic minus and reads a plain one", () => {
    const { container } = render(
      <I18nProvider>
        <SignedAmount minor={-8990} currency="CHF" cls="bank-amount" curCls="bank-amount__currency" minus="−" srSign />
      </I18nProvider>,
    );
    expect(container.querySelector('.bank-amount__sign')).toHaveTextContent('−');
    expect(container.querySelector('.bank-amount__sign')).toHaveAttribute('aria-hidden', 'true');
    expect(container.querySelector('.visually-hidden')).toHaveTextContent('-');
  });
});
