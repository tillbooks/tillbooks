// A46 K2 code critic, round 2 (20.12.2026): the author's call (a) "one partner per Buchung". A draft or an agent's
// Vorschlag may carry two Konzernkonto lines with different partners (post_entry and save_draft take a partner per
// line). Reopened in the Buchung, the entry's one partner is the first stored one, and withEntryPartner puts it on
// every Konzernkonto line. Sound: a line's stored partner is never rewritten by reopening and saving. Invented ids.
import { describe, expect, it } from 'vitest';

import { partnerOfStored, withEntryPartner } from './composerPayload';

const accounts = new Map([
  ['acc-1140', { id: 'acc-1140', number: '1140', name: 'Forderungen Konzern', type: 'asset', icAccount: true }],
  ['acc-2140', { id: 'acc-2140', number: '2140', name: 'Verbindlichkeiten Konzern', type: 'liability', icAccount: true }],
]);
const accountOf = (id: string) => accounts.get(id) as never;

describe('probe 7: reopening an entry with two partners keeps each line its own partner', () => {
  it('the second Konzernkonto line keeps Muster Handel AG', () => {
    const stored = [
      { account: 'acc-1140', debit: 10000, partner: 'ws_service' },
      { account: 'acc-2140', credit: 10000, partner: 'ws_handel' },
    ];
    const entryPartner = partnerOfStored(stored);
    const sent = withEntryPartner(stored as never, entryPartner, accountOf) as unknown as { partner?: string }[];
    expect(sent.map((l) => l.partner)).toEqual(['ws_service', 'ws_handel']);
  });
});

// Round 3 (20.12.2026): every grid line now carries its stored partner. A single-partner entry reopened as lines, its
// Konzernkonto row moved to an ordinary account (6500) by the person: the row keeps the partner (editGridLine keeps
// it), withEntryPartner touches only Konzernkonto lines, so the request names a partner on 6500 and the engine refuses
// not_an_ic_account while the partner field is gone (no Konzernkonto line left). Sound: a partner never rides a line
// whose account is no Konzernkonto in the request the Buchung sends.
import { composeLineOf } from './composerPayload';
import { blankGridLine, editGridLine } from './composerModel';

describe('probe 8: a row moved off the Konzernkonto drops its partner', () => {
  it('the 6500 line of the request carries no partner', () => {
    const plain = new Map<string, { id: string; number: string; name: string; type: string; icAccount?: boolean }>([
      ...accounts,
      ['acc-6500', { id: 'acc-6500', number: '6500', name: 'Verwaltungsaufwand', type: 'expense' }],
      ['acc-1020', { id: 'acc-1020', number: '1020', name: 'Bank', type: 'asset' }],
    ]);
    const of = (id: string) => plain.get(id) as never;
    const row = editGridLine(blankGridLine({ account: 'acc-1140', debit: '100.00', partner: 'ws_service' }), { account: 'acc-6500' });
    const lines = [
      composeLineOf({ accountId: row.account, side: 'debit', amountMinor: 10000, taxCode: '', costCenter: '', ...(row.partner !== '' ? { partner: row.partner } : {}) }, false, '2026-07-01'),
      composeLineOf({ accountId: 'acc-1020', side: 'credit', amountMinor: 10000, taxCode: '', costCenter: '' }, false, '2026-07-01'),
    ];
    const sent = withEntryPartner(lines, 'ws_service', of) as unknown as { account: string; partner?: string }[];
    expect(sent.find((l) => l.account === 'acc-6500')?.partner).toBeUndefined();
  });
});
