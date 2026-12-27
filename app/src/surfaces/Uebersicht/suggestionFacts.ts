/**
 * D214 points 10 (U6, U7): what a Vorschlag row on the Übersicht card says, so it says what Pendenzen says.
 *
 * U6. Pendenzen names what a bank Vorschlag books onto from the engine's `attention_list` (`targetOf` in
 * `src/core/attention/vorschlaege.ts`, read by the `vorschlagFacts` closure inside `Attention.tsx`): the booking
 * account in words, "6100 Unterhalt und Reparaturen", and "+n" for further legs, for a booking to accounts AND
 * for a booking by a Buchungsregel (the rule's legs as they stand now). The card reads `list_drafted_actions`,
 * whose shared `rowFacts` knows the legs of an `accounts` target only, so a Vorschlag booked by a rule said
 * "Bankzeile buchen" here and the account in Pendenzen. The Pendenzen helper is a closure over Pendenzen's own
 * read and cannot be imported (and `Attention/**` belongs to D212 while it is open), so this module states the
 * same rule over what the card has: the payload, the line context's rules, and the chart's names.
 *
 * D261. A receipt link to a bank line (`files_link`) names its file where the account would stand.
 *
 * U7. A VAT filing Vorschlag that says only "MWST-Abrechnung" names its period ("MWST Q3 2026") when the payload
 * carries one; the amount shows only where the item already carries it (`rowFacts`), never computed here.
 *
 * THESE GO when D212's shared row builds its facts from one helper for both surfaces (`PendenzLine`).
 */
import { VAT_PERIOD_LABEL, periodTitle } from '../../lib/vatPeriodLabel';
import type { AccountNameMap } from '../Agent/vorschlagDetails';
import type { RowFacts, VorschlagItem } from '../Agent/vorschlagView';
import type { RuleInfo } from '../Attention/lineContext';

type T = (key: string, params?: Record<string, string | number>) => string;

const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** The engine's `legsWords`: the first leg's account in words, "+n" for the legs after it. */
function legsWords(legs: readonly { accountId: string | null }[], names: AccountNameMap): string | null {
  const first = legs[0]?.accountId ?? null;
  if (first === null) return null;
  const words = names.get(first) ?? null;
  if (words === null) return null;
  return legs.length > 1 ? `${words} +${legs.length - 1}` : words;
}

/** The Pendenzen target words for a target kind the engine names no account for. */
const TARGET_KIND_KEY: Readonly<Record<string, string>> = {
  open_item: 'attention.vorschlag.target.openItem',
  existing_entry: 'attention.vorschlag.target.existingEntry',
  payment_batch: 'attention.vorschlag.target.paymentBatch',
  rule: 'attention.vorschlag.target.rule',
};

/**
 * What a bank Vorschlag books onto, in Pendenzen's words, or null when the card's own `rowFacts` already says
 * the same (or nothing better is known).
 */
export function targetWords(t: T, item: Pick<VorschlagItem, 'actionTool' | 'payload'>, rules: ReadonlyMap<string, RuleInfo>, names: AccountNameMap): string | null {
  const p = item.payload;
  if (item.actionTool === 'create_entry_for_txn') {
    const id = str(p.contraAccountId) ?? str(p.accountId);
    return id === null ? null : (names.get(id) ?? null);
  }
  if (item.actionTool !== 'book_bank_line') return null;
  const target = rec(p.target);
  const kind = str(target.kind) ?? '';
  if (kind === 'accounts') {
    const legs = Array.isArray(target.legs) ? target.legs.map((l) => ({ accountId: str(rec(l).accountId) ?? str(rec(l).account) })) : [];
    return legsWords(legs, names);
  }
  if (kind === 'rule') {
    const rule = rules.get(str(target.standardId) ?? '');
    const words = rule === undefined ? null : legsWords(rule.legs, names);
    return words ?? t(TARGET_KIND_KEY.rule as string);
  }
  const key = TARGET_KIND_KEY[kind];
  return key === undefined ? null : t(key);
}

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})/;
/** A subject that names a VAT return and nothing else: "MWST-Abrechnung", "MWST Abrechnung", "Mehrwertsteuer". */
const BARE_VAT = /^\s*(mwst[\s-]*abrechnung|mehrwertsteuer(abrechnung)?|vat return)\s*$/i;

/** The VAT period a payload names: `period` ("2026-Q3"), or `from`/`to` (or `periodFrom`/`periodTo`) of one quarter. */
export function vatPeriodWords(payload: Record<string, unknown>): string | null {
  const period = str(payload.period) ?? str(payload.vatPeriod);
  const q = period === null ? null : VAT_PERIOD_LABEL.exec(period);
  if (q !== null) return /^[QH]/.test(q[2] as string) ? `${q[2]} ${q[1]}` : periodTitle(q[0]);
  const from = ISO_DAY.exec(str(payload.from) ?? str(payload.periodFrom) ?? '');
  const to = ISO_DAY.exec(str(payload.to) ?? str(payload.periodTo) ?? str(payload.periodEnd) ?? '');
  if (from === null || to === null || from[1] !== to[1]) return null;
  const m0 = Number(from[2]);
  const m1 = Number(to[2]);
  if (from[3] !== '01') return null;
  if (m1 - m0 === 2 && (m0 - 1) % 3 === 0) return `Q${(m0 - 1) / 3 + 1} ${from[1]}`;
  if (m1 - m0 === 5 && (m0 === 1 || m0 === 7)) return `${m0 === 1 ? 'H1' : 'H2'} ${from[1]}`;
  if (m0 === 1 && m1 === 12) return from[1] as string;
  return null;
}

/**
 * The card row's facts, made to say what Pendenzen says: the booking target in words (U6) and a VAT row's
 * period (U7). Everything else is `rowFacts` unchanged.
 */
export function cardFacts(t: T, item: VorschlagItem, base: RowFacts, rules: ReadonlyMap<string, RuleInfo>, names: AccountNameMap): RowFacts {
  const facts: RowFacts = { ...base };
  const target = targetWords(t, item, rules, names);
  if (target !== null && target !== facts.subject) facts.kind = target;
  // D261 (the Belege group): a receipt link to a bank line names its file where the account would stand (the engine's
  // `payloadLabels.fileId`); the line's counterparty and text come from its `lineFacts` as on any bank row.
  const file = item.actionTool === 'files_link' ? item.payloadLabels?.fileId : undefined;
  if (typeof file === 'string' && file !== '') facts.kind = file;
  if (BARE_VAT.test(facts.subject)) {
    const period = vatPeriodWords(item.payload);
    if (period !== null) facts.subject = t('dashboard.suggestions.vatPeriod', { period });
  }
  return facts;
}
