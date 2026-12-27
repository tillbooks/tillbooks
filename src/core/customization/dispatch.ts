/**
 * G05 §10, dispatch texts ("Textbausteine") and the cross-document send log ("Protokoll").
 *
 * WHAT THIS MODULE IS, AND WHAT IT REFUSES TO BE. It owns the saved per-kind/per-locale outbound
 * message text, a pure preview that resolves one, and the append-only `dispatches` log the three
 * existing send verbs write through `recordDispatch`. It changes no signature, channel, P8 gate or P9
 * degradation of `send_invoice`, `send_dunning_run` and `quotes_send`. Since US-A11.24 the two that mail
 * hand their transport the very message the preview resolves (`mailTextOf`): one resolution, so the
 * preview, the digest a caller committed to, the mail and the log cannot differ.
 *
 * MONEY: none computed. `amount_total` / `overdue_total` arrive as already-resolved integer-Rappen
 * read-model values and are formatted once here for the resolved locale (the §4 never-re-derive
 * rule applied to prose). There is no code path from this module to A02 or A14 (P3 by omission,
 * asserted structurally in `test/customization/dispatch.test.mjs`).
 *
 * THE VARIABLE REGISTRY IS §H-ENUM SINGLE-SOURCED. A template can never name a value outside its
 * kind's set: `dispatchTextUpsert` refuses `unknown_variable` at SAVE time, naming the valid set
 * (prevention at the control, never a broken mail at send time).
 */

import { createHash } from 'node:crypto';

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getDocument } from '../sales/document.js';
import { applySavedView } from './views.js';
import { TEMPLATE_LOCALES } from './documentTemplates.js';
import { dispatchDefaultText, dunningDefaultSubject } from './dispatchDefaults.js';
import { DISPATCH_READ_VERB } from './dispatchKinds.js';
import type { DispatchLogKind } from './dispatchKinds.js';
import { withheldCapability } from '../automation/disclosure.js';
import { personsOwnAct } from '../access/contentAuthor.js';
import { letterDateOf, addDaysIso } from '../dunning/reads.js';
// Verkauf S1a (D232): the one erasure rule (a leaf module, no cycle with the sales core).
import { documentContactOf, isContactErased } from '../sales/erasure.js';
import { customerLocale } from '../sales/orderTexts.js';

/** §H-ENUM: the three dispatchable kinds. `credit_note` is excluded by design (spec §10.3). */
export const DISPATCH_TEXT_KINDS: readonly string[] = ['invoice', 'quote', 'dunning_run'];

/** §H-ENUM: how a dispatch left (or did not leave) the workspace. */
export const DISPATCH_CHANNELS: readonly string[] = ['smtp', 'cloud_relay', 'artifact_only'];

/** §H-ENUM: the fixed outcome mapping (spec §10.4): artifact_created is a SUCCESS, never degraded. */
export const DISPATCH_OUTCOMES: readonly string[] = ['sent', 'degraded', 'failed', 'artifact_created'];

/**
 * §H-ENUM: the per-kind variable registry, values drawn from what the send verb already holds.
 * D233 (US-A15.8): `pay_by_date` is the letter's payment deadline, the letter date plus the window frozen at
 * issue (the latest one when a debtor's items carry different windows).
 */
export const DISPATCH_VARIABLES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  invoice: Object.freeze(['contact_name', 'company_name', 'invoice_number', 'amount_total', 'currency', 'due_date']),
  quote: Object.freeze([
    'contact_name',
    'company_name',
    'quote_number',
    'amount_total',
    'currency',
    'valid_until',
    'accept_link',
  ]),
  dunning_run: Object.freeze([
    'contact_name',
    'company_name',
    'dunning_level',
    'overdue_total',
    'currency',
    'invoice_numbers',
    'run_date',
    'pay_by_date',
  ]),
});

export const MAX_DISPATCH_SUBJECT_LENGTH = 200;
export const MAX_DISPATCH_BODY_LENGTH = 4000;

const KIND_SET: ReadonlySet<string> = new Set(DISPATCH_TEXT_KINDS);
const LOCALE_SET: ReadonlySet<string> = new Set(TEMPLATE_LOCALES);

interface DispatchTextRow {
  id: string;
  workspace_id: string;
  document_kind: string;
  locale: string;
  subject: string;
  body: string;
  updated_at: string;
  updated_by: string;
}

function mapText(row: DispatchTextRow): Record<string, unknown> {
  return {
    dispatchTextId: row.id,
    documentKind: row.document_kind,
    locale: row.locale,
    subject: row.subject,
    body: row.body,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  };
}

function readText(ctx: WorkspaceContext, documentKind: string, locale: string): DispatchTextRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM dispatch_texts WHERE workspace_id = ? AND document_kind = ? AND locale = ?')
    .get(ctx.workspaceId, documentKind, locale) as DispatchTextRow | undefined;
}

/** Every `{{variable}}` token in a template, deduplicated, in first-appearance order. */
function variablesIn(text: string): string[] {
  const seen = new Set<string>();
  for (const match of text.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)) {
    seen.add(match[1] as string);
  }
  return [...seen];
}

export interface DispatchTextUpsertInput {
  documentKind: string;
  locale: string;
  subject: string;
  body: string;
}

/**
 * Save the one text slot for `(documentKind, locale)` (spec §10.4).
 *
 * NATURALLY IDEMPOTENT per §H-IDEMPOTENT's set-style rule: it asserts the absolute state of one
 * slot, a second delivery re-asserts the same state and cannot accumulate, so no `idempotencyKey`.
 * A VALUE-IDENTICAL upsert is a FULL no-op write: it does not touch `updated_at`/`updated_by`, so
 * the conformance gate's double-call sees byte-identical rows and the claim is tested, not asserted.
 *
 * Every `{{variable}}` is validated against the kind's registry AT SAVE TIME: an unknown one is
 * refused with `unknown_variable` naming the offender and the valid set (US-G05.6).
 */
export function dispatchTextUpsert(ctx: WorkspaceContext, input: DispatchTextUpsertInput): Result {
  return ctx.store.tx((): Result => {
    if (!KIND_SET.has(input.documentKind)) {
      return err('unknown_document_kind', { documentKind: input.documentKind, known: [...DISPATCH_TEXT_KINDS] });
    }
    if (!LOCALE_SET.has(input.locale)) {
      return err('invalid_locale', { locale: input.locale, allowed: [...TEMPLATE_LOCALES] });
    }
    if (typeof input.subject !== 'string' || input.subject.trim().length === 0) {
      return err('invalid_subject', {});
    }
    if (input.subject.length > MAX_DISPATCH_SUBJECT_LENGTH) {
      return err('invalid_subject', { max: MAX_DISPATCH_SUBJECT_LENGTH });
    }
    if (typeof input.body !== 'string' || input.body.trim().length === 0) {
      return err('invalid_body', {});
    }
    if (input.body.length > MAX_DISPATCH_BODY_LENGTH) {
      return err('invalid_body', { max: MAX_DISPATCH_BODY_LENGTH });
    }
    const valid = DISPATCH_VARIABLES[input.documentKind] as readonly string[];
    for (const variable of variablesIn(`${input.subject}\n${input.body}`)) {
      if (!valid.includes(variable)) {
        return err('unknown_variable', { variable, valid: [...valid] });
      }
    }

    const existing = readText(ctx, input.documentKind, input.locale);
    if (existing !== undefined && existing.subject === input.subject && existing.body === input.body) {
      // The full no-op: same slot, same value, nothing touched (not even updated_at).
      return ok({ dispatchText: mapText(existing), unchanged: true });
    }
    const now = ctx.clock.now();
    if (existing !== undefined) {
      ctx.store.db
        .prepare('UPDATE dispatch_texts SET subject = ?, body = ?, updated_at = ?, updated_by = ? WHERE id = ?')
        .run(input.subject, input.body, now, ctx.actor, existing.id);
      return ok({ dispatchText: mapText(readText(ctx, input.documentKind, input.locale) as DispatchTextRow) });
    }
    const id = ctx.ids.next('dsptxt');
    ctx.store.db
      .prepare(
        `INSERT INTO dispatch_texts (id, workspace_id, document_kind, locale, subject, body, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, input.documentKind, input.locale, input.subject, input.body, now, ctx.actor);
    return ok({ dispatchText: mapText(readText(ctx, input.documentKind, input.locale) as DispatchTextRow) });
  });
}

export interface DispatchTextResetInput {
  documentKind: string;
  locale: string;
}

/**
 * Return one `(documentKind, locale)` slot to the built-in default text by DELETING its saved row
 * (spec §10.4). Afterwards the slot resolves exactly as one never saved: `resolveDispatchText`
 * falls back to `dispatchDefaultText`, the preview says `defaulted:true`, and a later change to the
 * built-in text reaches it. Saving the standard text instead would freeze a copy of it.
 *
 * NATURALLY IDEMPOTENT, the upsert's set-style rule: it asserts the absolute state "this slot has
 * no saved text". Resetting an unsaved slot is that same state, so it answers ok with
 * `unchanged: true` and touches nothing. Kind and locale are validated against the same enums as
 * the save, and the delete is scoped to the context's workspace (§H-TENANT). The send log is
 * untouched: a reset changes what FUTURE sends say, never what a past send said.
 */
export function dispatchTextReset(ctx: WorkspaceContext, input: DispatchTextResetInput): Result {
  return ctx.store.tx((): Result => {
    if (!KIND_SET.has(input.documentKind)) {
      return err('unknown_document_kind', { documentKind: input.documentKind, known: [...DISPATCH_TEXT_KINDS] });
    }
    if (!LOCALE_SET.has(input.locale)) {
      return err('invalid_locale', { locale: input.locale, allowed: [...TEMPLATE_LOCALES] });
    }
    const existing = readText(ctx, input.documentKind, input.locale);
    if (existing === undefined) {
      return ok({ documentKind: input.documentKind, locale: input.locale, defaulted: true, unchanged: true });
    }
    ctx.store.db
      .prepare('DELETE FROM dispatch_texts WHERE workspace_id = ? AND document_kind = ? AND locale = ?')
      .run(ctx.workspaceId, input.documentKind, input.locale);
    return ok({
      documentKind: input.documentKind,
      locale: input.locale,
      defaulted: true,
      removedDispatchTextId: existing.id,
    });
  });
}

/** The resolved text for a slot: the saved row, else the built-in default (P9, never an error). */
export function resolveDispatchText(
  ctx: WorkspaceContext,
  documentKind: string,
  locale: string,
): { subject: string; body: string; defaulted: boolean; locale: string } {
  const effective = LOCALE_SET.has(locale) ? locale : 'de-CH';
  const saved = readText(ctx, documentKind, effective);
  if (saved !== undefined) {
    return { subject: saved.subject, body: saved.body, defaulted: false, locale: effective };
  }
  const text = dispatchDefaultText(documentKind, effective);
  return { subject: text.subject, body: text.body, defaulted: true, locale: effective };
}

/** Fill every registered `{{variable}}`. Save-time validation means no unknown token survives. */
export function renderDispatchTemplate(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (whole, name: string) => values[name] ?? whole);
}

/** `1'234.55` with the currency in front: the P11 shape, formatted ONCE at resolve time. */
function formatMoneyMinor(minor: number, currency: string): string {
  const negative = minor < 0;
  const absolute = Math.abs(Math.trunc(minor));
  const francs = Math.trunc(absolute / 100);
  const rappen = absolute % 100;
  const grouped = String(francs).replace(/\B(?=(\d{3})+(?!\d))/g, "'");
  return `${currency} ${negative ? '-' : ''}${grouped}.${String(rappen).padStart(2, '0')}`;
}

/** `dd.mm.yyyy`, the Swiss written-date convention across all four render locales. */
function formatDateCh(iso: string | null): string {
  if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return '';
  return `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
}

/** The workspace's outbound sender name: the creditor profile's, else the workspace's own. */
export function companyNameOf(ctx: WorkspaceContext): string {
  const row = ctx.store.db
    .prepare('SELECT name, creditor_name FROM workspace WHERE id = ?')
    .get(ctx.workspaceId) as { name: string; creditor_name: string | null } | undefined;
  return row?.creditor_name ?? row?.name ?? '';
}

function contactOf(ctx: WorkspaceContext, contactId: string | null): { name: string; email: string | null; lang: string | null } {
  if (contactId === null) return { name: '', email: null, lang: null };
  const row = ctx.store.db
    .prepare('SELECT name, email, lang FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, contactId) as { name: string | null; email: string | null; lang: string | null } | undefined;
  return { name: row?.name ?? '', email: row?.email ?? null, lang: row?.lang ?? null };
}

/** The contact's language when it is a render locale, else de-CH (the P11 chain's tail). */
function localeForContact(lang: string | null): string {
  return lang !== null && LOCALE_SET.has(lang) ? lang : 'de-CH';
}

/** One resolved preview message (spec §10.2 US-G05.7). */
export interface PreviewMessage {
  recipient: string | null;
  contactId: string | null;
  locale: string;
  subject: string;
  body: string;
  attachments: readonly string[];
  flags: readonly string[];
  defaulted: boolean;
}

function messageFor(
  ctx: WorkspaceContext,
  documentKind: string,
  locale: string,
  values: Readonly<Record<string, string>>,
  recipient: string | null,
  contactId: string | null,
  attachments: readonly string[],
  flags: readonly string[],
): PreviewMessage {
  const text = resolveDispatchText(ctx, documentKind, locale);
  const subject = documentKind === 'dunning_run' && text.defaulted ? dunningDefaultSubject(text.locale, Number(values['dunning_level'])) : text.subject;
  return {
    recipient,
    contactId,
    locale: text.locale,
    subject: renderDispatchTemplate(subject, values),
    body: renderDispatchTemplate(text.body, values),
    attachments,
    flags,
    defaulted: text.defaulted,
  };
}

/** SAMPLE values for the editor's template preview (no document named): clearly marked MUSTER data. */
function sampleValues(documentKind: string, locale: string): Record<string, string> {
  const base: Record<string, string> = {
    contact_name: 'Muster AG',
    company_name: companyNamePlaceholder(),
    currency: 'CHF',
    amount_total: formatMoneyMinor(123450, 'CHF'),
    due_date: '30.09.2026',
    invoice_number: 'R-2026-0001',
    quote_number: 'O-2026-0001',
    valid_until: '30.09.2026',
    accept_link: '(Link folgt beim Versand)',
    dunning_level: '1',
    overdue_total: formatMoneyMinor(123450, 'CHF'),
    invoice_numbers: 'R-2026-0001',
    run_date: '01.09.2026',
    pay_by_date: '11.09.2026',
  };
  void documentKind;
  void locale;
  return base;
}

function companyNamePlaceholder(): string {
  return 'Ihre Firma';
}

export interface DispatchPreviewInput {
  documentKind: string;
  documentId?: string;
  runId?: string;
  contactId?: string;
  locale?: string;
}

/**
 * Resolve the concrete message(s) a dispatch would carry, as a PURE READ (US-G05.7): nothing is
 * sent, nothing is written. A `documentId` yields exactly one message; a `runId` yields one per
 * debtor (the log side's one-row-per-recipient cardinality), narrowed by `contactId`. With neither,
 * the template resolves against MUSTER sample values (the editor's preview; `locale` picks the
 * slot, default de-CH). `flags` reuse the owning send verbs' OWN P9 names (`needs_customer_email`
 * per A11, `needs_email_transport` per A15), never a freshly minted synonym.
 *
 * A NAMED document is resolved only for a caller who may read it (`withheldByKind`, the send log's own rule).
 * Everybody else gets `messages: []` and `withheld`, decided BEFORE any lookup, so an id that exists, one of
 * another company and one that never was answer alike. An open answer carries no `withheld` at all: the field
 * would enter `previewSha256` and turn every Vorschlag drafted before it stale.
 */
export function dispatchPreview(ctx: WorkspaceContext, input: DispatchPreviewInput): Result {
  return resolvePreview(ctx, input, withheldByKind(ctx));
}

/**
 * The same resolution with nothing held back, for the send's OWN check of `expectPreviewSha256` (D213): it is
 * compared inside the send and never answered, so a person who may approve or send but not read is not refused
 * `preview_stale` over a book that did not move. Never wire this to a verb.
 */
export function dispatchPreviewForCommit(ctx: WorkspaceContext, input: DispatchPreviewInput): Result {
  return resolvePreview(ctx, input, () => null);
}

/** The words of one mail and the language they are in. */
export type MailText = Pick<PreviewMessage, 'subject' | 'body' | 'locale' | 'defaulted'> & {
  /** The digest of the text before its variables were filled in; absent on an attempt from before US-A12.29. */
  textDigest?: string;
};

/**
 * What a send mails: the message its preview resolves for this document, or for this debtor of a run (US-A11.24). Null
 * where the preview has none (a cancelled document, a debtor the run does not hold), and such a send leaves nothing.
 */
export function mailTextOf(ctx: WorkspaceContext, input: DispatchPreviewInput): MailText | null {
  const preview = dispatchPreviewForCommit(ctx, input);
  if (!preview.ok) return null;
  const [m] = (preview as unknown as { messages: PreviewMessage[] }).messages;
  if (m === undefined) return null;
  const text = resolveDispatchText(ctx, input.documentKind, m.locale);
  const textDigest = createHash('sha256').update(JSON.stringify([text.subject, text.body, text.locale])).digest('hex');
  return { subject: m.subject, body: m.body, locale: m.locale, defaulted: m.defaulted, textDigest };
}

/**
 * The saved texts a waiting send would mail, as saved (the pin of a Vorschlag to send, `vorschlagPin.ts`): the slot of
 * each recipient's language that holds one. A slot on the built-in text has no row.
 */
export function savedMailTextsOf(ctx: WorkspaceContext, input: DispatchPreviewInput): Record<string, unknown>[] {
  const preview = dispatchPreviewForCommit(ctx, input);
  if (!preview.ok) return [];
  const locales = new Set((preview as unknown as { messages: PreviewMessage[] }).messages.map((m) => m.locale));
  return [...locales].sort().flatMap((locale) => {
    const row = readText(ctx, input.documentKind, locale);
    return row === undefined ? [] : [{ document_kind: row.document_kind, locale: row.locale, subject: row.subject, body: row.body }];
  });
}

function resolvePreview(ctx: WorkspaceContext, input: DispatchPreviewInput, withheldFor: (kind: string) => string | null): Result {
  if (!KIND_SET.has(input.documentKind)) {
    return err('unknown_document_kind', { documentKind: input.documentKind, known: [...DISPATCH_TEXT_KINDS] });
  }
  if (input.locale !== undefined && !LOCALE_SET.has(input.locale)) {
    return err('invalid_locale', { locale: input.locale, allowed: [...TEMPLATE_LOCALES] });
  }

  // The editor's sample preview: no document named, the template alone.
  if (input.documentId === undefined && input.runId === undefined) {
    const locale = input.locale ?? 'de-CH';
    const values = sampleValues(input.documentKind, locale);
    const company = companyNameOf(ctx);
    if (company.length > 0) values['company_name'] = company;
    return ok({
      messages: [messageFor(ctx, input.documentKind, locale, values, null, null, [], [])],
      sample: true,
    });
  }

  const withheld = withheldFor(input.documentKind);
  if (input.documentKind === 'dunning_run') {
    if (input.runId === undefined) return err('invalid_input', { field: 'runId', reason: 'a dunning_run preview needs a runId' });
    if (withheld !== null) return ok({ messages: [], sample: false, withheld });
    return previewDunningRun(ctx, input.runId, input.contactId ?? null);
  }
  if (input.documentId === undefined) {
    return err('invalid_input', { field: 'documentId', reason: 'an invoice or quote preview needs a documentId' });
  }
  if (withheld !== null) return ok({ messages: [], sample: false, withheld });
  return previewDocument(ctx, input.documentKind, input.documentId);
}

/** The language of the frozen paper and the party names on it, or undefined for a draft or a `legacy_live` document. */
function frozenPartiesOf(ctx: WorkspaceContext, documentId: string): { locale: string | null; debtorName: string | null; creditorName: string | null } | undefined {
  const row = ctx.store.db
    .prepare('SELECT payload_json FROM document_snapshot WHERE workspace_id = ? AND document_id = ?')
    .get(ctx.workspaceId, documentId) as { payload_json: string } | undefined;
  if (row === undefined) return undefined;
  const snap = JSON.parse(row.payload_json) as { debtor: { name: string; lang?: string | null } | null; creditor: { name: string | null }; sheet?: { locale: string } };
  // The one erasure rule (security review, 23.11.2026; critic minor 13): the document's CURRENT contact, followed
  // along its merge chain. An erased debtor's frozen name and language never reach a mail or a preview: the
  // debtor part falls back to the live (anonymised) contact. The creditor name is the creditor's own data.
  if (isContactErased(ctx, documentContactOf(ctx, documentId))) {
    return { locale: null, debtorName: null, creditorName: snap.creditor.name };
  }
  // A version 1 snapshot has no sheet: the debtor's language, as before.
  return { locale: snap.sheet?.locale ?? snap.debtor?.lang ?? null, debtorName: snap.debtor?.name ?? null, creditorName: snap.creditor.name };
}

function previewDocument(ctx: WorkspaceContext, documentKind: string, documentId: string): Result {
  const view = getDocument(ctx, { documentId });
  if (!view.ok) return view;
  const document = (view as unknown as {
    document: {
      type: string;
      status: string;
      number: string | null;
      contactId: string | null;
      currency: string;
      totalMinor: number;
      dueDate: string | null;
    };
  }).document;
  if (document.type !== documentKind) {
    return err('kind_mismatch', { documentId, expected: documentKind, actual: document.type });
  }
  // US-A11.23: a cancelled document is never sent, so there is no mail to show (its text would still ask for money).
  if (document.status === 'cancelled') return ok({ messages: [], sample: false, refused: 'document_cancelled' });
  const contact = contactOf(ctx, document.contactId);
  // Verkauf S1a (D232, A10 US-A10.6): an issued invoice's mail speaks the language, and names the parties, it
  // was issued with: read from its `document_snapshot` (raw, so this module takes no import of the sales core).
  const frozen = frozenPartiesOf(ctx, documentId);
  // A paper that is not frozen speaks the language its sheet is drawn in (`customerLocale`), so the mail does too.
  const locale = frozen !== undefined && frozen.debtorName !== null ? localeForContact(frozen.locale) : customerLocale(ctx, document.contactId, 'invoice');
  const values: Record<string, string> = {
    contact_name: frozen?.debtorName ?? contact.name,
    company_name: frozen?.creditorName ?? companyNameOf(ctx),
    currency: document.currency,
    amount_total: formatMoneyMinor(document.totalMinor, document.currency),
    invoice_number: document.number ?? '',
    quote_number: document.number ?? '',
    due_date: formatDateCh(document.dueDate),
    valid_until: '',
    // C02 stores only the token's HASH, so a preview cannot know the link (spec §0 item 8d).
    accept_link: '(Link folgt beim Versand)',
  };
  if (documentKind === 'quote') {
    const cols = ctx.store.db
      .prepare("SELECT valid_until FROM document WHERE workspace_id = ? AND id = ? AND type = 'quote'")
      .get(ctx.workspaceId, documentId) as { valid_until: string | null } | undefined;
    values['valid_until'] = formatDateCh(cols?.valid_until ?? null);
  }
  const flags = contact.email === null || contact.email.length === 0 ? ['needs_customer_email'] : [];
  const attachment = documentKind === 'invoice' ? 'invoice.pdf' : 'quote.pdf';
  return ok({
    messages: [
      messageFor(ctx, documentKind, locale, values, contact.email, document.contactId, [attachment], flags),
    ],
    sample: false,
  });
}

/** D233 (US-A15.8): the letter's pay-by date for one debtor, or empty when its items froze no window. */
function payByDateOf(
  ctx: WorkspaceContext,
  run: { id: string; run_date: string },
  debtorId: string,
  group: readonly { deadline_days: number | null }[],
): string {
  const days = group.map((i) => i.deadline_days).filter((d): d is number => d !== null);
  if (days.length === 0) return '';
  return formatDateCh(addDaysIso(letterDateOf(ctx, run, debtorId), Math.max(...days)));
}

function previewDunningRun(ctx: WorkspaceContext, runId: string, onlyContactId: string | null): Result {
  const run = ctx.store.db
    .prepare('SELECT id, run_date, status FROM dunning_run WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, runId) as { id: string; run_date: string; status: string } | undefined;
  if (run === undefined) return err('not_found', { runId });
  const items = ctx.store.db
    .prepare(
      `SELECT debtor_id, level, currency, overdue_minor, fee_minor, demanded_fee_minor, number, document_id, deadline_days
         FROM dunning_item WHERE workspace_id = ? AND run_id = ? ORDER BY debtor_id, due_date, number`,
    )
    .all(ctx.workspaceId, runId) as {
    debtor_id: string;
    level: number;
    currency: string;
    overdue_minor: number;
    fee_minor: number;
    demanded_fee_minor: number;
    number: string | null;
    document_id: string;
    deadline_days: number | null;
  }[];
  const byDebtor = new Map<string, typeof items>();
  for (const item of items) {
    if (onlyContactId !== null && item.debtor_id !== onlyContactId) continue;
    const group = byDebtor.get(item.debtor_id) ?? [];
    group.push(item);
    byDebtor.set(item.debtor_id, group);
  }
  const messages: PreviewMessage[] = [];
  for (const [debtorId, group] of byDebtor) {
    const contact = contactOf(ctx, debtorId);
    const locale = localeForContact(contact.lang);
    // US-A15.35: the total the letter asks for (`renderDunningPdf`), this letter's own fee included, one figure per currency
    // in the letter's order. A proposal has frozen no fee yet, so the planned one stands in, as in the run's own view.
    const totals = new Map<string, number>();
    for (const i of group) {
      const fee = run.status === 'proposed' ? i.fee_minor : i.demanded_fee_minor;
      totals.set(i.currency, (totals.get(i.currency) ?? 0) + i.overdue_minor + fee);
    }
    const values: Record<string, string> = {
      contact_name: contact.name,
      company_name: companyNameOf(ctx),
      currency: [...totals.keys()].join(', '),
      dunning_level: String(Math.max(...group.map((i) => i.level))),
      overdue_total: [...totals].map(([currency, minor]) => formatMoneyMinor(minor, currency)).join(', '),
      invoice_numbers: group.map((i) => i.number ?? i.document_id).join(', '),
      run_date: formatDateCh(run.run_date),
      pay_by_date: payByDateOf(ctx, run, debtorId, group),
    };
    // A15's own P9 name for a missing transport target on a debtor (never a minted synonym).
    const flags = contact.email === null || contact.email.length === 0 ? ['needs_email_transport'] : [];
    messages.push(messageFor(ctx, 'dunning_run', locale, values, contact.email, debtorId, ['mahnung.pdf'], flags));
  }
  return ok({ messages, sample: false });
}

/** The words of a mail as its log row records them. */
export function loggedMail(mail: MailText): Pick<RecordDispatchInput, 'locale' | 'subjectResolved' | 'bodyResolved' | 'defaulted' | 'textDigest'> {
  return { locale: mail.locale, subjectResolved: mail.subject, bodyResolved: mail.body, defaulted: mail.defaulted, textDigest: mail.textDigest };
}

export interface RecordDispatchInput {
  documentKind: DispatchLogKind;
  documentId?: string;
  dunningRunId?: string;
  contactId?: string | null;
  recipientEmail?: string | null;
  channel: string;
  locale: string;
  subjectResolved: string;
  bodyResolved: string;
  defaulted: boolean;
  outcome: string;
  degradeReason?: string | null;
  textDigest?: string | undefined;
  /** US-A12.29: a Serie sent it by itself, in the name of the person who switched that on. */
  byRun?: boolean;
}

/**
 * The SHARED logging delegate the three send pipelines call once per recipient (spec §10.4): the
 * `renderWithTemplate` shape applied to logging. The caller hands over what it already knows and
 * this records it verbatim; it is NOT an MCP tool because it has no independent caller. It opens no
 * transaction of its own: a caller inside a unit (A11's recordSent) gets the row in THE SAME WRITE
 * as the send's own status transition, and a caller outside one gets a single atomic INSERT. The
 * log append rides the send verbs' own idempotency: a replayed send never reaches this call, so it
 * never double-logs.
 */
export function recordDispatch(ctx: WorkspaceContext, input: RecordDispatchInput): void {
  // D165 (follow-up critic, 14.10.2026): a `degraded` or `failed` row records a send that did NOT
  // happen, a refusal's own bookkeeping, so it never marks an approval's act as having run
  // (`withoutCommitMark`); the person can still reject a Vorschlag that wrote only this. A `sent` row
  // marks as every write does, and always rides the write that records the send itself.
  if (input.outcome === 'degraded' || input.outcome === 'failed') {
    ctx.store.withoutCommitMark(() => insertDispatch(ctx, input));
    return;
  }
  insertDispatch(ctx, input);
}

function insertDispatch(ctx: WorkspaceContext, input: RecordDispatchInput): void {
  ctx.store.db
    .prepare(
      `INSERT INTO dispatches
         (id, workspace_id, document_kind, document_id, dunning_run_id, contact_id, recipient_email,
          channel, locale, subject_resolved, body_resolved, dispatch_text_defaulted, outcome,
          degrade_reason, actor, by_person, text_digest, sent_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ctx.ids.next('dsp'),
      ctx.workspaceId,
      input.documentKind,
      input.documentId ?? null,
      input.dunningRunId ?? null,
      input.contactId ?? null,
      input.recipientEmail ?? null,
      input.channel,
      input.locale,
      input.subjectResolved,
      input.bodyResolved,
      input.defaulted ? 1 : 0,
      input.outcome,
      input.degradeReason ?? null,
      ctx.actor,
      input.outcome === 'sent' && input.byRun !== true && personsOwnAct(ctx) ? 1 : null,
      input.outcome === 'sent' ? (input.textDigest ?? null) : null,
      ctx.clock.now(),
    );
}

export interface SentMail {
  to: string | null;
  subject: string;
  body: string;
  textDigest: string | null;
}

/** The mail a sent invoice left with, where a person sent it themselves or approved that very mail; null otherwise. `anyone` leaves the person aside. */
export function sentByAPerson(ctx: WorkspaceContext, documentId: string, anyone = false): SentMail | null {
  return (
    (ctx.store.db
      .prepare(
        `SELECT recipient_email AS "to", subject_resolved AS subject, body_resolved AS body, text_digest AS textDigest FROM dispatches
          WHERE workspace_id = ? AND document_kind = 'invoice' AND document_id = ? AND outcome = 'sent' AND (by_person = 1 OR ?)
          ORDER BY rowid DESC LIMIT 1`,
      )
      .get(ctx.workspaceId, documentId, anyone ? 1 : 0) as SentMail | undefined) ?? null
  );
}

interface DispatchRow {
  id: string;
  workspace_id: string;
  document_kind: string;
  document_id: string | null;
  dunning_run_id: string | null;
  contact_id: string | null;
  recipient_email: string | null;
  channel: string;
  locale: string;
  subject_resolved: string;
  body_resolved: string;
  dispatch_text_defaulted: number;
  outcome: string;
  degrade_reason: string | null;
  actor: string;
  sent_at: string;
}

/** A log row with the words a person reads it by, resolved live from this workspace's own tables. */
interface DispatchListRow extends DispatchRow {
  contact_name: string | null;
  document_number: string | null;
  dunning_run_date: string | null;
}

/**
 * The right a caller lacks to read what a row names, per kind: the right of the document's own read verb
 * (`DISPATCH_READ_VERB`), asked of A24. The log itself opens with `read_master_data`, so without this a seat that
 * is refused every invoice would read each one's number here. A kind this build does not know stays closed for
 * everybody (`unknown_kind`): no right is named, because none is known to open it. The two previews
 * (`dispatchPreview`, `previewDocumentTemplate`) ask here too, so log and preview cannot disagree.
 */
export function withheldByKind(ctx: WorkspaceContext): (kind: string) => string | null {
  const known = new Map<string, string | null>();
  return (kind) => {
    let missing = known.get(kind);
    if (missing === undefined) {
      missing = Object.hasOwn(DISPATCH_READ_VERB, kind)
        ? (withheldCapability(ctx, DISPATCH_READ_VERB[kind as DispatchLogKind], {}) ?? null)
        : 'unknown_kind';
      known.set(kind, missing);
    }
    return missing;
  };
}

function mapDispatch(row: DispatchListRow, withheld: string | null): Record<string, unknown> {
  return {
    dispatchId: row.id,
    documentKind: row.document_kind,
    documentId: row.document_id,
    dunningRunId: row.dunning_run_id,
    contactId: row.contact_id,
    // Who and what, in words: the contact's name as it stands today (an erased contact stays erased), the
    // document's number, the run's day. Null where the row names none.
    contactName: row.contact_name,
    documentNumber: withheld === null ? row.document_number : null,
    dunningRunDate: withheld === null ? row.dunning_run_date : null,
    recipientEmail: row.recipient_email,
    channel: row.channel,
    locale: row.locale,
    // The mail's own words carry the number too («Rechnung R-2026-0001»), so they follow the same right.
    subjectResolved: withheld === null ? row.subject_resolved : null,
    bodyResolved: withheld === null ? row.body_resolved : null,
    // The right this caller lacks to read the document (or `unknown_kind`); null when nothing is held back.
    withheld,
    dispatchTextDefaulted: row.dispatch_text_defaulted === 1,
    outcome: row.outcome,
    // Why it did not go can tell what the document says (`settled_since_issue`: it was paid), so it follows too.
    degradeReason: withheld === null ? row.degrade_reason : null,
    actor: row.actor,
    // ISO timestamp, machine-neutral per P11: the GUI formats, the wire does not.
    sentAt: row.sent_at,
  };
}

export interface ListDispatchesInput {
  documentKind?: string;
  contactId?: string;
  outcome?: string;
  from?: string;
  to?: string;
  savedViewId?: string;
}

/**
 * The Protokoll read model (P5), newest first, with G00's saved-view seam like every sibling list
 * verb. It also answers the editor's Textbausteine state in one read (`texts`, all saved slots):
 * the §10.5 "the editor reads through the upsert surface's list shape" rule without a fourth tool.
 */
export function listDispatches(ctx: WorkspaceContext, input: ListDispatchesInput): Result {
  const applied = applySavedView(ctx, 'dispatch', {
    documentKind: input.documentKind,
    contactId: input.contactId,
    outcome: input.outcome,
    from: input.from,
    to: input.to,
    savedViewId: input.savedViewId,
  });
  if (!applied.ok) return applied;
  const filter = applied.filter as ListDispatchesInput;
  if (filter.documentKind !== undefined && !KIND_SET.has(filter.documentKind)) {
    return err('unknown_document_kind', { documentKind: filter.documentKind, known: [...DISPATCH_TEXT_KINDS] });
  }
  if (filter.outcome !== undefined && !DISPATCH_OUTCOMES.includes(filter.outcome)) {
    return err('invalid_input', { field: 'outcome', allowed: [...DISPATCH_OUTCOMES] });
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT d.*, c.name AS contact_name, doc.number AS document_number, run.run_date AS dunning_run_date
         FROM dispatches d
         LEFT JOIN contact c ON c.workspace_id = d.workspace_id AND c.id = d.contact_id
         LEFT JOIN document doc ON doc.workspace_id = d.workspace_id AND doc.id = d.document_id
         LEFT JOIN dunning_run run ON run.workspace_id = d.workspace_id AND run.id = d.dunning_run_id
        WHERE d.workspace_id = ?
          AND (? IS NULL OR d.document_kind = ?)
          AND (? IS NULL OR d.contact_id = ?)
          AND (? IS NULL OR d.outcome = ?)
          AND (? IS NULL OR d.sent_at >= ?)
          AND (? IS NULL OR d.sent_at <= ?)
        ORDER BY d.sent_at DESC, d.id DESC`,
    )
    .all(
      ctx.workspaceId,
      filter.documentKind ?? null,
      filter.documentKind ?? null,
      filter.contactId ?? null,
      filter.contactId ?? null,
      filter.outcome ?? null,
      filter.outcome ?? null,
      filter.from ?? null,
      filter.from ?? null,
      filter.to ?? null,
      // An inclusive day upper bound: a bare date must cover that whole day's timestamps.
      filter.to !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(filter.to) ? `${filter.to}T23:59:59.999Z` : (filter.to ?? null),
    ) as DispatchListRow[];
  const texts = ctx.store.db
    .prepare('SELECT * FROM dispatch_texts WHERE workspace_id = ? ORDER BY document_kind, locale')
    .all(ctx.workspaceId) as DispatchTextRow[];
  const withheldFor = withheldByKind(ctx);
  return ok({ dispatches: rows.map((row) => mapDispatch(row, withheldFor(row.document_kind))), texts: texts.map(mapText) });
}
