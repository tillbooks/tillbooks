/**
 * D197 (12.11.2026): the facts the Vorschläge screen shows on a row's face, added to `list_drafted_actions`
 * at READ time (the `withEvidence` / `withBelege` precedent in `agent-actions.ts`). Nothing here writes, and
 * the stored payload, the pin and the replay stay exactly what they were: a decorated row approves the very
 * act it approved before.
 *
 *  - `lineFacts` on a bank-line decision (`book_bank_line`, `ignore_bank_line`, `confirm_match`, `answer_bank_line_payout`): the line's
 *    booking date, who the money came from or went to (else the bank's text), and its SIGNED amount (credit
 *    positive, debit negative) with its currency. Null when the line is gone, or names another workspace's
 *    line. Only for a caller who may read the bank (`read_sales`, as `list_bank_inbox`): a seat that reads
 *    the books but not the bank gets null, never the bank's words.
 *  - the same `lineFacts` on a receipt link to a bank line (`files_link` with `entityKind: 'bank_txn'`), read off its
 *    `entityId`, and the file's name as `payloadLabels.fileId` (a filed file, else one still pending), so the row
 *    says which receipt goes onto whose line instead of only "Datei verknüpfen" (D261: the Übersicht card's Belege
 *    group). Same read gate as the line facts.
 *  - `bankDetail` on a supplier IBAN change (`set_creditor_bank_profile`): the supplier's name, the IBAN it is
 *    paid at NOW (null when none is set) and the payload's new one, so the change is read before it runs.
 *  - `setting` on a settings change (`settings_set`): the setting's name in both languages, the proposed
 *    value and the value in force now (the latter only for a caller who may read settings).
 *  - `itemRestore` on a pending put-back of an item field (`item_history_restore`): the item's name, the field, the value
 *    now and the value to come, so the payload's two ids are never all a person reads. Absent for a seat that may not
 *    read the item or the field.
 *  - `trackedStatus` on a pending status change of a lot or a serial number: the status now and the one to come. Absent for
 *    a seat that may not read the lot.
 *  - `fieldChange` on a pending change of an own field (`define_field`, `update_field`, `restore_field`): the field as it is
 *    and as it would be, so the card names it and says what changes instead of an id. Absent for a seat that may not read
 *    the field's kind of record.
 *  - `warnings` on a pending payment that looks typed twice (US-A14.29): what approving it now would warn of, the earlier
 *    payments only for a caller who may read sales (else their count).
 *  - `backup` on a pending deletion of a backup (`delete_backup`): its kind, time and state, and whether the company loses its
 *    last way back with it, so the question names more than an id. Absent for a seat that may not list the backups.
 *  - `batchable` on every row: the engine's batch reach (a pending, unchanged bank-line decision,
 *    `isBatchable`), and `approvalBatchMode` on the answer (the setting `attention.approval_batch_mode`).
 *
 * §H-TENANT: every query binds `ctx.workspaceId`.
 */
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { isBatchable, postsEntry } from '../core/attention/vorschlaege.js';
import { backupFacts } from '../core/data/index.js';
import { itemHistoryRestoreFacts } from '../core/sales/itemHistoryRestore.js';
import { CONTACT_TEMPLATE_DEFAULT_SETTING } from '../core/sales/contactTemplateDefault.js';
import { resolveContactRef } from '../core/sales/contact.js';
import { settingDef } from '../core/settings/registry.js';
import { fieldChangeOf } from '../core/customization/fields.js';
import { getSetting } from '../core/settings/settings.js';
import { hiddenBelege } from '../core/settlement/payerBelege.js';
import { presentationOf } from '../core/settings/presentation.js';
import { allocationProposalWarnings, duplicatePaymentCheck, paymentProposalWarnings } from '../core/payments/index.js';

/** The verbs that decide ONE bank line named by `bankTxnId`, whose line facts the row carries. */
export const LINE_FACT_VERBS: readonly string[] = ['book_bank_line', 'ignore_bank_line', 'confirm_match', 'answer_bank_line_payout'];

/** The supplier IBAN change: the one contact bank-detail write the agent can propose. */
export const BANK_DETAIL_VERB = 'set_creditor_bank_profile';

const LINE_FACT_SET: ReadonlySet<string> = new Set(LINE_FACT_VERBS);

export interface VorschlagLineFacts {
  /** The booking date (else the value date), `YYYY-MM-DD`, or null when the bank stated none. */
  date: string | null;
  /** Who the money came from or went to, as the bank reported it, or null. */
  counterparty: string | null;
  /** The bank's remittance text, or null. */
  text: string | null;
  /** Signed: money in positive, money out negative. */
  amountMinor: number;
  currency: string;
}

export interface VorschlagBankDetail {
  contactName: string | null;
  /** The IBAN the supplier is paid at now, or null when none is set. */
  oldIban: string | null;
  /** The IBAN the Vorschlag sets. */
  newIban: string | null;
  /** True when this seat may not read master data: the name and the current IBAN are withheld, not absent. */
  withheld?: true;
}

export interface VorschlagSetting {
  key: string;
  label: { en: string; 'de-CH': string } | null;
  value: unknown;
  /** The value in force now, or undefined when the caller may not read settings. */
  current?: unknown;
  /** The proposed value in words, from the setting's named values (`presentationOf(key).valueLabels`) or the name of the record it names; absent when it has none. */
  valueLabel?: { en: string; 'de-CH': string };
  /** The value in force now in words, the same way; absent when it is not read or has no name. */
  currentLabel?: { en: string; 'de-CH': string };
}

/**
 * A setting value in words from its named values, so a Vorschlag never shows a raw enum (`no`, `chf_eur`).
 * A list value (a multi question, `a,b`) names each part. Null when any part has no name.
 */
export function namedSettingValue(key: string, value: unknown): { en: string; 'de-CH': string } | null {
  if (typeof value !== 'string') return null;
  const def = settingDef(key);
  const labels = presentationOf(key, def?.label ?? { en: key, 'de-CH': key }).valueLabels;
  if (labels === undefined) return null;
  const parts = value === '' ? [] : value.split(',').map((p) => p.trim());
  const named = parts.map((p) => labels[p]);
  if (parts.length === 0 || named.some((n) => n === undefined)) return null;
  const ok = named as { en: string; 'de-CH': string }[];
  return { en: ok.map((n) => n.en).join(', '), 'de-CH': ok.map((n) => n['de-CH']).join(', ') };
}

/** The verb the row stores (and its approval runs): `calledAs.actionTool` when it is listed as another shape. */
function storedVerbOf(row: Record<string, unknown>, listed: string): string {
  const called = row.calledAs as { actionTool?: unknown } | undefined;
  return called !== undefined && called !== null && typeof called.actionTool === 'string' ? called.actionTool : listed;
}

function payloadOf(row: Record<string, unknown>): Record<string, unknown> {
  const p = row.payload;
  return p !== null && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

/** The named line's facts, tenant-bound; null when no line of THIS workspace has that id. */
export function lineFactsOf(ctx: WorkspaceContext, bankTxnId: unknown): VorschlagLineFacts | null {
  if (typeof bankTxnId !== 'string' || bankTxnId === '') return null;
  const row = ctx.store.db
    .prepare(
      `SELECT t.amount_minor, t.currency, t.credit_debit, t.booking_date, t.value_date, t.payer_name,
              d.counterparty_name, d.remittance_text
         FROM bank_txn t
         LEFT JOIN bank_txn_detail d ON d.workspace_id = t.workspace_id AND d.bank_txn_id = t.id
        WHERE t.workspace_id = ? AND t.id = ?`,
    )
    .get(ctx.workspaceId, bankTxnId) as
    | {
        amount_minor: number;
        currency: string;
        credit_debit: string;
        booking_date: string | null;
        value_date: string | null;
        payer_name: string | null;
        counterparty_name: string | null;
        remittance_text: string | null;
      }
    | undefined;
  if (row === undefined) return null;
  const abs = Math.abs(row.amount_minor);
  return {
    date: text(row.booking_date) ?? text(row.value_date),
    counterparty: text(row.counterparty_name) ?? text(row.payer_name),
    text: text(row.remittance_text),
    amountMinor: row.credit_debit === 'CRDT' ? abs : -abs,
    currency: row.currency,
  };
}

/** A stored file's name, tenant-bound: a filed file, else one still pending; null when this workspace has none. */
export function fileNameOf(ctx: WorkspaceContext, fileId: unknown): string | null {
  if (typeof fileId !== 'string' || fileId === '') return null;
  const filed = ctx.store.db.prepare('SELECT filename, storage_ref FROM stored_file WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, fileId) as { filename: string | null; storage_ref: string } | undefined;
  if (filed !== undefined) return hiddenBelege(ctx).has(filed.storage_ref) ? null : text(filed.filename);
  const pending = ctx.store.db.prepare('SELECT filename FROM stored_file_pending WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, fileId) as { filename: string | null } | undefined;
  return pending === undefined ? null : text(pending.filename);
}

/** The supplier's name and the IBAN it is paid at now, tenant-bound, beside the payload's new IBAN. */
export function bankDetailOf(ctx: WorkspaceContext, payload: Record<string, unknown>): VorschlagBankDetail {
  // A supplier joined with another since the proposal was drafted is paid at the IBAN of the one that is left.
  const named = typeof payload.vendorId === 'string' ? payload.vendorId : null;
  const vendorId = named === null ? null : (resolveContactRef(ctx, named)?.id ?? named);
  let contactName: string | null = null;
  let oldIban: string | null = null;
  if (vendorId !== null) {
    const contact = ctx.store.db
      .prepare('SELECT name FROM contact WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, vendorId) as { name: string | null } | undefined;
    contactName = text(contact?.name);
    const profile = ctx.store.db
      .prepare('SELECT iban FROM creditor_bank_profile WHERE workspace_id = ? AND contact_id = ?')
      .get(ctx.workspaceId, vendorId) as { iban: string | null } | undefined;
    oldIban = text(profile?.iban);
  }
  return { contactName, oldIban, newIban: text(payload.iban) };
}

/** The value of a setting in words: its named values, or, for the default template of new customers, that template's name. */
function settingWords(ctx: WorkspaceContext, key: string, value: unknown, mayReadMaster: boolean): { en: string; 'de-CH': string } | null {
  if (key !== CONTACT_TEMPLATE_DEFAULT_SETTING) return namedSettingValue(key, value);
  if (!mayReadMaster || typeof value !== 'string' || value === '') return null;
  const row = ctx.store.db.prepare('SELECT name FROM contact_template WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, value) as { name: string } | undefined;
  return row === undefined ? null : { en: row.name, 'de-CH': row.name };
}

function settingOf(ctx: WorkspaceContext, payload: Record<string, unknown>): VorschlagSetting | null {
  const key = typeof payload.key === 'string' ? payload.key : null;
  if (key === null) return null;
  const def = settingDef(key);
  const out: VorschlagSetting = { key, label: def === undefined ? null : { en: def.label.en, 'de-CH': def.label['de-CH'] }, value: payload.value };
  const mayReadMaster = ctx.capabilities.assert('read_master_data').ok;
  const valueLabel = settingWords(ctx, key, payload.value, mayReadMaster);
  if (valueLabel !== null) out.valueLabel = valueLabel;
  if (def !== undefined && mayReadMaster) {
    try {
      out.current = getSetting(ctx, key);
      const currentLabel = settingWords(ctx, key, out.current, mayReadMaster);
      if (currentLabel !== null) out.currentLabel = currentLabel;
    } catch {
      // A key the registry knows but cannot read is simply not said.
    }
  }
  return out;
}

function batchModeOf(ctx: WorkspaceContext): string {
  try {
    return getSetting<string>(ctx, 'attention.approval_batch_mode');
  } catch {
    return 'tick';
  }
}

/**
 * A pending status change of a lot or a serial number: the status now beside the one to come, so releasing a held lot
 * never reads as its present status. Absent for a seat that may not read the lot, and for a lot that is gone.
 */
function trackedStatusOf(ctx: WorkspaceContext, table: 'lot' | 'serial', id: unknown, status: unknown): { kind: 'lot' | 'serial'; current: string; value: string } | null {
  if (typeof id !== 'string' || typeof status !== 'string' || !ctx.capabilities.assert('read_master_data').ok) return null;
  const row = ctx.store.db.prepare(`SELECT status FROM ${table} WHERE workspace_id = ? AND id = ?`).get(ctx.workspaceId, id) as { status: string } | undefined;
  return row === undefined ? null : { kind: table, current: row.status, value: status };
}

/**
 * The read-time decorator. `listed` is the answer of `listDraftedActions` (already through `withBelege` and
 * `withEvidence`); a refusal passes through untouched.
 */
export function withVorschlagFacts(ctx: WorkspaceContext, listed: Result): Result {
  if (!listed.ok) return listed;
  const actions = (listed as unknown as { actions?: Record<string, unknown>[] }).actions;
  if (!Array.isArray(actions)) return listed;
  const mayReadBank = ctx.capabilities.assert('read_sales').ok;
  // Security review (12.11.2026): the supplier's name and the IBAN it is paid at now are master data
  // (`get_contact` needs `read_master_data`), while this list needs only `read_books`. A seat without the
  // master-data read learns only the new IBAN, which its own Vorschlag payload already carries.
  const mayReadMaster = ctx.capabilities.assert('read_master_data').ok;
  return {
    ...listed,
    approvalBatchMode: batchModeOf(ctx),
    actions: actions.map((row) => {
      const verb = typeof row.actionTool === 'string' ? row.actionTool : '';
      const payload = payloadOf(row);
      const out: Record<string, unknown> = {
        ...row,
        // Re-cut v3: judged on the STORED verb, as the batch gate (`approve_drafted_actions`) judges it; a wrapper
        // listed as its bank-line decision (`calledAs`) is batchable only when the wrapper is.
        batchable: row.status === 'pending' && row.changedSinceProposal !== true && isBatchable(storedVerbOf(row, verb)),
      };
      // D261 (critic): a batchable row says whether approving it MINTS a journal entry, the engine's own answer (as
      // attention_list carries it), so no face re-derives it: a payment run already paid posts nothing.
      if (out.batchable === true) out.posts = postsEntry(ctx, verb, payload);
      if (LINE_FACT_SET.has(verb)) out.lineFacts = mayReadBank ? lineFactsOf(ctx, payload.bankTxnId) : null;
      else if (verb === 'files_link' && payload.entityKind === 'bank_txn') {
        out.lineFacts = mayReadBank ? lineFactsOf(ctx, payload.entityId) : null;
        const name = mayReadBank ? fileNameOf(ctx, payload.fileId) : null;
        if (name !== null) out.payloadLabels = { ...(row.payloadLabels as Record<string, unknown> | undefined), fileId: name };
      }
      else if (verb === BANK_DETAIL_VERB) {
        out.bankDetail = mayReadMaster ? bankDetailOf(ctx, payload) : { contactName: null, oldIban: null, newIban: text(payload.iban), withheld: true };
      }
      else if (verb === 'settings_set') {
        const setting = settingOf(ctx, payload);
        if (setting !== null) out.setting = setting;
      }
      else if (verb === 'record_payment' && row.status === 'pending' && row.withheld === undefined) {
        const warnings = paymentProposalWarnings(ctx, payload as never, duplicatePaymentCheck);
        if (warnings.length > 0) out.warnings = warnings;
      }
      else if (verb === 'allocate_payment' && row.status === 'pending' && row.withheld === undefined) {
        const warnings = allocationProposalWarnings(ctx, payload as never);
        if (warnings.length > 0) out.warnings = warnings;
      }
      else if (verb === 'item_history_restore' && row.status === 'pending') {
        const restore = itemHistoryRestoreFacts(ctx, payload);
        if (restore !== null) out.itemRestore = restore;
      }
      else if ((verb === 'lot_set_status' || verb === 'serial_set_status') && row.status === 'pending') {
        const lot = verb === 'lot_set_status';
        const tracked = trackedStatusOf(ctx, lot ? 'lot' : 'serial', lot ? payload.lotId : payload.serialId, payload.status);
        if (tracked !== null) out.trackedStatus = tracked;
      }
      else if ((verb === 'define_field' || verb === 'update_field' || verb === 'restore_field') && row.status === 'pending') {
        const change = fieldChangeOf(ctx, verb, payload);
        if (change !== null) out.fieldChange = change;
      }
      else if (verb === 'delete_backup' && row.status === 'pending' && typeof payload.backupId === 'string' && ctx.capabilities.assert('manage_data_export').ok) {
        const backup = backupFacts(ctx.store.db, ctx.workspaceId, payload.backupId);
        if (backup !== undefined) out.backup = backup;
      }
      return out;
    }),
  } as Result;
}
