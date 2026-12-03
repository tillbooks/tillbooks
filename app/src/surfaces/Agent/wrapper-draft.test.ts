/**
 * 18.11.2026 finding: an agent's `create_entry_for_txn` / `confirm_match`, drafted under the dial, reached the
 * Studio under the WRAPPER's name and payload, and `ruleRecipeOf` (the D207 star), `bankLineOf` (the "Zur
 * Bankzeile" link) and the argument rows key on `book_bank_line`: the card printed the raw line id, the plain
 * contra account and no star. The engine now LISTS such a draft as the `book_bank_line` Vorschlag it stands
 * for (re-cut v3, `bankLineViewOf`; stored and run as called, kept in `calledAs`). These tests pin that shape,
 * exactly as `list_drafted_actions` answers it, against the Studio's Vorschlag model: ONE representation, so
 * the Studio grows no second reader for the wrapper.
 *
 * SYNTHETIC BY CONSTRUCTION: invented ids and amounts.
 */
import { describe, expect, it } from 'vitest';

import { argumentRows, automatable, bankLineOf, bookingLegs, ruleRecipeOf } from './vorschlagDetails';
import type { DraftedAction } from './model';

const t = (key: string): string => key;

/** What the engine lists for `create_entry_for_txn { bankTxnId, contraAccountId, taxCode, idempotencyKey: 'k1' }`. */
function fromCreateEntryForTxn(over: Record<string, unknown> = {}): DraftedAction {
  return {
    actionId: 'aa_1',
    actor: 'agent',
    dialCapability: 'post',
    actionTool: 'book_bank_line',
    payload: {
      workspaceId: 'ws_test',
      agentReason: 'Bankgebühr November',
      bankTxnId: 'btxn_7f3a9c',
      target: { kind: 'accounts', legs: [{ accountId: 'acc_6940', amountMinor: -1250, taxCode: 'VST-M' }] },
      text: 'Bankbuchung 20261118000007',
      ...over,
    },
    calledAs: {
      actionTool: 'create_entry_for_txn',
      payload: { workspaceId: 'ws_test', agentReason: 'Bankgebühr November', bankTxnId: 'btxn_7f3a9c', contraAccountId: 'acc_6940', taxCode: 'VST-M', idempotencyKey: 'k1' },
    },
    status: 'pending',
    createdAt: '2026-11-18T07:00:00.000Z',
    rejectReason: null,
  } as DraftedAction;
}

/** What the engine lists for `confirm_match { bankTxnId, entryId, idempotencyKey: 'k2' }`. */
const FROM_CONFIRM_MATCH = {
  actionId: 'aa_2',
  actor: 'agent',
  dialCapability: 'pay',
  actionTool: 'book_bank_line',
  payload: { workspaceId: 'ws_test', bankTxnId: 'btxn_88aa01', target: { kind: 'existing_entry', entryId: 'je_42' } },
  calledAs: { actionTool: 'confirm_match', payload: { workspaceId: 'ws_test', bankTxnId: 'btxn_88aa01', entryId: 'je_42', idempotencyKey: 'k2' } },
  status: 'pending',
  createdAt: '2026-11-18T07:00:00.000Z',
  rejectReason: null,
} as DraftedAction;

/** The stored shape (what `calledAs` holds), never what the engine lists: the Studio grows no reader for it. */
const LEGACY = {
  actionId: 'aa_0',
  actor: 'agent',
  dialCapability: 'post',
  actionTool: 'create_entry_for_txn',
  payload: { workspaceId: 'ws_test', bankTxnId: 'btxn_7f3a9c', contraAccountId: 'acc_6940', taxCode: 'VST-M', idempotencyKey: 'k1' },
  status: 'pending',
  createdAt: '2026-11-18T07:00:00.000Z',
  rejectReason: null,
} as DraftedAction;

describe('a drafted create_entry_for_txn, as the engine lists it now', () => {
  it('carries the D207 star: one leg of the whole line to one account with its MWST code', () => {
    const action = fromCreateEntryForTxn();
    expect(ruleRecipeOf(action)).toEqual({ legs: [{ accountId: 'acc_6940', taxCode: 'VST-M', amount: { kind: 'rest' } }], viaAccountId: null });
    expect(automatable(action)).toBe(true);
  });

  it('without a MWST code the rule books the account alone', () => {
    const action = fromCreateEntryForTxn({ target: { kind: 'accounts', legs: [{ accountId: 'acc_6940', amountMinor: -1250 }] } });
    expect(ruleRecipeOf(action)?.legs).toEqual([{ accountId: 'acc_6940', taxCode: null, amount: { kind: 'rest' } }]);
  });

  it('names its bank line for the "Zur Bankzeile" link and its leg in words', () => {
    const action = fromCreateEntryForTxn();
    expect(bankLineOf(action)).toBe('btxn_7f3a9c');
    const accounts = new Map([['acc_6940', '6940 Bankspesen']]);
    expect(bookingLegs(t, action, accounts)).toEqual([{ account: '6940 Bankspesen', amount: 'CHF 12.50', taxCode: 'VST-M' }]);
  });

  it('prints neither a key nor the agent reason as a fact (plumbing)', () => {
    const rows = argumentRows(t, 'de-CH', fromCreateEntryForTxn().payload);
    const values = rows.map((r) => r.value).join(' ');
    expect(rows.some((r) => r.key === 'idempotencyKey')).toBe(false);
    expect(values).not.toContain('Bankgebühr November');
    expect(rows.some((r) => r.key === 'contraAccountId')).toBe(false);
  });
});

describe('a drafted confirm_match, as the engine lists it now', () => {
  it('is a bank-line decision with its line, and a match carries no star (D207: never a rule from a match)', () => {
    expect(bankLineOf(FROM_CONFIRM_MATCH)).toBe('btxn_88aa01');
    expect(ruleRecipeOf(FROM_CONFIRM_MATCH)).toBeNull();
  });
});

describe('one representation', () => {
  it('the Studio reads no wrapper payload: the stored shape gets no star and no line link (the engine owns the view)', () => {
    expect(ruleRecipeOf(LEGACY)).toBeNull();
    expect(bankLineOf(LEGACY)).toBeNull();
  });
});
