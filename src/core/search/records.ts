/**
 * D212 phase C (D216 W2): the READERS of the six record kinds `search_global` finds (`SEARCHABLE_RECORD_KINDS`
 * in `registry.ts`): per kind, one tenant-scoped SELECT (§H-TENANT: `workspace_id = ?` on every table it reads,
 * joins included) that turns each row into a candidate with its title, its searchable text, its amounts in
 * Rappen and its ISO dates. `recordQuery.ts` decides which candidates match; `searchGlobal.ts` ranks and pages.
 *
 * A PURE READ, like the rest of the verb: no row is written, no index exists to go stale, a record booked a
 * second ago is found on the next call. Every reader is bounded (`RECORD_SCAN_LIMIT`, newest first) so a book
 * of many years answers in time; a kind that reached the bound says so in `truncatedKinds` instead of
 * pretending its older rows do not exist.
 *
 * What each kind offers (text, then amounts, then dates):
 *  - `bank_line`: counterparty name and IBAN, remittance, reference, entry reference, the Bankkonto's name,
 *    the currency; the amount; the booking and value date.
 *  - `journal_entry`: text, reference, the entry number, the account numbers and names of its lines; every
 *    line's amount and the entry's total; the entry date.
 *  - `account`: number, name, type, default VAT code (archived accounts included: a search finds them).
 *  - `bank_rule`: the rule's name, its counterparty, its match text, the account's number and name (live
 *    rules only: a superseded version is history, not a rule).
 *  - `settlement_event`: the event id, its kind, the source, the payout reference and the processor's own
 *    references (`refs`, keys and values); gross, net and VAT; the day.
 *  - `vorschlag`: a PENDING Vorschlag's verb, its text and reason, and for a bank-line verb the line's
 *    counterparty and remittance (only for a caller who may read bank lines, `read_sales`); its amounts; its
 *    line's date. A Vorschlag of a correspondence verb is never read (US-G07.6).
 */

import type { WorkspaceContext } from '../context.js';
import { foldSearchText, type RecordHaystack } from './recordQuery.js';

/** The most rows one record kind reads per search, newest first. */
export const RECORD_SCAN_LIMIT = 20_000;

/** One record a reader offers the matcher. */
export interface RecordCandidate extends RecordHaystack {
  id: string;
  title: string;
  snippet?: string;
  createdAt: string;
  /** The record's own date (ISO day), when it has one. */
  date?: string;
  /** The record's own amount, signed as the record states it, when it has one. */
  amountMinor?: number;
  currency?: string;
}

export type RecordReader = (ctx: WorkspaceContext) => RecordCandidate[];

function joinText(parts: readonly (string | number | null | undefined)[]): string {
  return foldSearchText(parts.filter((p) => p !== null && p !== undefined && p !== '').join(' '));
}

function nums(csv: string | null): number[] {
  if (csv === null || csv === '') return [];
  return csv
    .split(',')
    .map((s) => Number(s))
    .filter((n) => Number.isSafeInteger(n) && n !== 0)
    .map((n) => Math.abs(n));
}

function bankLines(ctx: WorkspaceContext): RecordCandidate[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT t.id, t.amount_minor, t.currency, t.credit_debit, t.booking_date, t.value_date, t.entry_ref, t.reference_value,
              t.payer_name, t.created_at, d.counterparty_name, d.counterparty_iban, d.remittance_text, a.name AS account_name
         FROM bank_txn t
         LEFT JOIN bank_txn_detail d ON d.bank_txn_id = t.id AND d.workspace_id = t.workspace_id
         LEFT JOIN bank_account a ON a.id = t.bank_account_id AND a.workspace_id = t.workspace_id
        WHERE t.workspace_id = ?
        ORDER BY t.created_at DESC, t.id LIMIT ?`,
    )
    .all(ctx.workspaceId, RECORD_SCAN_LIMIT) as {
    id: string;
    amount_minor: number;
    currency: string;
    credit_debit: string;
    booking_date: string | null;
    value_date: string | null;
    entry_ref: string | null;
    reference_value: string | null;
    payer_name: string | null;
    created_at: string;
    counterparty_name: string | null;
    counterparty_iban: string | null;
    remittance_text: string | null;
    account_name: string | null;
  }[];
  return rows.map((r) => {
    const name = r.counterparty_name ?? r.payer_name;
    const signed = r.credit_debit === 'CRDT' ? r.amount_minor : 0 - r.amount_minor;
    const date = r.booking_date ?? r.value_date ?? r.created_at.slice(0, 10);
    return {
      id: r.id,
      title: name ?? r.remittance_text ?? r.entry_ref ?? r.id,
      ...(r.remittance_text !== null && name !== null ? { snippet: r.remittance_text } : {}),
      createdAt: r.created_at,
      date,
      amountMinor: signed,
      currency: r.currency,
      text: joinText([name, r.counterparty_iban, r.remittance_text, r.reference_value, r.entry_ref, r.account_name, r.currency]),
      amounts: [r.amount_minor],
      dates: [r.booking_date, r.value_date].filter((d): d is string => d !== null),
    };
  });
}

// `journalEntries` joins the chart (`account`) and `bankLines` its own Bankkonto: each the same capability as the
// kind itself (`read_books`, `read_sales`), so neither join widens what the caller may read.
function journalEntries(ctx: WorkspaceContext): RecordCandidate[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT e.id, e.date, e.ref, e.description, e.status, e.created_at, n.display AS number,
              group_concat(l.base_debit_minor + l.base_credit_minor) AS amounts,
              SUM(l.base_debit_minor) AS total,
              group_concat(a.number || ' ' || a.name, ' ') AS accounts
         FROM journal_entry e
         LEFT JOIN journal_entry_number n ON n.entry_id = e.id AND n.workspace_id = e.workspace_id
         LEFT JOIN journal_line l ON l.entry_id = e.id
         LEFT JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
        WHERE e.workspace_id = ?
        GROUP BY e.id
        ORDER BY e.created_at DESC, e.id LIMIT ?`,
    )
    .all(ctx.workspaceId, RECORD_SCAN_LIMIT) as {
    id: string;
    date: string;
    ref: string | null;
    description: string | null;
    status: string;
    created_at: string;
    number: string | null;
    amounts: string | null;
    total: number | null;
    accounts: string | null;
  }[];
  return rows.map((r) => ({
    id: r.id,
    title: r.description ?? r.ref ?? r.number ?? r.id,
    ...(r.number !== null ? { snippet: r.number } : {}),
    createdAt: r.created_at,
    date: r.date,
    ...(r.total !== null ? { amountMinor: r.total } : {}),
    text: joinText([r.description, r.ref, r.number, r.accounts]),
    amounts: [...nums(r.amounts), ...(r.total !== null && r.total !== 0 ? [r.total] : [])],
    dates: [r.date],
  }));
}

function accounts(ctx: WorkspaceContext): RecordCandidate[] {
  const rows = ctx.store.db
    .prepare('SELECT id, number, name, type, vat_code_default FROM account WHERE workspace_id = ? ORDER BY number, id LIMIT ?')
    .all(ctx.workspaceId, RECORD_SCAN_LIMIT) as { id: string; number: string; name: string; type: string; vat_code_default: string | null }[];
  // An account carries no creation time: the chart order (by number) is its order, so ties rank by number.
  return rows.map((r) => ({
    id: r.id,
    title: `${r.number} ${r.name}`,
    createdAt: '',
    text: joinText([r.number, r.name, r.type, r.vat_code_default]),
    amounts: [],
    dates: [],
  }));
}

/**
 * THE JOIN FENCE (security review, 20.11.2026): a reader reaches into another kind's table only when the caller
 * may read THAT kind too, with the capability of that kind's own row in `SEARCHABLE_RECORD_KINDS` (bank data:
 * `read_sales`, the chart: `read_books`). Without it the join is skipped, so nothing of the other kind becomes
 * searchable or reaches the hit. The kind's own capability is asserted by `searchGlobal` before its reader runs.
 */
function mayRead(ctx: WorkspaceContext, capability: 'read_sales' | 'read_books'): boolean {
  return ctx.capabilities.assert(capability).ok;
}

function bankRules(ctx: WorkspaceContext): RecordCandidate[] {
  // The account a rule books to is the chart's (`read_books`); a caller without it searches the rule's own words.
  if (!mayRead(ctx, 'read_books')) {
    const own = ctx.store.db
      .prepare(
        `SELECT id, label, counterparty_label, match_text, set_at FROM bank_standard
          WHERE workspace_id = ? AND superseded_at IS NULL ORDER BY set_at DESC, id LIMIT ?`,
      )
      .all(ctx.workspaceId, RECORD_SCAN_LIMIT) as { id: string; label: string | null; counterparty_label: string; match_text: string | null; set_at: string }[];
    return own.map((r) => ({
      id: r.id,
      title: r.label ?? r.counterparty_label,
      ...(r.label !== null ? { snippet: r.counterparty_label } : {}),
      createdAt: r.set_at,
      text: joinText([r.label, r.counterparty_label, r.match_text]),
      amounts: [],
      dates: [],
    }));
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT s.id, s.label, s.counterparty_label, s.match_text, s.direction, s.scope, s.set_at, a.number, a.name
         FROM bank_standard s
         LEFT JOIN account a ON a.id = s.account_id AND a.workspace_id = s.workspace_id
        WHERE s.workspace_id = ? AND s.superseded_at IS NULL
        ORDER BY s.set_at DESC, s.id LIMIT ?`,
    )
    .all(ctx.workspaceId, RECORD_SCAN_LIMIT) as {
    id: string;
    label: string | null;
    counterparty_label: string;
    match_text: string | null;
    direction: string;
    scope: string;
    set_at: string;
    number: string | null;
    name: string | null;
  }[];
  return rows.map((r) => ({
    id: r.id,
    title: r.label ?? r.counterparty_label,
    ...(r.label !== null ? { snippet: r.counterparty_label } : {}),
    createdAt: r.set_at,
    text: joinText([r.label, r.counterparty_label, r.match_text, r.number, r.name]),
    amounts: [],
    dates: [],
  }));
}

function refsText(refsJson: string | null): string {
  if (refsJson === null) return '';
  try {
    const refs = JSON.parse(refsJson) as unknown;
    if (refs === null || typeof refs !== 'object' || Array.isArray(refs)) return '';
    return Object.entries(refs as Record<string, unknown>)
      .flatMap(([k, v]) => (typeof v === 'string' || typeof v === 'number' ? [`${k} ${String(v)}`] : [k]))
      .join(' ');
  } catch {
    return '';
  }
}

function settlementEvents(ctx: WorkspaceContext): RecordCandidate[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT id, source_system, source_processor, event_id, kind, day, amount_minor, net_minor, vat_minor, payout_ref, refs_json, created_at
         FROM settlement_feed_event WHERE workspace_id = ?
        ORDER BY created_at DESC, id LIMIT ?`,
    )
    .all(ctx.workspaceId, RECORD_SCAN_LIMIT) as {
    id: string;
    source_system: string;
    source_processor: string;
    event_id: string;
    kind: string;
    day: string;
    amount_minor: number;
    net_minor: number;
    vat_minor: number | null;
    payout_ref: string | null;
    refs_json: string | null;
    created_at: string;
  }[];
  return rows.map((r) => ({
    id: r.id,
    title: r.event_id,
    snippet: r.kind,
    createdAt: r.created_at,
    date: r.day,
    amountMinor: r.amount_minor,
    text: joinText([r.event_id, r.kind, r.source_system, r.source_processor, r.payout_ref, refsText(r.refs_json)]),
    amounts: [r.amount_minor, r.net_minor, r.vat_minor ?? 0].filter((n) => n !== 0),
    dates: [r.day],
  }));
}

/** A correspondence verb's Vorschlag is never read (US-G07.6): its payload may carry a letter. */
const CORRESPONDENCE_VERB = /^(mail|voice|draft)_/;

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

function vorschlaege(ctx: WorkspaceContext): RecordCandidate[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT id, action_tool, payload_json, created_at FROM agent_action
        WHERE workspace_id = ? AND status = 'pending'
        ORDER BY created_at DESC, id LIMIT ?`,
    )
    .all(ctx.workspaceId, RECORD_SCAN_LIMIT) as { id: string; action_tool: string; payload_json: string; created_at: string }[];
  const lineOf = ctx.store.db.prepare(
    `SELECT t.amount_minor, t.credit_debit, t.currency, t.booking_date, t.value_date, t.payer_name, t.entry_ref, d.counterparty_name, d.remittance_text
       FROM bank_txn t LEFT JOIN bank_txn_detail d ON d.bank_txn_id = t.id AND d.workspace_id = t.workspace_id
      WHERE t.workspace_id = ? AND t.id = ?`,
  );
  const readsBank = mayRead(ctx, 'read_sales');
  const out: RecordCandidate[] = [];
  for (const r of rows) {
    if (CORRESPONDENCE_VERB.test(r.action_tool)) continue;
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(r.payload_json) as unknown;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      payload = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const text = str(payload['text']) ?? str(payload['description']);
    const reason = str(payload['agentReason']);
    const amounts: number[] = [];
    for (const k of ['amountMinor', 'grossMinor', 'netMinor']) {
      const v = payload[k];
      if (typeof v === 'number' && Number.isSafeInteger(v) && v !== 0) amounts.push(Math.abs(v));
    }
    let line: { amount_minor: number; credit_debit: string; currency: string; booking_date: string | null; value_date: string | null; payer_name: string | null; entry_ref: string | null; counterparty_name: string | null; remittance_text: string | null } | undefined;
    const bankTxnId = str(payload['bankTxnId']);
    // The join fence: the line's facts are bank data (`read_sales`, the `bank_line` kind's capability).
    if (bankTxnId !== null && readsBank) line = lineOf.get(ctx.workspaceId, bankTxnId) as typeof line;
    const date = line === undefined ? undefined : (line.booking_date ?? line.value_date ?? undefined);
    const name = line === undefined ? null : (line.counterparty_name ?? line.payer_name);
    if (line !== undefined) amounts.push(line.amount_minor);
    out.push({
      id: r.id,
      title: text ?? name ?? r.action_tool,
      snippet: r.action_tool,
      createdAt: r.created_at,
      ...(date !== undefined ? { date } : {}),
      ...(line !== undefined ? { amountMinor: line.credit_debit === 'CRDT' ? line.amount_minor : 0 - line.amount_minor, currency: line.currency } : {}),
      text: joinText([r.action_tool, text, reason, name, line?.remittance_text, line?.entry_ref]),
      amounts,
      dates: line === undefined ? [] : [line.booking_date, line.value_date].filter((d): d is string => d !== null),
    });
  }
  return out;
}

/** The reader of each record kind (keyed as `SEARCHABLE_RECORD_KINDS`; the suite holds the two equal). */
export const RECORD_READERS: Readonly<Record<string, RecordReader>> = {
  bank_line: bankLines,
  journal_entry: journalEntries,
  account: accounts,
  bank_rule: bankRules,
  settlement_event: settlementEvents,
  vorschlag: vorschlaege,
};
