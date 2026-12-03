/**
 * UI pilot unit 2, THE MONEY PATH of an edited payout part: what the open line sends when the person books a payout's
 * part (or a whole step) on another account or MWST code. The drafted target goes unchanged, legs and amounts and the
 * plan's digest included, with `settlement.overrides [{ leg, accountId?, taxCode? }]` beside it: only what differs, a
 * part without MWST as `none`, no reason (the engine records the edit as the reason). Nothing changed: approved as
 * drafted. SYNTHETIC BY CONSTRUCTION: invented ids and amounts.
 */
import { describe, expect, it } from 'vitest';

import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import type { VorschlagItem } from '../Agent/vorschlagView';
import { bookingWithEdits, commitOpenLine, lineKeysFor, type LineKeys } from './openLineCommit';
import type { LineCommit } from './PendenzLine';
import { draftedOverridesOf, mergedPayoutOverrides, payoutOverridesOf, previewOverrideRefusal, sameOverrides, withPayoutOverrides } from './payoutOverrides';

type Call = { action: string; input: Record<string, unknown> };

function client(answers: Record<string, RestResponse> = {}): { client: TillClient; calls: Call[] } {
  const calls: Call[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: (input ?? {}) as Record<string, unknown> });
    return answers[action] ?? { status: 200, body: { ok: true, state: 'booked' } };
  };
  return { client: new TillClient(transport), calls };
}

const LEGS = [
  { accountId: 'acc_3400', amountMinor: 21_620, taxCode: 'UST81', taxAmountMinor: 1_620 },
  { accountId: 'acc_6940', amountMinor: -650 },
  { accountId: 'acc_6940', amountMinor: -324, taxCode: 'VST-M', taxAmountMinor: 24 },
  { accountId: 'acc_1095', amountMinor: -500 },
];
const SETTLEMENT = { system: 'kurswerk', processor: 'zahlfix', payoutEventId: 'zf_po_950', planSha256: 'a'.repeat(64) };
const PLAN = LEGS.map((l) => ({ accountId: l.accountId }));

/** A payout's drafted booking with all its parts (synthetic). */
function drafted(): VorschlagItem {
  return {
    actionId: 'act_po',
    actionTool: 'book_bank_line',
    actor: 'system',
    status: 'pending',
    payload: { bankTxnId: 'btx_po', target: { kind: 'accounts', legs: LEGS, settlement: SETTLEMENT }, text: 'Auszahlung Zahlfix' },
    batchable: true,
    certainty: null,
    evidenceReasons: [],
    resolvedAt: null,
    resolvedBy: null,
    closureKind: null,
  } as unknown as VorschlagItem;
}

const base: LineCommit = { text: 'Auszahlung Zahlfix', accountId: null, taxCode: null, changed: false, textChanged: false, star: false, note: undefined, legChanged: false };
const KEYS = { book: 'key-book', rule: 'key-rule' };
const t = (k: string) => k;
const SHOWN = { known: false } as const;

describe('UI pilot unit 2: the overrides a person\'s edits make', () => {
  it('only another account, sorted by leg; an edit back to the plan, a code edit or an unknown leg is none', () => {
    const edits = new Map([
      [2, { accountId: 'acc_6500' }],
      [0, { taxCode: null }],
      [1, { accountId: 'acc_6940' }],
      [9, { accountId: 'acc_6500' }],
      [3, { accountId: 'acc_6570' }],
    ]);
    expect(payoutOverridesOf(PLAN, edits)).toEqual([
      { leg: 2, accountId: 'acc_6500' },
      { leg: 3, accountId: 'acc_6570' },
    ]);
    expect(payoutOverridesOf(PLAN, new Map())).toEqual([]);
  });

  it('withPayoutOverrides leaves the target as drafted (legs, amounts, digest) and adds the overrides to its settlement', () => {
    const target = { kind: 'accounts', legs: LEGS, settlement: SETTLEMENT };
    const next = withPayoutOverrides(target, [{ leg: 2, accountId: 'acc_6500' }]);
    expect(next).toEqual({ kind: 'accounts', legs: LEGS, settlement: { ...SETTLEMENT, overrides: [{ leg: 2, accountId: 'acc_6500' }] } });
    expect(withPayoutOverrides(target, [])).toBe(target);
    expect(withPayoutOverrides({ kind: 'accounts', legs: LEGS }, [{ leg: 2, accountId: 'acc_6500' }])).toEqual({ kind: 'accounts', legs: LEGS });
  });

});

describe('critic F5: the engine\'s refusal at the part', () => {
  it('previewOverrideRefusal names the part the refusal points at, and nothing when the preview books', () => {
    const overrides = [{ leg: 2, accountId: 'acc_6500' }, { leg: 1, accountId: 'acc_2850' }];
    const refused = { ok: true, booking: { bookable: false, verdict: { ok: false, error: 'input_vat_not_deductible', field: 'target.settlement.overrides[1].accountId' } } };
    expect(previewOverrideRefusal(refused, overrides)).toMatchObject({ leg: 1, error: { error: 'input_vat_not_deductible' } });
    expect(previewOverrideRefusal({ ok: true, booking: { bookable: false, verdict: { ok: false, error: 'period_locked' } } }, overrides)).toMatchObject({ leg: null });
    expect(previewOverrideRefusal({ ok: true, booking: { bookable: true } }, overrides)).toBeNull();
    expect(previewOverrideRefusal(refused, [])).toBeNull();
  });
});

describe('UI pilot unit 2: the commit of an edited payout part', () => {
  it('books the line with the drafted target and its overrides under the click\'s key; never approves as drafted', async () => {
    const { client: c, calls } = client();
    const v: LineCommit = { ...base, changed: true, legChanged: true, payoutOverrides: [{ leg: 2, accountId: 'acc_6500' }, { leg: 1, accountId: 'acc_6570' }] };
    const out = await commitOpenLine(c, 'ws_1', drafted(), v, null, SHOWN, KEYS, t);
    expect(out).toMatchObject({ kind: 'done', booked: true, bankTxnId: 'btx_po' });
    const writes = calls.filter((x) => !x.action.startsWith('list_'));
    expect(writes.map((x) => x.action)).toEqual(['book_bank_line']);
    expect(writes[0]?.input).toEqual({
      workspaceId: 'ws_1',
      bankTxnId: 'btx_po',
      target: { kind: 'accounts', legs: LEGS, settlement: { ...SETTLEMENT, overrides: [{ leg: 2, accountId: 'acc_6500' }, { leg: 1, accountId: 'acc_6570' }] } },
      text: 'Auszahlung Zahlfix',
      idempotencyKey: 'key-book',
    });
  });

  it('nothing changed: approved as drafted, no overrides sent', async () => {
    const { client: c, calls } = client();
    await commitOpenLine(c, 'ws_1', drafted(), base, null, SHOWN, KEYS, t);
    expect(calls.map((x) => x.action)).toEqual(['approve_drafted_action']);
  });

  it('bookingWithEdits carries no overrides when the person changed none', () => {
    const input = bookingWithEdits(drafted(), { ...base, changed: true, textChanged: true, text: 'Zahlfix Oktober' }, 'k');
    expect((input?.target as { settlement: Record<string, unknown> }).settlement).toEqual(SETTLEMENT);
  });

  it('other overrides are a new click with a new key; the same overrides keep the click\'s key (a retry never books twice)', () => {
    const kept = new Map<string, LineKeys>();
    const one: LineCommit = { ...base, changed: true, payoutOverrides: [{ leg: 2, accountId: 'acc_6500' }] };
    const a = lineKeysFor(kept, 'act_po', 'btx_po', one, null, () => 'r1');
    expect(lineKeysFor(kept, 'act_po', 'btx_po', { ...one, payoutOverrides: [{ leg: 2, accountId: 'acc_6500' }] }, null, () => 'r2').book).toBe(a.book);
    expect(lineKeysFor(kept, 'act_po', 'btx_po', { ...one, payoutOverrides: [{ leg: 2, accountId: 'acc_6570' }] }, null, () => 'r3').book).not.toBe(a.book);
  });
});

describe('D221 (critic r1 CR-2): the person\'s part edits merge over a payout rule\'s drafted moves', () => {
  const RULE = [{ leg: 1, accountId: 'acc_6575', reason: 'Konto aus der Auszahlungsregel' }, { leg: 2, accountId: 'acc_6575', reason: 'Konto aus der Auszahlungsregel' }];
  it('no edit: the drafted moves exactly, with their reasons, and no change', () => {
    const merged = mergedPayoutOverrides(PLAN, RULE, new Map());
    expect(merged).toEqual(RULE);
    expect(sameOverrides(merged, RULE)).toBe(true);
  });
  it('one part edited keeps the other drafted move', () => {
    const merged = mergedPayoutOverrides(PLAN, RULE, new Map([[2, { accountId: 'acc_6500' }]]));
    expect(merged).toEqual([RULE[0], { leg: 2, accountId: 'acc_6500' }]);
    expect(sameOverrides(merged, RULE)).toBe(false);
  });
  it('a part set back to the plan\'s account drops that leg\'s move; an empty list clears the drafted list', () => {
    const back = mergedPayoutOverrides(PLAN, RULE, new Map([[1, { accountId: PLAN[1]!.accountId }], [2, { accountId: PLAN[2]!.accountId }]]));
    expect(back).toEqual([]);
    const target = { kind: 'accounts', legs: LEGS, settlement: { system: 's', processor: 'p', payoutEventId: 'e', planSha256: 'x', overrides: RULE } };
    expect((withPayoutOverrides(target, back) as { settlement: Record<string, unknown> }).settlement.overrides).toBeUndefined();
    expect(withPayoutOverrides(target, undefined)).toBe(target);
  });
  it('reads the drafted moves off a target, ignoring malformed ones', () => {
    expect(draftedOverridesOf({ settlement: { overrides: [...RULE, { leg: 'x' }, null] } })).toEqual(RULE);
    expect(draftedOverridesOf({ settlement: {} })).toEqual([]);
  });
});
