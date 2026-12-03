/**
 * D216 W8 (critic LOW 5, Studio side): the line shows what approving posts (`postsText`, `bank.booking_text`), and a
 * person's edit of the text alone approves the Vorschlag with that text. Without `postsText` (an engine before W8)
 * everything stays as it was. The exact requests are pinned. Synthetic data only.
 */
import { describe, expect, it } from 'vitest';

import { TillClient, type RestResponse } from '../../lib/client';
import type { VorschlagItem } from '../Agent/vorschlagView';
import { itemOf } from '../Agent/vorschlagView';
import { prefillText } from './lineContext';
import { commitOpenLine, textOnlyApproval } from './openLineCommit';
import type { LineCommit } from './PendenzLine';

const t = (key: string) => key;

function vorschlag(extra: Partial<VorschlagItem> = {}): VorschlagItem {
  return {
    actionId: 'act_1',
    actor: 'agent',
    dialCapability: 'post',
    actionTool: 'book_bank_line',
    payload: { bankTxnId: 'btx_1', text: 'Kaffee fürs Büro', target: { kind: 'accounts', legs: [{ accountId: 'acc_6500', taxCode: 'VST-M', amountMinor: -4870 }] } },
    status: 'pending',
    createdAt: '2026-11-20T08:00:00.000Z',
    batchable: true,
    certainty: null,
    evidenceReasons: [],
    resolvedAt: null,
    resolvedBy: null,
    closureKind: null,
    lineFacts: { date: '2026-11-18', counterparty: 'Papeterie Sonnhalde GmbH', text: 'Rechnung 4711', amountMinor: -4870, currency: 'CHF' },
    ...extra,
  } as VorschlagItem;
}

const commit = (over: Partial<LineCommit> = {}): LineCommit => ({ text: 'Papeterie Sonnhalde GmbH, Rechnung 4711', accountId: 'acc_6500', taxCode: 'VST-M', changed: false, textChanged: false, star: false, note: undefined, legChanged: false, ...over });

function recordingClient() {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const client = new TillClient(async (action, input): Promise<RestResponse> => {
    calls.push({ action, input: (input ?? {}) as Record<string, unknown> });
    return { status: 200, body: { ok: true } };
  });
  return { client, calls };
}

describe('D216 W8: the text a Vorschlag posts', () => {
  it('the engine\'s postsText is read off the answer; null and absent stay apart', () => {
    const base = { actionId: 'a', actor: 'agent', dialCapability: 'post', actionTool: 'book_bank_line', payload: {}, status: 'pending', createdAt: '' };
    expect(itemOf(base as never, { postsText: 'Bank: X, Y', bookingTextMode: 'bank_style' })).toMatchObject({ postsText: 'Bank: X, Y', bookingTextMode: 'bank_style' });
    expect(itemOf(base as never, { postsText: null }).postsText).toBeNull();
    expect('postsText' in itemOf(base as never, {})).toBe(false);
  });

  it('the field starts with what approving posts; without postsText, the agent\'s own text as before', () => {
    expect(prefillText(vorschlag({ postsText: 'Papeterie Sonnhalde GmbH, Rechnung 4711' }))).toBe('Papeterie Sonnhalde GmbH, Rechnung 4711');
    expect(prefillText(vorschlag())).toBe('Kaffee fürs Büro');
    expect(prefillText(vorschlag({ postsText: null }))).toBe('Kaffee fürs Büro');
  });

  it('only a text edit on an unchanged draft, on an engine that says what it posts, approves with the text', () => {
    const v = commit({ changed: true, textChanged: true, text: 'Papeterie, Druckerpapier' });
    expect(textOnlyApproval(vorschlag({ postsText: 'x' }), v)).toBe(true);
    expect(textOnlyApproval(vorschlag(), v)).toBe(false);
    expect(textOnlyApproval(vorschlag({ postsText: 'x' }), { ...v, legChanged: true })).toBe(false);
    expect(textOnlyApproval(vorschlag({ postsText: 'x' }), { ...v, target: { kind: 'existing_entry', entryId: 'je_1' } })).toBe(false);
    expect(textOnlyApproval(vorschlag({ postsText: 'x', changedSinceProposal: true }), v)).toBe(false);
    // Critic W8 HIGH: a host that does not say whether the legs changed never takes the shortcut.
    const { legChanged: _gone, ...unsaid } = v;
    expect(textOnlyApproval(vorschlag({ postsText: 'x' }), unsaid)).toBe(false);
  });

  it('exact requests: an unedited approval sends no text; a text edit sends approve_drafted_action { text }; a leg edit books', async () => {
    const keys = { book: 'k_book', rule: 'k_rule' };
    const plain = recordingClient();
    await commitOpenLine(plain.client, 'ws_1', vorschlag({ postsText: 'Papeterie Sonnhalde GmbH, Rechnung 4711' }), commit(), null, { known: false }, keys, t);
    expect(plain.calls).toEqual([{ action: 'approve_drafted_action', input: { workspaceId: 'ws_1', actionId: 'act_1' } }]);

    const edited = recordingClient();
    await commitOpenLine(edited.client, 'ws_1', vorschlag({ postsText: 'Papeterie Sonnhalde GmbH, Rechnung 4711' }), commit({ changed: true, textChanged: true, text: 'Papeterie, Druckerpapier' }), null, { known: false }, keys, t);
    expect(edited.calls).toEqual([{ action: 'approve_drafted_action', input: { workspaceId: 'ws_1', actionId: 'act_1', text: 'Papeterie, Druckerpapier' } }]);

    const leg = recordingClient();
    await commitOpenLine(leg.client, 'ws_1', vorschlag({ postsText: 'x' }), commit({ changed: true, textChanged: true, legChanged: true, accountId: 'acc_6570', text: 'Papeterie, Druckerpapier' }), null, { known: false }, keys, t);
    expect(leg.calls.map((c) => c.action)).toEqual(['book_bank_line']);

    // An engine before W8: a text edit books the person's own booking, exactly as before.
    const before = recordingClient();
    await commitOpenLine(before.client, 'ws_1', vorschlag(), commit({ changed: true, textChanged: true, text: 'Papeterie, Druckerpapier' }), null, { known: false }, keys, t);
    expect(before.calls.map((c) => c.action)).toEqual(['book_bank_line']);
  });
});
