/**
 * UI pilot (owner, 21.11.2026, round 3, pick B "Schritt für Schritt"): A BOOKING READ AS STEPS, the way a person books
 * by hand. A booking of one account is one step with one part; a split is one step with its parts; a processor's
 * payout is the payout itself (Bank an Durchlaufkonto), then its sales, its fees, what it passed on, each a step with
 * its parts. The line shows one step at a time with a last step "Alle" (`lines.multi_view`).
 *
 * A READING, NEVER A FIGURE OF THE STUDIO'S OWN. Every amount and every VAT share is the engine's: the proposal's legs
 * (`book_bank_line`'s target, a payout's stated VAT) or the composed lines (`compose_entry`). A payout's compound entry
 * (bank Soll, each member's account, ONE clearing line for the rest) is read through its clearing account: the bank
 * against the clearing account for the whole line, each member against the clearing account for its own amount. The
 * pairs add up to exactly the entry the engine posts: the clearing account's balance over the pairs IS its one line.
 *
 * Pure: no React, no i18n. The host names the steps (`StepKind`) and draws the fields (`BookingPart.index`).
 */

/** What a step is: the payout itself, a payout's kind of member, or one ordinary booking. */
export type StepKind = 'payout' | 'sales' | 'fees' | 'transfers' | 'reserve' | 'other' | 'booking';

/** The reading order of a payout's steps: what reached the bank, what came in, what was taken off, what was passed on. */
export const STEP_KIND_ORDER: readonly StepKind[] = ['payout', 'sales', 'fees', 'transfers', 'reserve', 'other', 'booking'];

/** One part of a step: Soll an Haben, its gross amount, the VAT inside it. */
export interface BookingPart {
  key: string;
  debitId: string | null;
  creditId: string | null;
  /** Gross, positive Rappen. */
  grossMinor: number;
  /** The VAT inside the gross (the feed's stated VAT, or the engine's composed VAT), or null. */
  vatMinor: number | null;
  /** The account the VAT books on, when the engine's lines name exactly one. */
  vatAccountId: string | null;
  taxCode: string | null;
  /** Words for the part (a payout member's invoice number and its processor's text, `memberNote`), or null. */
  note: string | null;
  /**
   * Side-by-side round 1 (item 6): the payout member this part books, its kind and day. The part is named by it ("Verkauf
   * 13.11.") when the feed states neither an invoice nor a text for it (`note` null).
   */
  member?: { kind: StepKind; day: string | null };
  /** The side a person may change (`index` names the host's field), or null: read only. */
  edit: 'debit' | 'credit' | null;
  /** The host's own position or leg index this part draws its fields from, or null. */
  index: number | null;
  /** UI pilot unit 2 (critic F5): why the engine refuses what the person chose for this part (a warn glyph, words on hover). */
  warn?: string | null;
}

export interface BookingStep {
  key: string;
  kind: StepKind;
  parts: BookingPart[];
  /**
   * D261 fix 2: the step's own words where its kind says too little (a Sammelauftrag's creditor payment: "Rösterei
   * Hochwacht AG, RH-24431"). The host shows it instead of the kind's name.
   */
  name?: string | null;
}

/** One leg of an `accounts` target, in the line's direction (a negative amount runs against it). */
export interface TargetLeg {
  accountId: string;
  amountMinor: number;
  taxCode?: string | null;
  /** A payout breakdown's stated VAT (positive Rappen). */
  taxAmountMinor?: number | null;
  /** A payout breakdown's member leg: the settlement event it books (display only), or absent. */
  eventId?: string | null;
}

/** One event of a payout's composition, as `settlement_payout_for_bank_line` states it (feed signs). */
export interface PayoutEventFact {
  /** The feed's id of the event: a leg naming it is matched to it exactly. */
  eventId?: string | null;
  kind: string;
  amountMinor: number;
  vatMinor: number | null;
  invoiceNumber?: string | null;
  /** The processor's own words for the event (the feed's `description`), or null when it stated none. */
  description?: string | null;
  /** The event's day (ISO), for a part's name when the feed states no invoice. */
  day?: string | null;
}

/** `lines.part_names`: a payout part named by its invoice and the processor's text (`text`), or by its invoice only. */
export type PartNames = 'text' | 'kind';

/**
 * A payout member's words for its part (`lines.part_names`). `text` (the default, the pick's "V-2291 Kurs Aquarell"):
 * the invoice number and the processor's text, either alone when the other is missing. `kind`: the invoice number
 * only. Null when there are no words: the host then names the part by its kind and day ("Verkauf 16.11.").
 */
export function memberNote(e: Pick<PayoutEventFact, 'invoiceNumber' | 'description'>, names: PartNames = 'text'): string | null {
  const clean = (v: string | null | undefined): string | null => {
    const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
    return s === '' ? null : s;
  };
  const invoice = clean(e.invoiceNumber);
  const text = names === 'text' ? clean(e.description) : null;
  if (invoice !== null && text !== null) return text === invoice || text.startsWith(`${invoice} `) ? text : `${invoice} ${text}`;
  return invoice ?? text;
}

/** What a settlement feed's event kind is, for the steps. */
export function stepKindOfEvent(eventKind: string): StepKind {
  if (eventKind === 'sale' || eventKind === 'refund' || eventKind.startsWith('sale_') || eventKind.startsWith('refund_')) return 'sales';
  if (eventKind.startsWith('third_party_payout')) return 'transfers';
  if (eventKind === 'reserve' || eventKind.startsWith('reserve_')) return 'reserve';
  if (eventKind.includes('fee')) return 'fees';
  return 'other';
}

export interface ThroughInput {
  /** The proposal's legs (a payout's members and its one clearing leg, or a rule's legs through its Durchlaufkonto). */
  legs: readonly TargetLeg[];
  /** The Bankkonto's ledger account, or null when unknown. */
  bankId: string | null;
  /** The clearing account (a payout's, or a rule's Durchlaufkonto), or null when unknown. */
  viaId: string | null;
  /** The bank line, signed: money in is positive. */
  lineMinor: number;
  /** The payout's composition (null: not a payout, or no feed was read). */
  events: readonly PayoutEventFact[] | null;
  /** The VAT account a taxed part books on, when the engine's lines name exactly one for its side. */
  vatAccountFor?: (side: 'debit' | 'credit') => string | null;
  /** The first step's kind: `payout` for a processor's payout, `booking` for a rule's Durchlaufkonto. */
  firstKind?: 'payout' | 'booking';
  /** `lines.part_names`: how a payout member's part is named (`memberNote`); `text` when absent. */
  partNames?: PartNames;
}

/**
 * A booking through a clearing account as steps (a payout's breakdown, a rule's Durchlaufkonto): the whole line
 * against the clearing account first, then each member against it, grouped by kind in the reading order. The clearing
 * leg itself is no part: its amount is the clearing account's balance over the pairs. Without a clearing account each
 * leg pairs with the bank, one step.
 */
export function throughSteps(input: ThroughInput): BookingStep[] {
  const { legs, bankId, viaId, lineMinor, events } = input;
  const incoming = lineMinor > 0;
  const vatAccountFor = input.vatAccountFor ?? (() => null);
  // Each leg's event. A leg that names its event (`eventId`, the engine's payout proposal) is matched to exactly that
  // event, or to none when the composition does not carry it (an open event outside the payout): never to another
  // event of the same amount. A leg without one (an older draft) falls back to the amount and stated VAT, each event
  // used once, exact sign first, after every named leg has taken its own.
  type Fact = { kind: StepKind; note: string | null; member?: { kind: StepKind; day: string | null } };
  const used = new Set<number>();
  const factOf = (at: number): Fact => {
    used.add(at);
    const e = (events as readonly PayoutEventFact[])[at] as PayoutEventFact;
    return { kind: stepKindOfEvent(e.kind), note: memberNote(e, input.partNames), member: { kind: stepKindOfEvent(e.kind), day: e.day ?? null } };
  };
  const named = (leg: TargetLeg): string | null => (typeof leg.eventId === 'string' && leg.eventId !== '' ? leg.eventId : null);
  const byId: (Fact | undefined)[] = legs.map((leg) => {
    const id = named(leg);
    if (events === null || id === null) return undefined;
    const at = events.findIndex((e, i) => !used.has(i) && e.eventId === id);
    return at === -1 ? { kind: 'other', note: null } : factOf(at);
  });
  const facts = legs.map((leg, li): Fact => {
    const own = byId[li];
    if (own !== undefined) return own;
    if (events === null) return { kind: 'other', note: null };
    const vat = Math.abs(leg.taxAmountMinor ?? 0);
    const find = (exact: boolean) =>
      events.findIndex((e, i) => !used.has(i) && (exact ? e.amountMinor === leg.amountMinor : Math.abs(e.amountMinor) === Math.abs(leg.amountMinor)) && Math.abs(e.vatMinor ?? 0) === vat);
    let at = find(true);
    if (at === -1) at = find(false);
    return at === -1 ? { kind: 'other', note: null } : factOf(at);
  });
  const partOf = (leg: TargetLeg, i: number, against: string | null): BookingPart => {
    // A leg runs with the line when positive: money in arrives on the leg's account as a credit there.
    const legCredit = leg.amountMinor > 0 ? incoming : !incoming;
    const side: 'debit' | 'credit' = legCredit ? 'credit' : 'debit';
    const vat = leg.taxAmountMinor !== undefined && leg.taxAmountMinor !== null && leg.taxAmountMinor !== 0 ? Math.abs(leg.taxAmountMinor) : null;
    return {
      key: `leg-${i}`,
      debitId: legCredit ? against : leg.accountId,
      creditId: legCredit ? leg.accountId : against,
      grossMinor: Math.abs(leg.amountMinor),
      vatMinor: vat,
      vatAccountId: vat === null ? null : vatAccountFor(side),
      taxCode: leg.taxCode ?? null,
      note: facts[i]?.note ?? null,
      ...(facts[i]?.member !== undefined ? { member: facts[i]?.member } : {}),
      edit: null,
      index: i,
    };
  };
  if (viaId === null || viaId === '') {
    return [{ key: 'booking', kind: 'booking', parts: legs.map((l, i) => partOf(l, i, bankId)) }];
  }
  const head: BookingStep = {
    key: 'step-0',
    kind: input.firstKind ?? 'payout',
    parts: [
      {
        key: 'bank',
        debitId: incoming ? bankId : viaId,
        creditId: incoming ? viaId : bankId,
        grossMinor: Math.abs(lineMinor),
        vatMinor: null,
        vatAccountId: null,
        taxCode: null,
        note: null,
        edit: null,
        index: null,
      },
    ],
  };
  const members = legs.map((l, i) => ({ leg: l, i })).filter(({ leg }) => !(leg.accountId === viaId && (leg.taxCode ?? null) === null));
  const out: BookingStep[] = [head];
  const kinds = events === null ? (['other'] as StepKind[]) : STEP_KIND_ORDER.filter((k) => k !== 'payout' && k !== 'booking');
  for (const kind of kinds) {
    const parts = members.filter(({ i }) => (events === null ? true : facts[i]?.kind === kind)).map(({ leg, i }) => partOf(leg, i, viaId));
    if (parts.length > 0) out.push({ key: `step-${kind}`, kind: events === null && input.firstKind === 'booking' ? 'booking' : kind, parts });
  }
  return out;
}

/** One leg of a drafted `accounts` target as the agent wrote it (gross, in the line's direction), with its words. */
export interface DraftedLeg {
  accountId: string;
  amountMinor: number;
  taxCode?: string | null;
  /** The leg's own words (`book_bank_line`'s leg `description`: a creditor and its invoice), or null. */
  description?: string | null;
}

/** The engine's caption of one taxed leg (`compose_entry`): the VAT inside its gross and the account it books on. */
export interface LegCaption {
  tax: number;
  vatAccount: string | null;
}

/**
 * The engine's captions read per drafted leg. `compose_entry` answers one caption per INPUT line (the bank line first
 * when the request carries one, null for an untaxed line); with any other shape the taxed legs take the answer's
 * captions in their order when the counts agree. Null where the answer says nothing for the leg.
 */
export function captionsPerLeg(legs: readonly Pick<DraftedLeg, 'taxCode'>[], captions: readonly (LegCaption | null)[] | null): (LegCaption | null)[] {
  if (captions === null) return legs.map(() => null);
  if (captions.length === legs.length + 1) return captions.slice(1);
  if (captions.length === legs.length) return [...captions];
  const taxed = legs.flatMap((l, i) => (typeof l.taxCode === 'string' && l.taxCode !== '' ? [i] : []));
  const given = captions.filter((c): c is LegCaption => c !== null);
  if (given.length !== taxed.length) return legs.map(() => null);
  return legs.map((_, i) => (taxed.includes(i) ? (given[taxed.indexOf(i)] ?? null) : null));
}

/**
 * D261 fix 2 (c): an input-tax share that sits as its own line on a VAT account (1170/1171, untaxed) is the tax of the
 * expense part before it: it folds into that part (its gross grows by it, the VAT shows under the amount, the part
 * carries the code `codeFor` names when it has none). `otherOf` names a part's own account (not the bank, not the
 * clearing account). A VAT line with no part before it on the same side stays its own part.
 */
export function foldVatParts(
  parts: readonly BookingPart[],
  otherOf: (p: BookingPart) => string | null,
  isVatAccount: (accountId: string) => boolean,
  codeFor: (vatAccountId: string, vatMinor: number, netMinor: number) => string | null = () => null,
): BookingPart[] {
  const out: BookingPart[] = [];
  for (const p of parts) {
    const own = otherOf(p);
    const prev = out[out.length - 1];
    if (own !== null && isVatAccount(own) && (p.taxCode ?? null) === null && p.vatMinor === null && prev !== undefined) {
      const prevOwn = otherOf(prev);
      // The same side: both the VAT line's account and the part's own account on Soll (or both on Haben).
      const sameSide = prevOwn !== null && (p.debitId === own) === (prev.debitId === prevOwn);
      if (prevOwn !== null && sameSide && !isVatAccount(prevOwn)) {
        const net = prev.grossMinor - (prev.vatMinor ?? 0);
        out[out.length - 1] = {
          ...prev,
          grossMinor: prev.grossMinor + p.grossMinor,
          vatMinor: (prev.vatMinor ?? 0) + p.grossMinor,
          vatAccountId: own,
          taxCode: prev.taxCode ?? codeFor(own, p.grossMinor, net),
        };
        continue;
      }
    }
    out.push(p);
  }
  return out;
}

/**
 * D261 fix 2 (c): the input-tax code a VAT line on its own names, read off its rate and its account: an input code
 * whose rate is the line's share of the net (within rounding), the ESTV Ziffer 400 on 1170 (Material, Waren) and 405
 * on 1171 (Investitionen, übriger Betriebsaufwand) first. Null when no code fits: the part then shows its VAT without
 * a code it does not have.
 */
export function inputTaxCodeFor(
  codes: readonly { code: string; kind: string; rateBp: number; formLine?: string | null }[],
  vatAccountNumber: string | null,
  vatMinor: number,
  netMinor: number,
): string | null {
  if (netMinor <= 0 || vatMinor <= 0) return null;
  const bp = Math.round((vatMinor * 10_000) / netMinor);
  const fits = codes.filter((c) => c.kind.startsWith('input') && Math.abs(c.rateBp - bp) <= 5);
  const ziffer = vatAccountNumber === '1170' ? '400' : vatAccountNumber === '1171' ? '405' : null;
  return (fits.find((c) => ziffer !== null && c.formLine === ziffer) ?? fits[0])?.code ?? null;
}

export interface DraftedInput {
  legs: readonly DraftedLeg[];
  /** The Bankkonto's ledger account, or null when unknown. */
  bankId: string | null;
  /** The bank line, signed: money in is positive. */
  lineMinor: number;
  /** The engine's caption per leg (`captionsPerLeg`), or null. */
  captions: readonly (LegCaption | null)[] | null;
  isVatAccount: (accountId: string) => boolean;
  codeFor?: (vatAccountId: string, vatMinor: number, netMinor: number) => string | null;
}

/**
 * D261 fix 2: an agent's `accounts` draft of several legs, each against the bank, read off the draft itself (so each
 * part keeps its own words and its own VAT, whatever order the engine's lines come in). A separate VAT line folds into
 * its expense part (`foldVatParts`). When every part has its own words (a Sammelauftrag: one debit paying several
 * creditor invoices) each part is its own step, named by them, so the line reads "Buchung 1 Rösterei Hochwacht AG,
 * RH-24431" ... and "Alle"; otherwise one step with its parts.
 */
export function draftedSteps(input: DraftedInput): BookingStep[] {
  const { legs, bankId, lineMinor } = input;
  const incoming = lineMinor > 0;
  const caps = input.captions ?? legs.map(() => null);
  const clean = (v: string | null | undefined) => {
    const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
    return s === '' ? null : s;
  };
  const raw: BookingPart[] = legs.map((leg, i) => {
    const legCredit = leg.amountMinor > 0 ? incoming : !incoming;
    const cap = caps[i] ?? null;
    const code = typeof leg.taxCode === 'string' && leg.taxCode !== '' && leg.taxCode !== 'none' ? leg.taxCode : null;
    return {
      key: `leg-${i}`,
      debitId: legCredit ? bankId : leg.accountId,
      creditId: legCredit ? leg.accountId : bankId,
      grossMinor: Math.abs(leg.amountMinor),
      vatMinor: cap !== null && cap.tax !== 0 ? Math.abs(cap.tax) : null,
      vatAccountId: cap?.vatAccount ?? null,
      taxCode: code,
      note: clean(leg.description),
      edit: null,
      index: i,
    };
  });
  const otherOf = (p: BookingPart) => (p.debitId === bankId ? p.creditId : p.debitId);
  const parts = foldVatParts(raw, otherOf, input.isVatAccount, input.codeFor);
  if (parts.length > 1 && parts.every((p) => p.note !== null)) {
    return parts.map((p) => ({ key: `part-${p.key}`, kind: 'booking', name: p.note, parts: [p] }));
  }
  return [{ key: 'booking', kind: 'booking', parts }];
}

/** A step's gross, the sum of its parts. */
export function stepGross(step: BookingStep): number {
  return step.parts.reduce((sum, p) => sum + p.grossMinor, 0);
}

/** A step's VAT, the sum of its parts' (null when none carries any). */
export function stepVat(step: BookingStep): number | null {
  const taxed = step.parts.filter((p) => p.vatMinor !== null);
  return taxed.length === 0 ? null : taxed.reduce((sum, p) => sum + (p.vatMinor ?? 0), 0);
}

/** The one account every part of the step books on this side, or null (they differ). */
export function stepSide(step: BookingStep, side: 'debit' | 'credit'): string | null {
  const first = step.parts[0];
  if (first === undefined) return null;
  const id = side === 'debit' ? first.debitId : first.creditId;
  return step.parts.every((p) => (side === 'debit' ? p.debitId : p.creditId) === id) ? id : null;
}

/** The one MWST code of every part of the step, `undefined` when they differ. */
export function stepTaxCode(step: BookingStep): string | null | undefined {
  const first = step.parts[0];
  if (first === undefined) return null;
  return step.parts.every((p) => p.taxCode === first.taxCode) ? first.taxCode : undefined;
}

/** The VAT account of every taxed part of the step, when it is one. */
export function stepVatAccount(step: BookingStep): string | null {
  const ids = new Set(step.parts.filter((p) => p.vatMinor !== null).map((p) => p.vatAccountId));
  return ids.size === 1 ? ([...ids][0] ?? null) : null;
}

/** Does any part of the step carry a field? */
export function stepHasFields(step: BookingStep): boolean {
  return step.parts.some((p) => p.edit !== null);
}

/** The one side every part of the step edits (its fields set them all), or null (none, or parts that differ). */
export function stepEditSide(step: BookingStep): 'debit' | 'credit' | null {
  const first = step.parts[0];
  if (first === undefined || first.edit === null) return null;
  return step.parts.every((p) => p.edit === first.edit) ? first.edit : null;
}

/**
 * UI pilot unit 2: what a person changed on one payout part (its leg's index): the account only. The MWST code and its
 * VAT stay as the settlement states them (the owner's narrowing, recorded in DECISIONS.md).
 */
export interface PartEdit {
  accountId?: string;
  /** Critic F5: the engine's refusal of this part's change, in words (the part shows a warn glyph). */
  warn?: string | null;
}

/**
 * UI pilot unit 2: a payout's steps (`throughSteps`) with fields on its members' parts. Each member part (a leg, never
 * the bank's head part) edits the side its leg books on (the side that is not the clearing account) and shows the
 * person's change of the account; the code and the stated VAT stay. `editable` false: the steps as they were, read only.
 */
export function withPartEdits(steps: readonly BookingStep[], viaId: string | null, edits: ReadonlyMap<number, PartEdit>, editable: boolean): BookingStep[] {
  if (!editable || viaId === null || viaId === '') return [...steps];
  return steps.map((step) => ({
    ...step,
    parts: step.parts.map((p) => {
      if (p.index === null) return p;
      const side: 'debit' | 'credit' = p.debitId === viaId ? 'credit' : 'debit';
      const e = edits.get(p.index);
      if (e === undefined) return { ...p, edit: side };
      return {
        ...p,
        edit: side,
        ...(e.accountId !== undefined ? (side === 'credit' ? { creditId: e.accountId } : { debitId: e.accountId }) : {}),
        ...(typeof e.warn === 'string' && e.warn !== '' ? { warn: e.warn } : {}),
      };
    }),
  }));
}

/** Every leg of the steps (each part, and each VAT share as its own leg): the "n Zeilen" of the step "Alle". */
export function legCount(steps: readonly BookingStep[]): number {
  return steps.reduce((n, s) => n + s.parts.reduce((m, p) => m + 1 + (p.vatMinor !== null ? 1 : 0), 0), 0);
}

/**
 * D261 (pick A, `offen.js` `nParts`): every part of the steps, a VAT share being the code on its part and never a part
 * of its own: the "Alle 12" of a Sammelauftrag of 12 payments, however many VAT lines it posts.
 */
export function partCount(steps: readonly BookingStep[]): number {
  return steps.reduce((n, s) => n + s.parts.length, 0);
}

/**
 * The step an opened booking shows first (`lines.multi_start`): `all` the step "Alle"; `first_with_fields` the first
 * step a person can change, else the first after the payout itself (its members are what a person reads), else 0.
 */
export function startStep(steps: readonly BookingStep[], start: 'first_with_fields' | 'all'): number | 'all' {
  if (steps.length <= 1) return 0;
  if (start === 'all') return 'all';
  const withFields = steps.findIndex(stepHasFields);
  if (withFields !== -1) return withFields;
  const member = steps.findIndex((s) => s.kind !== 'payout');
  return member === -1 ? 0 : member;
}

/**
 * `lines.account_names = once`: an account's name the first time an opened booking shows it, its number after that.
 * One memo per drawing, asked in reading order.
 */
export class NamesOnce {
  private readonly seen = new Set<string>();
  constructor(private readonly always: boolean) {}
  /** True when this showing carries the name. */
  full(accountId: string | null): boolean {
    if (accountId === null) return false;
    if (this.always) return true;
    if (this.seen.has(accountId)) return false;
    this.seen.add(accountId);
    return true;
  }
}

/**
 * `lines.bank_text = clean`: the bank's message in readable words. The counterparty is dropped (it has its own
 * column), whitespace collapses, and a message in capitals reads in words with a capital first letter (German nouns
 * keep theirs); a code (a word with a digit) and a short abbreviation (AG, LSV, KMU, USD) stay as the bank wrote them.
 */
/** The abbreviations a bank's message keeps in capitals (two letters always stay: AG, SA, US, QR). */
const ABBREVIATIONS: ReadonlySet<string> = new Set(['KMU', 'LSV', 'USD', 'EUR', 'CHF', 'GBP', 'ESR', 'IBAN', 'SEPA', 'TWINT', 'MWST', 'AHV', 'SBB', 'PTT']);

export function readableBankText(raw: string, party: string): string {
  let text = raw.replace(/\s+/g, ' ').trim();
  // Side-by-side round 1 (item 7): the counterparty's words, whatever the punctuation between them ("Cloudwerk Inc." in
  // "CLOUDWERK INC SAN FRANCISCO").
  const words = party.split(/[\s.,]+/).filter((w) => w !== '');
  if (words.length > 0) {
    const pattern = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s.,]+');
    text = text.replace(new RegExp(`(^|[\\s,])${pattern}\\.?(?=$|[\\s,])`, 'gi'), ' ').replace(/\s+/g, ' ').trim();
    text = text.replace(/\s+,/g, ',');
  }
  const letters = text.replace(/[^A-Za-zÀ-ÿ]/g, '');
  const upper = letters.replace(/[^A-ZÀ-Þ]/g, '');
  if (letters.length > 0 && upper.length / letters.length > 0.8) {
    text = text
      .split(' ')
      .map((w) => {
        const bare = w.replace(/[^A-Za-zÀ-ÿ]/g, '');
        return /\d/.test(w) || bare.length <= 2 || ABBREVIATIONS.has(bare) ? w : w.charAt(0) + w.slice(1).toLocaleLowerCase('de-CH');
      })
      .join(' ');
  }
  return text.replace(/^[,;:.\s-]+|[,;:\s-]+$/g, '');
}
