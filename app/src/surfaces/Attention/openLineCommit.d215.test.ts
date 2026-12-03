/**
 * D215 points 2 and 6, THE MONEY PATH of the full Buchungszeile on Pendenzen and the Übersicht (both surfaces send
 * through `commitOpenLine`): what the Studio sends for each booking the person may choose otherwise than the
 * agent drafted it, and that an unchanged draft is still approved as drafted.
 *
 *  - rule: `book_bank_line { target: { kind: 'rule', standardId, asks: {} } }`, the edited text with it;
 *  - accounts with several legs: every leg with its account, code and gross amount;
 *  - open item: `book_bank_line { target: { kind: 'open_item', documentId } }`, no booking text;
 *  - existing entry: `book_bank_line { target: { kind: 'existing_entry', entryId } }`, no text, no attachment;
 *  - ignore: `ignore_bank_line { reason, note? }`, never `book_bank_line`;
 *  - nothing changed: `approve_drafted_action` only.
 *
 * Every chosen booking runs under the click's one key, never saves a rule, and is refused (books nothing) on a
 * Vorschlag that is no bank booking. SYNTHETIC BY CONSTRUCTION: invented ids and amounts.
 */
import { describe, expect, it } from 'vitest';

import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import type { VorschlagItem } from '../Agent/vorschlagView';
import { commitOpenLine, decisionWithTarget, lineKeysFor, type LineKeys } from './openLineCommit';
import type { LineCommit, LineTarget } from './PendenzLine';

type Call = { action: string; input: Record<string, unknown> };

function client(answers: Record<string, RestResponse> = {}): { client: TillClient; calls: Call[] } {
  const calls: Call[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: (input ?? {}) as Record<string, unknown> });
    return answers[action] ?? { status: 200, body: { ok: true, state: 'booked' } };
  };
  return { client: new TillClient(transport), calls };
}

/** An agent's drafted booking of one bank line to one account (synthetic). */
function drafted(over: Partial<VorschlagItem> = {}): VorschlagItem {
  return {
    actionId: 'act_1',
    actionTool: 'book_bank_line',
    actor: 'agent:bookkeeper',
    status: 'pending',
    payload: { bankTxnId: 'btx_1', target: { kind: 'accounts', legs: [{ accountId: 'acc_6570', taxCode: 'V81', amountMinor: 2137 }] }, text: 'Abo Designwerkzeug' },
    batchable: true,
    certainty: null,
    evidenceReasons: [],
    resolvedAt: null,
    resolvedBy: null,
    closureKind: null,
    ...over,
  } as unknown as VorschlagItem;
}

const base: LineCommit = { text: 'Abo Designwerkzeug', accountId: 'acc_6570', taxCode: 'V81', changed: false, textChanged: false, star: false, note: undefined };
const withTarget = (target: LineTarget, over: Partial<LineCommit> = {}): LineCommit => ({ ...base, changed: true, target, ...over });
const KEYS = { book: 'key-book', rule: 'key-rule' };
const t = (k: string) => k;
const SHOWN = { known: false } as const;

const writes = (calls: Call[]) => calls.filter((c) => !c.action.startsWith('list_'));

describe('D215 money path: the booking the person chose on the full Buchungszeile', () => {
  it('nothing changed: approve_drafted_action, exactly as before, and nothing else', async () => {
    const { client: c, calls } = client();
    const out = await commitOpenLine(c, 'ws_t', drafted(), base, null, SHOWN, KEYS, t);
    expect(out).toMatchObject({ kind: 'done', booked: true, bankTxnId: 'btx_1', rule: null });
    expect(writes(calls)).toEqual([{ action: 'approve_drafted_action', input: { workspaceId: 'ws_t', actionId: 'act_1' } }]);
  });

  it('another rule: book_bank_line by that rule (asks left to the engine), the edited text with it, under the click key', async () => {
    const { client: c, calls } = client();
    const out = await commitOpenLine(c, 'ws_t', drafted(), withTarget({ kind: 'rule', standardId: 'std_hb' }, { text: 'Kontoführung', textChanged: true }), null, SHOWN, KEYS, t);
    expect(out).toMatchObject({ kind: 'done', booked: true, rule: null });
    expect(writes(calls)).toEqual([
      {
        action: 'book_bank_line',
        input: { workspaceId: 'ws_t', bankTxnId: 'btx_1', target: { kind: 'rule', standardId: 'std_hb', asks: {} }, text: 'Kontoführung', idempotencyKey: 'key-book' },
      },
    ]);
  });

  it('a rule with the text unedited carries the draft\'s own text, never a new one', async () => {
    const { client: c, calls } = client();
    await commitOpenLine(c, 'ws_t', drafted(), withTarget({ kind: 'rule', standardId: 'std_hb' }), null, SHOWN, KEYS, t);
    expect(writes(calls)[0]?.input.text).toBe('Abo Designwerkzeug');
  });

  it('several legs (Aufteilen): every leg with its account, code and gross amount, the Durchlaufkonto only when kept', async () => {
    const { client: c, calls } = client();
    const legs = [
      { accountId: 'acc_6570', taxCode: 'V81', amountMinor: 1500 },
      { accountId: 'acc_6500', taxCode: null, amountMinor: 637 },
    ];
    await commitOpenLine(c, 'ws_t', drafted(), withTarget({ kind: 'accounts', legs }), null, SHOWN, KEYS, t);
    expect(writes(calls)).toEqual([
      {
        action: 'book_bank_line',
        input: {
          workspaceId: 'ws_t',
          bankTxnId: 'btx_1',
          target: { kind: 'accounts', legs: [{ accountId: 'acc_6570', amountMinor: 1500, taxCode: 'V81' }, { accountId: 'acc_6500', amountMinor: 637 }] },
          text: 'Abo Designwerkzeug',
          idempotencyKey: 'key-book',
        },
      },
    ]);
    const via = decisionWithTarget(drafted(), withTarget({ kind: 'accounts', legs, viaAccountId: 'acc_1095' }), 'k');
    expect(via?.input.target).toMatchObject({ viaAccountId: 'acc_1095' });
  });

  it('an open item: book_bank_line { open_item, documentId }, no booking text', async () => {
    const { client: c, calls } = client();
    await commitOpenLine(c, 'ws_t', drafted(), withTarget({ kind: 'open_item', documentId: 'doc_r41' }, { text: 'anders', textChanged: true }), null, SHOWN, KEYS, t);
    expect(writes(calls)).toEqual([{ action: 'book_bank_line', input: { workspaceId: 'ws_t', bankTxnId: 'btx_1', target: { kind: 'open_item', documentId: 'doc_r41' }, idempotencyKey: 'key-book' } }]);
  });

  it('an existing entry (Abgleichen): book_bank_line { existing_entry, entryId }, no text and no attachment', async () => {
    const { client: c, calls } = client();
    const action = drafted({ payload: { ...drafted().payload, attach: ['file_1'] } } as Partial<VorschlagItem>);
    await commitOpenLine(c, 'ws_t', action, withTarget({ kind: 'existing_entry', entryId: 'je_311' }), null, SHOWN, KEYS, t);
    expect(writes(calls)).toEqual([{ action: 'book_bank_line', input: { workspaceId: 'ws_t', bankTxnId: 'btx_1', target: { kind: 'existing_entry', entryId: 'je_311' }, idempotencyKey: 'key-book' } }]);
  });

  it('Ignorieren: ignore_bank_line with the reason, never book_bank_line or approve_drafted_action', async () => {
    const { client: c, calls } = client();
    const out = await commitOpenLine(c, 'ws_t', drafted(), withTarget({ kind: 'ignore', reason: 'clearing_account' }), null, SHOWN, KEYS, t);
    expect(out).toMatchObject({ kind: 'done', booked: true, bankTxnId: 'btx_1', rule: null });
    expect(writes(calls)).toEqual([{ action: 'ignore_bank_line', input: { workspaceId: 'ws_t', bankTxnId: 'btx_1', reason: 'clearing_account', idempotencyKey: 'key-book' } }]);
  });

  it('a chosen booking never saves a rule, even with the star pressed, and reads no slot', async () => {
    const { client: c, calls } = client();
    await commitOpenLine(c, 'ws_t', drafted(), withTarget({ kind: 'rule', standardId: 'std_hb' }, { star: true }), null, SHOWN, KEYS, t);
    expect(calls.map((x) => x.action)).toEqual(['book_bank_line']);
  });

  it('a refusal books nothing more and claims no approval', async () => {
    const { client: c, calls } = client({ book_bank_line: { status: 200, body: { ok: false, error: 'rule_needs_amount' } } });
    const out = await commitOpenLine(c, 'ws_t', drafted(), withTarget({ kind: 'rule', standardId: 'std_ask' }), null, SHOWN, KEYS, t);
    expect(out).toMatchObject({ kind: 'refused', approved: false, refusal: { error: 'rule_needs_amount' } });
    expect(calls.map((x) => x.action)).toEqual(['book_bank_line']);
  });

  it('a target on a Vorschlag that is no bank booking sends nothing', async () => {
    const { client: c, calls } = client();
    const other = drafted({ actionTool: 'create_invoice', payload: { contactId: 'c1' } } as Partial<VorschlagItem>);
    const out = await commitOpenLine(c, 'ws_t', other, withTarget({ kind: 'ignore', reason: 'other' }), null, SHOWN, KEYS, t);
    expect(out).toMatchObject({ kind: 'refused', approved: false });
    expect(calls).toEqual([]);
  });

  it('the click key: the same target again reuses it (a retry books once), another target mints a new one', () => {
    const kept = new Map<string, LineKeys>();
    const a = lineKeysFor(kept, 'act_1', 'btx_1', withTarget({ kind: 'rule', standardId: 'std_hb' }), null, (b) => `rule:${b}`);
    const again = lineKeysFor(kept, 'act_1', 'btx_1', withTarget({ kind: 'rule', standardId: 'std_hb' }), null, (b) => `rule:${b}`);
    const other = lineKeysFor(kept, 'act_1', 'btx_1', withTarget({ kind: 'rule', standardId: 'std_other' }), null, (b) => `rule:${b}`);
    expect(again.book).toBe(a.book);
    expect(other.book).not.toBe(a.book);
  });

  it('critic F5: an ignore without a reason sends none (the engine applies the workspace default); a rule\'s note travels', () => {
    const plain = decisionWithTarget(drafted(), withTarget({ kind: 'ignore' }), 'k');
    expect(plain).toEqual({ verb: 'ignore_bank_line', input: { bankTxnId: 'btx_1', idempotencyKey: 'k' } });
    const byRule = decisionWithTarget(drafted(), withTarget({ kind: 'ignore', note: 'Übertrag eigene Konten', standardId: 'std_ign' }), 'k');
    expect(byRule?.input).toEqual({ bankTxnId: 'btx_1', note: 'Übertrag eigene Konten', standardId: 'std_ign', idempotencyKey: 'k' });
  });
});


describe('D216 W3/F4: a booking that leaves a payout\'s events open says so to its host', () => {
  const LEFT = { warnings: ['payout_events_left_open'], payoutEventsLeftOpen: [{ system: 'zahlhaus', processor: 'zahlhaus', payoutEventId: 'po_1', eventIds: ['ev_1', 'ev_2', 'ev_3'] }] };

  it('the person\'s own booking: book_bank_line answers the warning, the outcome carries it', async () => {
    const { client: c } = client({ book_bank_line: { status: 200, body: { ok: true, state: 'booked', ...LEFT } } });
    const out = await commitOpenLine(c, 'ws_1', drafted(), { ...base, accountId: 'acc_6500', changed: true, legChanged: true }, null, SHOWN, KEYS, t);
    expect(out).toMatchObject({ kind: 'done', leftOpen: { count: 3 } });
  });

  it('an approval as drafted: the warning under result is carried too', async () => {
    const { client: c } = client({ approve_drafted_action: { status: 200, body: { ok: true, status: 'executed', result: { ok: true, ...LEFT } } } });
    const out = await commitOpenLine(c, 'ws_1', drafted(), base, null, SHOWN, KEYS, t);
    expect(out).toMatchObject({ kind: 'done', leftOpen: { count: 3 } });
  });

  it('no warning: leftOpen is null', async () => {
    const { client: c } = client();
    const out = await commitOpenLine(c, 'ws_1', drafted(), base, null, SHOWN, KEYS, t);
    expect(out).toMatchObject({ kind: 'done', leftOpen: null });
  });
});
