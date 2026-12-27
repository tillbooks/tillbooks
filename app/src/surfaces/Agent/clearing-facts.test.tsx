/** A42 §18: the card of a changed clearing account says its days in words and what the books say now. Invented data. */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import de from './messages.de-CH.json';
import { ClearingFacts } from './ClearingFacts';
import { argumentRows } from './vorschlagDetails';

vi.mock('../../app/workspace', () => ({ useWorkspaceId: () => 'ws_test' }));

const t = (key: string) => key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], de) as string ?? key;
const names = new Map([['a1', '1095 Durchlaufkonto'], ['a2', '1096 Durchlaufkonto neu']]);

describe('the card of a changed clearing account', () => {
  it('says the day, the beginning, and a whole list in words', () => {
    const said = (args: Record<string, unknown>) => argumentRows(t, 'de-CH', args, {}, undefined, names).map((r) => [r.label, r.value]);
    expect(said({ clearingAccountId: 'a2', clearingFrom: '2026-11-04' })).toEqual([['Durchlaufkonto', '1096 Durchlaufkonto neu'], ['Gilt ab', '04.11.2026']]);
    expect(said({ clearingFrom: 'beginning' })).toEqual([['Gilt ab', 'Von Anfang an']]);
    expect(said({ clearingDays: [{ accountId: 'a1' }, { accountId: 'a2', from: '2026-11-04' }] })).toEqual([['Gilt ab', '1095 Durchlaufkonto: Von Anfang an, 1096 Durchlaufkonto neu: 04.11.2026']]);
  });

  it('asks the books now, with the proposed days, and only for this act', async () => {
    const asked: unknown[] = [];
    const transport: Transport = async (action, input) => {
      asked.push([action, input]);
      return { status: 200, body: { ok: true, currency: 'CHF', lastDay: '2026-11-07', left: [{ accountNumber: '1095', balanceMinor: 10486 }] } };
    };
    const card = (tool: string) => (
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider initialLocale="de-CH">
          <dl>
            <ClearingFacts tool={tool} payload={{ system: 'kurswerk', processor: 'zahlfix', clearingAccountId: 'a2', clearingFrom: '2026-11-04' }} />
          </dl>
        </I18nProvider>
      </TillClientProvider>
    );
    const { unmount } = render(card('set_settlement_source'));
    expect(asked).toEqual([]);
    unmount();
    render(card('set_settlement_template'));
    await waitFor(() => expect(screen.getByText('07.11.2026')).toBeInTheDocument());
    expect(screen.getByText('Bleibt auf 1095').nextSibling).toHaveTextContent('104.86');
    expect(asked[0]).toEqual(['settlement_clearing_question', { workspaceId: 'ws_test', system: 'kurswerk', processor: 'zahlfix', clearingAccountId: 'a2', clearingFrom: '2026-11-04' }]);
  });
});
