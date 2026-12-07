/**
 * D261 fix 2 (c, d): folding a VAT line into its expense part, naming each part by its own words and a Sammelauftrag's
 * payments as steps are a DISPLAY change only. What a booking sends stays byte for byte what it was:
 *
 *  - Pendenzen (`commitOpenLine`): the untouched approval (`approve_drafted_action`) and a text-edited booking
 *    (`book_bank_line` with the drafted target as stored) send the same calls before and after the open line's view
 *    is built, the Vorschlag deep-frozen while the view is built (any write to it throws).
 *  - Bank (`draftTargetOf` -> `bookTargetOf`): the `book_bank_line` target and the `compose_entry` request (the journal
 *    lines the engine composes, `bankComposeRequest`) are the same with the leg words the parse now keeps as without
 *    them (the parse before fix 2), and the same before and after the view is built on the frozen draft.
 *
 * The engine posts from that target (`book_bank_line`) and those intent lines; equal inputs give equal entries.
 * SYNTHETIC BY CONSTRUCTION: invented creditors, accounts, codes and amounts.
 */
import { describe, expect, it } from 'vitest';

import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import type { VorschlagItem } from '../../surfaces/Agent/vorschlagView';
import { commitOpenLine } from '../../surfaces/Attention/openLineCommit';
import type { LineCommit } from '../../surfaces/Attention/PendenzLine';
import { bankComposeRequest } from '../../surfaces/Bank/bankCompose';
import { bookTargetOf, draftTargetOf, type DraftTarget } from '../../surfaces/Bank/model';
import { captionsPerLeg, draftedSteps, inputTaxCodeFor, type BookingStep } from './steps';

const CODES = [
  { code: 'VM81', kind: 'input_material', rateBp: 810, formLine: '400' },
  { code: 'VM26', kind: 'input_material', rateBp: 260, formLine: '400' },
  { code: 'VI81', kind: 'input_invest', rateBp: 810, formLine: '405' },
];
const NUMBER: Record<string, string> = { acc_1170: '1170', acc_1171: '1171' };
const isVat = (id: string) => NUMBER[id] !== undefined;
const codeFor = (vatId: string, vat: number, net: number) => inputTaxCodeFor(CODES, NUMBER[vatId] ?? null, vat, net);

/** (a) A Sammelauftrag: one debit paying twelve creditor invoices, each leg with its own words and code. */
const CREDITORS = ['Rösterei Beispiel AG', 'Milchhof Muster', 'Papeterie Testweg', 'Reinigung Probe GmbH', 'Mühle Erfunden AG', 'Bäckerei Fiktiv', 'Druck Muster AG', 'Getränke Probe', 'Gemüse Beispiel', 'Verpackung Test AG', 'Service Erfunden', 'Transport Fiktiv GmbH'];
const SAMMEL_LEGS = CREDITORS.map((c, i) => ({
  accountId: i % 3 === 2 ? 'acc_6500' : 'acc_4200',
  amountMinor: 10_000 + i * 1_337,
  ...(i % 3 === 2 ? {} : { taxCode: i % 2 === 0 ? 'VM26' : 'VM81' }),
  description: `${c}, R-${4400 + i}`,
}));
/** (b) One expense with its input tax drafted as its own 1170 leg. */
const VAT_LEG_LEGS = [
  { accountId: 'acc_4200', amountMinor: 10_000 },
  { accountId: 'acc_1170', amountMinor: 810 },
];

const CASES = [
  { name: '(a) the 12-part Sammelauftrag', legs: SAMMEL_LEGS, text: 'Sammelauftrag Kreditoren' },
  { name: '(b) an expense with its 1170 VAT leg', legs: VAT_LEG_LEGS, text: 'Rohkaffee, R-17' },
];

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

// Legs carry the line's direction (positive); the line is money out.
const lineMinorOf = (legs: readonly { amountMinor: number }[]) => -legs.reduce((s, l) => s + l.amountMinor, 0);

/** The Pendenzen open line's view of a multi-leg draft, as FullLine builds it (no engine captions: the fold path). */
function pendenzenView(action: VorschlagItem): BookingStep[] {
  const target = action.payload.target as { legs: { accountId: string; amountMinor: number; taxCode?: string; description?: string }[] };
  const legs = target.legs.map((x) => ({ accountId: x.accountId, amountMinor: x.amountMinor, taxCode: x.taxCode ?? null, description: x.description ?? null }));
  return draftedSteps({ legs, bankId: 'acc_1020', lineMinor: lineMinorOf(legs), captions: captionsPerLeg(legs, null), isVatAccount: isVat, codeFor });
}

/** The Bank open line's view of a multi-leg draft, as BankLedgerLine builds it (read, every part). */
function bankView(target: DraftTarget): BookingStep[] {
  if (target.kind !== 'accounts') throw new Error('accounts expected');
  const legs = target.legs.map((l) => ({ accountId: l.accountId, amountMinor: l.amountMinor, taxCode: l.taxCode === '' ? null : l.taxCode, description: l.description ?? null }));
  return draftedSteps({ legs, bankId: 'acc_1020', lineMinor: lineMinorOf(legs), captions: captionsPerLeg(legs, null), isVatAccount: isVat, codeFor });
}

function action(legs: readonly object[], text: string): VorschlagItem {
  return {
    actionId: 'act_d261',
    actionTool: 'book_bank_line',
    actor: 'agent:bookkeeper',
    status: 'pending',
    payload: { bankTxnId: 'btx_d261', target: { kind: 'accounts', legs }, text },
    batchable: true,
    certainty: null,
    evidenceReasons: [],
    resolvedAt: null,
    resolvedBy: null,
    closureKind: null,
  } as unknown as VorschlagItem;
}

async function sends(item: VorschlagItem, v: LineCommit): Promise<{ action: string; input: Record<string, unknown> }[]> {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const transport: Transport = async (verb, input) => {
    calls.push({ action: verb, input: (input ?? {}) as Record<string, unknown> });
    return { status: 200, body: { ok: true, state: 'booked' } } as RestResponse;
  };
  await commitOpenLine(new TillClient(transport), 'ws_t', item, v, null, { known: false }, { book: 'key-book', rule: 'key-rule' }, (k: string) => k);
  return calls.filter((c) => !c.action.startsWith('list_'));
}

describe('D261 fix 2: the folded view changes no posting', () => {
  for (const c of CASES) {
    it(`Pendenzen ${c.name}: the approval and a text-edited booking send the same calls, the view built on the frozen Vorschlag`, async () => {
      const untouched: LineCommit = { text: c.text, accountId: null, taxCode: null, changed: false, textChanged: false, legChanged: false, star: false, note: undefined };
      const edited: LineCommit = { ...untouched, text: `${c.text} (Dez.)`, changed: true, textChanged: true };
      const before = [await sends(action(structuredClone(c.legs), c.text), untouched), await sends(action(structuredClone(c.legs), c.text), edited)];

      const frozen = deepFreeze(action(structuredClone(c.legs), c.text));
      const view = pendenzenView(frozen);
      const after = [await sends(frozen, untouched), await sends(frozen, edited)];

      expect(after).toStrictEqual(before);
      expect(JSON.stringify(after)).toBe(JSON.stringify(before));
      // The text-edited booking sends the drafted legs exactly as the agent stored them (words and all).
      expect(before[1]?.[0]?.input.target).toStrictEqual({ kind: 'accounts', legs: c.legs });
      // ... while the view did fold: (a) a step per payment, (b) one part carrying the 1170 line as its VAT.
      if (c.legs === SAMMEL_LEGS) expect(view).toHaveLength(12);
      else expect(view[0]?.parts.map((p) => [p.grossMinor, p.vatMinor, p.taxCode, p.vatAccountId])).toEqual([[10_810, 810, 'VM81', 'acc_1170']]);
    });

    it(`Bank ${c.name}: the book_bank_line target and the compose_entry lines, with and without the leg words, before and after the view`, () => {
      const target = draftTargetOf({ kind: 'accounts', legs: structuredClone(c.legs) });
      if (target === null || target.kind !== 'accounts') throw new Error('no accounts target');
      // The parse before fix 2 kept no leg words.
      const preFix: DraftTarget = { ...target, legs: target.legs.map(({ description: _words, ...l }) => l) };
      const line = { amountMinor: lineMinorOf(c.legs), bookingDate: '2026-12-01', valueDate: '2026-12-01' };
      const payload = bookTargetOf(target);
      const compose = bankComposeRequest(line, target.legs, 'acc_1020');
      expect(payload).toStrictEqual(bookTargetOf(preFix));
      expect(compose).toStrictEqual(bankComposeRequest(line, preFix.legs, 'acc_1020'));

      deepFreeze(target);
      const view = bankView(target);
      expect(view.length).toBeGreaterThan(0);
      expect(JSON.stringify(bookTargetOf(target))).toBe(JSON.stringify(payload));
      expect(bankComposeRequest(line, target.legs, 'acc_1020')).toStrictEqual(compose);
      // The posting keeps every leg as drafted: (b) still books 4200 and 1170 as two lines, untaxed.
      expect((payload as { legs: unknown[] }).legs).toStrictEqual(c.legs.map((l) => ({ accountId: l.accountId, amountMinor: l.amountMinor, ...('taxCode' in l ? { taxCode: l.taxCode } : {}) })));
    });
  }
});
