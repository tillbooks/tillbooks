/** The private account Bank offers for a private payment: 2261, else 2850, and none where the company has no owner. */
import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

import { I18nProvider } from '../../i18n';
import { TillClientProvider } from '../../lib/client-context';
import { TillClient } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { IgnoreForm } from './IgnoreForm';
import type { BankInboxLine, ChartAccount } from './model';
import { buildLookups, privateAccountOf } from './lookups';

const account = (number: string) => ({ id: `acc_${number}`, number, name: `Konto ${number}`, type: 'equity' }) as unknown as ChartAccount;
const lookupsFor = (legalForm: string | null | undefined, numbers = ['2850']) =>
  buildLookups({ chart: numbers.map(account), taxCodes: [], invoices: [], bills: [], bankAccounts: [], vorschlaege: [], dial: null, legalForm });

describe('the private account Bank offers', () => {
  it.each(['verein', 'genossenschaft', 'stiftung'])('a %s has no owner, so none', (form) => {
    expect(privateAccountOf(lookupsFor(form, ['2261', '2850']))).toBeUndefined();
  });

  it('the others keep theirs, also while the form is not known', () => {
    expect(privateAccountOf(lookupsFor('einzelfirma'))?.number).toBe('2850');
    expect(privateAccountOf(lookupsFor('gmbh', ['2261', '2850']))?.number).toBe('2261');
    expect(privateAccountOf(lookupsFor(null))?.number).toBe('2850');
    expect(privateAccountOf(lookupsFor(undefined))?.number).toBe('2850');
  });

  it.each([
    ['verein', 0],
    ['einzelfirma', 1],
  ] as const)('the form «Ignorieren» of a %s shows %i offer', async (form, offers) => {
    const line = { bankTxnId: 'bt_1', amountMinor: -5000 } as unknown as BankInboxLine;
    render(
      <TillClientProvider client={new TillClient(async () => ({ status: 200, body: { ok: true, setting: { key: 'bank.ignore_default_reason', value: 'other' } } }))}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <IgnoreForm line={line} lookups={lookupsFor(form)} busy={false} canPost onIgnore={() => undefined} onBookInstead={() => undefined} onCancel={() => undefined} />
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Ignorieren' })).toBeEnabled());
    expect(screen.queryAllByText(/2850/)).toHaveLength(offers);
  });
});
