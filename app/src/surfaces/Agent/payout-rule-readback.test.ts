/**
 * D221 (critic r1, not checked in round 1): an agent's drafted payout rule (`set_bank_standard { outcome: 'payout',
 * payoutOverrides }`) shows each kept account move in words, so the person approves what they read, never moves
 * left out for having no amount. SYNTHETIC BY CONSTRUCTION.
 */
import { describe, expect, it } from 'vitest';

import { argumentRows } from './vorschlagDetails';

const words: Record<string, string> = { 'umsatz.kind.service_fee': 'Servicegebühr', 'agent.field.payoutMove': 'Kontowechsel' };
const t = (key: string): string => words[key] ?? key;
const accounts = new Map([
  ['acc_6940', '6940 Zahlungsgebühren'],
  ['acc_6575', '6575 Software-Abos'],
]);

describe('D221: a drafted payout rule reads its moves', () => {
  it('one line per move: the kind, the template account and the new account', () => {
    const rows = argumentRows(t, 'de-CH', { fromBankTxnId: 'btx_1', outcome: 'payout', payoutOverrides: [{ kind: 'service_fee', fromAccountId: 'acc_6940', accountId: 'acc_6575' }] }, {}, new Set(), accounts);
    const move = rows.find((r) => r.label === 'Kontowechsel');
    expect(move?.value).toBe('Servicegebühr: 6940 Zahlungsgebühren → 6575 Software-Abos');
  });

  it('an unknown kind reads as the feed names it', () => {
    const rows = argumentRows(t, 'de-CH', { payoutOverrides: [{ kind: 'platform_levy', fromAccountId: 'acc_6940', accountId: 'acc_6575' }] }, {}, new Set(), accounts);
    expect(rows.find((r) => r.label === 'Kontowechsel')?.value).toBe('platform_levy: 6940 Zahlungsgebühren → 6575 Software-Abos');
  });
});
