/**
 * D215 critic M1: a draft is credited to the line's rule only when it books exactly what the rule books, its
 * Durchlaufkonto included (sourceOf). SYNTHETIC BY CONSTRUCTION: invented ids.
 */
import { describe, expect, it } from 'vitest';

import { sourceOf, type LineInfo, type RuleInfo } from './lineContext';

const rule = (over: Partial<RuleInfo> = {}): RuleInfo => ({
  id: 'std_it',
  name: 'Papeterie',
  setAt: '2026-11-01',
  note: null,
  legs: [{ accountId: 'acc_51', taxCode: null }],
  outcome: 'legs',
  counterpartyLabel: 'Papeterie Sonnhalde GmbH',
  direction: 'out',
  legNames: [{ accountNumber: '6570', accountName: 'Informatik' }],
  ignoreReason: null,
  ignoreNote: null,
  label: null,
  matchText: null,
  viaAccountId: null,
  followUpStandardId: null,
  recipe: [],
  ...over,
});
const line: LineInfo = { standardId: 'std_it', ruleIds: ['std_it'], reasonCode: 'standard', payoutRuleId: null, receiptCount: 0 };
const draft = (target: Record<string, unknown>) => ({ actionTool: 'book_bank_line', actor: 'agent', payload: { bankTxnId: 'btx_1', target } });
const ctx = (r: RuleInfo) => ({ lines: new Map([['btx_1', line]]), rules: new Map([['std_it', r]]) });

describe('D215 critic M1: sourceOf matches the Durchlaufkonto too', () => {
  it('the same accounts and codes and no Durchlaufkonto on either side: the rule', () => {
    expect(sourceOf(draft({ kind: 'accounts', legs: [{ accountId: 'acc_51', amountMinor: -4870 }] }), ctx(rule()))).toMatchObject({ kind: 'rule' });
  });

  it('the rule routes through a Durchlaufkonto the draft does not: not the rule (the agent)', () => {
    expect(sourceOf(draft({ kind: 'accounts', legs: [{ accountId: 'acc_51', amountMinor: -4870 }] }), ctx(rule({ viaAccountId: 'acc_1095' })))).toEqual({ kind: 'agent' });
  });

  it('the draft routes through one the rule does not: not the rule', () => {
    expect(sourceOf(draft({ kind: 'accounts', viaAccountId: 'acc_1095', legs: [{ accountId: 'acc_51', amountMinor: -4870 }] }), ctx(rule()))).toEqual({ kind: 'agent' });
  });
});
