/** A42 section 19: an agent's «Keine Auszahlung» and its taking back are opposites, and the approver reads which one it is. */
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { I18nProvider, useI18n } from '../../i18n';
import { itemOf, rowFacts } from './vorschlagView';

const action = (answer: string) => ({
  actionId: `a-${answer}`, actionTool: 'answer_bank_line_payout', dialCapability: 'post', actor: 'agent', status: 'pending', createdAt: '2026-10-28T10:00:00Z',
  payload: { bankTxnId: 'btxn_1', answer },
  lineFacts: { date: '2026-10-23', counterparty: 'Zahlfix Payments', text: 'Auszahlung', amountMinor: 10000, currency: 'CHF' },
});

function Row({ answer }: { answer: string }) {
  const { t, locale } = useI18n();
  const a = action(answer);
  const f = rowFacts(t, locale, itemOf(a as never, a as never));
  return <p data-testid={answer}>{[f.subject, f.kind, f.amountMinor].join(' | ')}</p>;
}

describe('the answer about a payout on an approval row', () => {
  it('names the payer, the amount and which of the two answers is proposed', () => {
    render(<I18nProvider><Row answer="none" /><Row answer="ask" /></I18nProvider>);
    expect(screen.getByTestId('none')).toHaveTextContent('Zahlfix Payments | Keine Auszahlung | 10000');
    expect(screen.getByTestId('ask')).toHaveTextContent('Zahlfix Payments | «Keine Auszahlung» zurücknehmen | 10000');
  });
});
