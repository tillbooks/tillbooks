/**
 * D271: the ONE definition of «Brauchen dich», shared by the Bank page's first group and the menu's Bankzeilen count
 * (the engine's `bank_lines_waiting` queue: needs attention, no Vorschlag). Every id here is invented.
 */
import { describe, expect, it } from 'vitest';

import { BANK_NEEDS_YOU_QUEUE, bankGroupOf, bankNeedsYou, splitGroups } from './bankGroups';
import type { RowDraft } from './model';

const line = (attention: 'needs' | 'sure' | 'learned', state: 'open' | 'booked' = 'open') => ({ state, attention }) as const;

describe('bankNeedsYou', () => {
  it('an open line with no proposal and no Vorschlag needs you', () => {
    expect(bankNeedsYou(line('needs'), false)).toBe(true);
    expect(bankGroupOf(line('needs'), false)).toBe('needs');
  });
  it('a Vorschlag or a sure or learned proposal makes it ready', () => {
    expect(bankGroupOf(line('needs'), true)).toBe('ready');
    expect(bankGroupOf(line('sure'), false)).toBe('ready');
    expect(bankGroupOf(line('learned'), false)).toBe('ready');
  });
  it('a booked line is never counted', () => {
    expect(bankNeedsYou(line('needs', 'booked'), false)).toBe(false);
  });
  it('the menu reads the engine queue with the same meaning', () => {
    expect(BANK_NEEDS_YOU_QUEUE).toBe('bank_lines_waiting');
  });
});

describe('the invariant: the first group is the menu count', () => {
  // One synthetic book: lines with their engine attention, and the lines a pending Vorschlag names.
  const lines = [
    { bankTxnId: 'btx_01', state: 'open', attention: 'needs' },
    { bankTxnId: 'btx_02', state: 'open', attention: 'needs' },
    { bankTxnId: 'btx_03', state: 'open', attention: 'needs' },
    { bankTxnId: 'btx_04', state: 'open', attention: 'sure' },
    { bankTxnId: 'btx_05', state: 'open', attention: 'learned' },
    { bankTxnId: 'btx_06', state: 'open', attention: 'needs' },
  ] as const;
  const vorschlaege = new Set(['btx_02', 'btx_05']);
  // The engine's `bank_lines_waiting` rule (`waitingOf`): the `needs` lines minus the lines a Vorschlag names.
  const engineQueue = lines.filter((l) => l.attention === 'needs').filter((l) => !vorschlaege.has(l.bankTxnId)).length;
  const firstGroup = (drafts: Readonly<Record<string, RowDraft>>) => {
    void drafts; // the page's drafts are in scope where it groups, and must not change the count
    return splitGroups(lines, (l) => bankGroupOf(l, vorschlaege.has(l.bankTxnId))).needs.length;
  };

  it('without a draft', () => {
    expect(engineQueue).toBe(3);
    expect(firstGroup({})).toBe(engineQueue);
  });

  it('with an edited draft on a waiting line: the line stays, the count still matches', () => {
    const drafts: Record<string, RowDraft> = { btx_01: { source: 'edited', target: { kind: 'ignore' } as never } };
    expect(firstGroup(drafts)).toBe(engineQueue);
    expect(bankGroupOf(lines[0], vorschlaege.has('btx_01'))).toBe('needs');
  });
});

describe('splitGroups', () => {
  it('needs first, each group in the list\'s own order', () => {
    const rows = [
      { id: 'b1', g: 'ready' as const },
      { id: 'b2', g: 'needs' as const },
      { id: 'b3', g: 'ready' as const },
      { id: 'b4', g: 'needs' as const },
    ];
    const out = splitGroups(rows, (r) => r.g);
    expect(out.needs.map((r) => r.id)).toEqual(['b2', 'b4']);
    expect(out.ready.map((r) => r.id)).toEqual(['b1', 'b3']);
  });
});
