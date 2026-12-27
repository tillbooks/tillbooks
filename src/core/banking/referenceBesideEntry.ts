/**
 * A39 §4.3 (23.12.2026): a bank line that names somebody by a REFERENCE, beside a booked entry over the same amount
 * that no bank line accounts for yet. The paper with every case: docs/planning/lane-rulings/bank-reference-paper.md.
 *
 * Step 1, what the line names (`namesOnLine`): our own reference names ONE invoice, payment or run; a supplier's
 * number quoted whole names that supplier's bills that carry it; a supplier's QR reference names the SUPPLIER and
 * never a bill, since rent, leasing and insurance print the same one every month.
 *
 * Step 2, is the entry this line's money (`besideEntry`), first hit wins:
 *  - ENTRY: it can be. The entry is proposed, and the document still open is named beside it;
 *  - NEITHER: nobody can know. No target, both are named, a person picks.
 * THE PROPERTY: the only target here is an entry already posted, so no proposed click posts to the ledger, whatever a
 * person typed. "It is somebody else's money, book the document" is never an answer: a book with typing errors and
 * contacts or invoices entered twice cannot prove it. `check` at most, so no bulk booking and no rule takes the line.
 *
 * Pure reads, §H-TENANT on every query.
 */

import { placesOfText } from '../search/contains.js';
import type { WorkspaceContext } from '../context.js';
import { resolveRole, isRejection } from '../payments/accounts.js';
import { classifyReference } from '../payments/reference.js';
import { liveAllocation } from '../payments/allocationLive.js';
import { settlesNowSql } from '../payments/releasedAllocation.js';
import { settledOnVendorBill } from '../purchase/reads.js';
import { resolveContactRef } from '../sales/contact.js';
import type { BankTxnDetailRow, BankTxnRow } from './bankLines.js';
import { foldText, LEGAL_FORM_STOPWORDS } from './bankProposals.js';
import type { BankLineProposal, BankProposalParams } from './bankProposals.js';
import { invoiceReferenceIndex } from './qrMatch.js';

/** A posted entry over the line's amount that no bank line accounts for, nearest date first. */
export interface EqualEntry {
  entryId: string;
  date: string;
  description: string | null;
}

/** What the reads of one inbox page share: each part is read on first use, only for a line beside an entry. */
export interface BesideIndex {
  invoices?: ReadonlyMap<string, readonly { id: string; number: string; contactId: string | null }[]>;
  bills?: PostedBill[];
  /** Every contact, the merged-away ones under the contact they became: `words` of the name, by its first word. */
  contactsByWord?: Map<string, { id: string; words: string[] }[]>;
  parties: Map<string, { id: string; words: string[] }>;
  /** The numbers a text can quote: our invoices', the suppliers' bills'. */
  numbers: Partial<Record<Side, { id: string; number: string }[]>>;
  control: Partial<Record<Side, string | null>>;
  /** What each entry says about whose money it is: many lines of one amount ask about the same entries. */
  payments: Map<string, PaymentFacts | null>;
  handBookings: Map<string, HandFacts>;
}

export const newBesideIndex = (): BesideIndex => ({ parties: new Map(), numbers: {}, control: {}, payments: new Map(), handBookings: new Map() });

/** Money in settles our invoices (Debitoren), money out the suppliers' bills (Kreditoren). */
type Side = 'invoice' | 'bill';

interface PostedBill {
  id: string;
  contactId: string;
  number: string | null;
  qrReference: string | null;
  dueDate: string | null;
  payableMinor: number;
}

/** Step 1: what the line names. `partyIds` is "the named party" of the paper: any of them. */
interface NamesOnLine {
  side: Side;
  /** TILL's own reference of a payment run: these runs. */
  batchIds: ReadonlySet<string>;
  documentIds: ReadonlySet<string>;
  partyIds: ReadonlySet<string>;
  /** The suppliers the QR reference names; empty when the line carries none, or a reference of our own. */
  qrPartyIds: ReadonlySet<string>;
}

// --- Names -----------------------------------------------------------------------------------------------------

/**
 * The words of a name or a text: without legal forms, capitals and accents; ä, ae and a read as one, so do ö, oe and
 * o, and ü, ue and u (a bank writes "Mueller" or "Muller" for "Müller").
 */
export function comparableWords(text: string | null | undefined): string[] {
  return foldText(text)
    .replace(/ß/g, 'ss')
    .replace(/æ/g, 'a')
    .replace(/[øœ]/g, 'o')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 0 && !LEGAL_FORM_STOPWORDS.has(w))
    .map((w) => w.replace(/([aou])e/g, '$1'));
}

/** Every word of the shorter name stands in the longer one. No name fits nothing. */
export function namesFit(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.every((w) => long.includes(w));
}

/** Is `quoted` in `text` WHOLE: bounded on both sides by a non-alphanumeric character or the text's end? */
export function quotesWhole(text: string, quoted: string, minLength: number): boolean {
  const needle = quoted.trim().toLowerCase();
  if (needle.length < minLength) return false;
  const hay = text.toLowerCase();
  for (const at of placesOfText(hay, needle)) {
    const before = at === 0 ? '' : hay[at - 1]!;
    const after = hay[at + needle.length] ?? '';
    if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true;
  }
  return false;
}

/** A document number shorter than this says nothing in a booking text ("Miete 7"). */
const MIN_NUMBER_IN_TEXT = 3;

// --- The book, read once per page ----------------------------------------------------------------------------------

/** A contact as the party it is today (merged ones read as the one they became), with the words of its name. */
function partyOf(ctx: WorkspaceContext, ix: BesideIndex, contactId: string): { id: string; words: string[] } {
  let known = ix.parties.get(contactId);
  if (known === undefined) {
    const now = resolveContactRef(ctx, contactId);
    known = { id: now?.id ?? contactId, words: comparableWords(now?.name) };
    ix.parties.set(contactId, known);
  }
  return known;
}

function postedBillsOf(ctx: WorkspaceContext, ix: BesideIndex): PostedBill[] {
  ix.bills ??= (
    ctx.store.db
      .prepare(
        `SELECT id, contact_id AS contactId, vendor_reference AS number, payment_reference AS qrReference, due_date AS dueDate, payable_minor AS payableMinor
           FROM vendor_bill WHERE workspace_id = ? AND status = 'posted' ORDER BY due_date, rowid`,
      )
      .all(ctx.workspaceId) as unknown as PostedBill[]
  ).map((b) => ({ ...b, contactId: partyOf(ctx, ix, b.contactId).id }));
  return ix.bills;
}

const compact = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, '').toUpperCase();

// --- Step 1 ----------------------------------------------------------------------------------------------------------

/** A supplier's number of fewer characters proves nothing (the ladder's own bound, critic L12). */
const MIN_PROVING_REFERENCE = 6;

/** What the line names by a reference, or null when it names nothing in this book. */
function namesOnLine(ctx: WorkspaceContext, ix: BesideIndex, row: BankTxnRow, detail: BankTxnDetailRow | undefined): NamesOnLine | null {
  const none: ReadonlySet<string> = new Set();
  const party = (id: string): string => partyOf(ctx, ix, id).id;

  if (row.credit_debit === 'CRDT') {
    const ref = classifyReference(row.reference_value);
    if (ref.value === null || !ref.valid || (ref.kind !== 'qrr' && ref.kind !== 'scor')) return null;
    ix.invoices ??= invoiceReferenceIndex(ctx);
    const hits = ix.invoices.get(ref.value) ?? [];
    if (hits.length === 0) return null;
    return {
      side: 'invoice',
      batchIds: none,
      documentIds: new Set(hits.map((d) => d.id)),
      partyIds: new Set(hits.flatMap((d) => (d.contactId === null ? [] : [party(d.contactId)]))),
      qrPartyIds: none,
    };
  }

  // A payment run of ours: the item's EndToEndId, else the run's PmtInfId (as the ladder's run rung reads them).
  const runItems = (column: 'i.end_to_end_id' | 'b.pmt_inf_id', value: string | null | undefined) =>
    value === null || value === undefined || value.length === 0
      ? []
      : (ctx.store.db
          .prepare(
            `SELECT i.batch_id AS batchId, i.vendor_bill_id AS billId, i.vendor_id AS vendorId
               FROM payment_batch_item i JOIN payment_batch b ON b.workspace_id = i.workspace_id AND b.id = i.batch_id
              WHERE i.workspace_id = ? AND b.bank_account_id = ? AND b.status IN ('generated', 'paid') AND ${column} = ?`,
          )
          .all(ctx.workspaceId, row.bank_account_id, value) as { batchId: string; billId: string; vendorId: string }[]);
  let items = runItems('i.end_to_end_id', detail?.end_to_end_id);
  if (items.length === 0) items = runItems('b.pmt_inf_id', row.batch_pmt_inf_id);
  if (items.length > 0) {
    return {
      side: 'bill',
      batchIds: new Set(items.map((i) => i.batchId)),
      documentIds: new Set(items.map((i) => i.billId)),
      partyIds: new Set(items.map((i) => party(i.vendorId))),
      qrPartyIds: none,
    };
  }

  const bills = postedBillsOf(ctx, ix);
  const creditor = comparableWords(detail?.counterparty_name ?? row.payer_name);
  const text = [row.reference_value, detail?.remittance_text, detail?.end_to_end_id, row.entry_ref].filter((x): x is string => typeof x === 'string').join(' ');
  const byNumber = bills.filter((b) => b.number !== null && quotesWhole(text, b.number, MIN_PROVING_REFERENCE) && namesFit(creditor, partyOf(ctx, ix, b.contactId).words));
  const onLine = compact(row.reference_value);
  const byQr = onLine.length === 0 ? [] : bills.filter((b) => compact(b.qrReference) === onLine);
  if (byNumber.length === 0 && byQr.length === 0) return null;
  const qrPartyIds = new Set(byQr.map((b) => b.contactId));
  return {
    side: 'bill',
    batchIds: none,
    documentIds: new Set(byNumber.map((b) => b.id)),
    partyIds: new Set([...byNumber.map((b) => b.contactId), ...qrPartyIds]),
    qrPartyIds,
  };
}

// --- Step 2 ----------------------------------------------------------------------------------------------------------

/**
 * How well an entry qualifies as this line's money: 1 it settles the named document, 2 its own reference names that
 * document, 3 it is the party's, 4 it may be; null: it does not.
 */
type EntryRank = 1 | 2 | 3 | 4 | null;

/**
 * All a TILL payment says about whose it is (its booking text is always the same): the documents it settles and the party
 * of each, whoever is typed as the payer or as paid, whether a part is on account, and what its own reference names.
 */
interface PaymentFacts {
  documentIds: string[];
  owners: (string | null)[];
  payer: string | null;
  onAccount: boolean;
  /** The documents its reference names, in whichever form it was typed: the number, our QR or creditor reference. */
  referenceIds: string[];
  /** The suppliers whose posted bills print its reference as their QR reference. */
  referenceSuppliers: string[];
}

/** The payment behind an entry; null for a hand booking. */
function paymentFacts(ctx: WorkspaceContext, ix: BesideIndex, side: Side, entryId: string): PaymentFacts | null {
  const key = `${side} ${entryId}`; // an own transfer is money out of one account and into the other
  const known = ix.payments.get(key);
  if (known !== undefined) return known;
  const payment = ctx.store.db
    .prepare('SELECT id, amount_minor AS amount, counterparty_id AS counterpartyId, reference_value AS reference FROM payment WHERE workspace_id = ? AND journal_entry_id = ?')
    .get(ctx.workspaceId, entryId) as { id: string; amount: number; counterpartyId: string | null; reference: string | null } | undefined;
  let facts: PaymentFacts | null = null;
  if (payment !== undefined) {
    const parts = ctx.store.db
      .prepare(
        `SELECT COALESCE(di.document_id, pa.target_id) AS documentId, COALESCE(d.contact_id, vb.contact_id) AS contactId,
                CASE WHEN ${settlesNowSql('pa')} THEN pa.payment_amount_minor ELSE 0 END AS amount
           FROM payment_allocation pa
           LEFT JOIN dunning_item di ON pa.target_kind = 'dunning_fee' AND di.workspace_id = pa.workspace_id AND di.id = pa.target_id
           LEFT JOIN document d ON pa.target_kind <> 'vendor_bill' AND d.workspace_id = pa.workspace_id AND d.id = COALESCE(di.document_id, pa.target_id)
           LEFT JOIN vendor_bill vb ON pa.target_kind = 'vendor_bill' AND vb.workspace_id = pa.workspace_id AND vb.id = pa.target_id
          WHERE pa.workspace_id = ? AND pa.payment_id = ? AND ${liveAllocation('pa')}`,
      )
      .all(ctx.workspaceId, payment.id) as { documentId: string; contactId: string | null; amount: number }[];
    const party = (id: string | null): string | null => (id === null ? null : partyOf(ctx, ix, id).id);
    const said = payment.reference ?? '';
    const isInvoice = side === 'invoice';
    if (isInvoice) ix.invoices ??= invoiceReferenceIndex(ctx);
    const byReference = isInvoice ? (ix.invoices?.get(classifyReference(said).value ?? '') ?? []) : [];
    facts = {
      documentIds: parts.map((p) => p.documentId),
      owners: parts.map((p) => party(p.contactId)),
      payer: party(payment.counterpartyId),
      onAccount: parts.reduce((sum, p) => sum + p.amount, 0) < payment.amount,
      referenceIds: [...idsQuotedIn(ctx, ix, side, said), ...byReference.map((d) => d.id)],
      referenceSuppliers: isInvoice || compact(said) === '' ? [] : postedBillsOf(ctx, ix).filter((b) => compact(b.qrReference) === compact(said)).map((b) => b.contactId),
    };
  }
  ix.payments.set(key, facts);
  return facts;
}

function rankPayment(names: NamesOnLine, p: PaymentFacts): EntryRank {
  if (p.documentIds.some((id) => names.documentIds.has(id))) return 1;
  if (p.referenceIds.some((id) => names.documentIds.has(id))) return 2;
  if (p.onAccount && p.payer !== null && names.partyIds.has(p.payer)) return 3;
  return [...p.owners, ...p.referenceSuppliers].some((id) => id !== null && names.qrPartyIds.has(id)) ? 3 : null;
}

/** What a hand booking's text (the description and the Beleg number) names: documents, and contacts. */
interface HandFacts {
  quoted: string[];
  parties: string[];
}

function handFacts(ctx: WorkspaceContext, ix: BesideIndex, side: Side, entry: EqualEntry): HandFacts {
  const key = `${side} ${entry.entryId}`;
  let facts = ix.handBookings.get(key);
  if (facts === undefined) {
    const ref = (ctx.store.db.prepare('SELECT ref FROM journal_entry WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, entry.entryId) as { ref: string | null } | undefined)?.ref;
    const text = `${entry.description ?? ''} ${ref ?? ''}`;
    facts = { quoted: idsQuotedIn(ctx, ix, side, text), parties: partiesInText(ctx, ix, text) };
    ix.handBookings.set(key, facts);
  }
  return facts;
}

/** An entry without a payment: what its text names, and what it books against. */
function rankHandBooking(ctx: WorkspaceContext, ix: BesideIndex, names: NamesOnLine, entry: EqualEntry, isOwnTransfer: boolean): EntryRank {
  const { quoted, parties } = handFacts(ctx, ix, names.side, entry);
  if (quoted.some((id) => names.documentIds.has(id))) return 1;
  if (quoted.length === 0 && parties.some((id) => names.partyIds.has(id))) return 3;
  if (isOwnTransfer || names.qrPartyIds.size > 0) return 4;
  return quoted.length === 0 && parties.length === 0 && booksAgainstControl(ctx, ix, entry.entryId, names.side) ? 4 : null;
}

/** The documents whose number stands whole in the text. */
function idsQuotedIn(ctx: WorkspaceContext, ix: BesideIndex, side: Side, text: string): string[] {
  const numbers = (ix.numbers[side] ??=
    side === 'invoice'
      ? (ctx.store.db.prepare("SELECT id, number FROM document WHERE workspace_id = ? AND type = 'invoice' AND number IS NOT NULL").all(ctx.workspaceId) as { id: string; number: string }[])
      : postedBillsOf(ctx, ix).flatMap((b) => (b.number === null ? [] : [{ id: b.id, number: b.number }])));
  return numbers.filter((n) => quotesWhole(text, n.number, MIN_NUMBER_IN_TEXT)).map((n) => n.id);
}

/** The contacts whose name stands in the text with every word. */
function partiesInText(ctx: WorkspaceContext, ix: BesideIndex, text: string): string[] {
  if (ix.contactsByWord === undefined) {
    ix.contactsByWord = new Map();
    for (const { id } of ctx.store.db.prepare('SELECT id FROM contact WHERE workspace_id = ?').all(ctx.workspaceId) as { id: string }[]) {
      const contact = partyOf(ctx, ix, id);
      const first = contact.words[0];
      if (first === undefined) continue;
      const list = ix.contactsByWord.get(first);
      if (list === undefined) ix.contactsByWord.set(first, [contact]);
      else list.push(contact);
    }
  }
  const words = new Set(comparableWords(text));
  return [...words].flatMap((w) => ix.contactsByWord?.get(w) ?? []).filter((c) => c.words.every((w) => words.has(w))).map((c) => c.id);
}

/** Does the entry book against Debitoren (Kreditoren)? */
function booksAgainstControl(ctx: WorkspaceContext, ix: BesideIndex, entryId: string, side: Side): boolean {
  if (ix.control[side] === undefined) {
    const account = resolveRole(ctx, side === 'invoice' ? 'receivable' : 'payable');
    ix.control[side] = isRejection(account) ? null : account.id;
  }
  const account = ix.control[side];
  return account !== null && ctx.store.db.prepare('SELECT 1 AS x FROM journal_line WHERE entry_id = ? AND account_id = ? LIMIT 1').get(entryId, account) !== undefined;
}

/** The named document that is still open, for the sentence beside the entry; empty when none is. `next`: the ladder's next rung. */
function stillOpen(ctx: WorkspaceContext, ix: BesideIndex, names: NamesOnLine, next: BankLineProposal | null): BankProposalParams {
  if (names.batchIds.size > 0) {
    // A run whose total differs from the line is open too; the ladder names it without a target.
    const { batchId, batchStatus } = next?.reasonParams ?? {};
    return typeof batchId === 'string' && names.batchIds.has(batchId) && batchStatus === 'generated' ? { openBatchId: batchId } : {};
  }
  const led = next?.target?.kind === 'open_item' ? next.target.documentId : undefined;
  if (names.side === 'invoice') {
    if (led === undefined || !names.documentIds.has(led)) return {};
    return { openDocumentId: led, openDocumentNumber: next?.reasonParams['documentNumber'] ?? null, openContactName: next?.reasonParams['contactName'] ?? null };
  }
  const bills = postedBillsOf(ctx, ix);
  const isNamed = (b: PostedBill): boolean => (names.documentIds.size > 0 ? names.documentIds.has(b.id) : names.qrPartyIds.has(b.contactId));
  const bill = bills.find((b) => b.id === led && isNamed(b)) ?? bills.find((b) => names.documentIds.has(b.id) && b.payableMinor > settledOnVendorBill(ctx, b.id));
  if (bill === undefined) return {};
  return { openDocumentId: bill.id, openDocumentNumber: bill.number, openContactName: resolveContactRef(ctx, bill.contactId)?.name ?? null };
}

/** What `besideEntry` asks the ladder for. */
export interface BesideLadder {
  /** The ladder's proposal of THIS entry, as it proposes the nearest one. */
  proposeEntry: (entryId: string) => BankLineProposal | null;
  /** The ladder's next rung (a run, one of our invoices, a supplier's bill): asked only for what it names, never proposed. */
  proposeDocument: () => BankLineProposal | null;
  /** Is the entry a transfer with the own account whose IBAN the line carries? */
  isOwnTransfer: (entryId: string) => boolean;
}

/**
 * Step 2. `entries` are the equal entries, `nearest` the ladder's answer to them. A line that names nothing, or whose
 * entry carries the line's own reference, keeps that answer: linking an entry moves no money.
 */
export function besideEntry(
  ctx: WorkspaceContext,
  ix: BesideIndex,
  row: BankTxnRow,
  detail: BankTxnDetailRow | undefined,
  entries: readonly EqualEntry[],
  nearest: BankLineProposal,
  ladder: BesideLadder,
): BankLineProposal {
  if (nearest.reasonCode === 'existing_entry_reference') return nearest;
  const names = namesOnLine(ctx, ix, row, detail);
  if (names === null) return nearest;

  const ranked = entries.map((entry) => {
    const payment = paymentFacts(ctx, ix, names.side, entry.entryId);
    return { entry, rank: payment === null ? rankHandBooking(ctx, ix, names, entry, ladder.isOwnTransfer(entry.entryId)) : rankPayment(names, payment) };
  });
  const open = stillOpen(ctx, ix, names, ladder.proposeDocument());

  // ENTRY: the best rank, then the nearest date (`entries` is in that order).
  for (const rank of [1, 2, 3, 4] as const) {
    const hit = ranked.find((r) => r.rank === rank);
    if (hit === undefined) continue;
    const p = ladder.proposeEntry(hit.entry.entryId) ?? nearest;
    return { ...p, certainty: 'check', reasonParams: { ...p.reasonParams, ...open } };
  }

  // NEITHER: never `no_proposal`, which asks the model.
  return { ...nearest, target: null, certainty: 'check', reasonParams: { ...nearest.reasonParams, undecided: true, ...open } };
}
