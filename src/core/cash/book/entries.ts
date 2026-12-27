/**
 * D243 R01 ka-book-entry-form: `book_cash_entry`, one cash income or expense as ONE balanced A02 entry on the
 * Kasse's ledger account, with its R01 sidecar row (reason, party, purpose, Beleg ids, Eigenbeleg, Kassen number).
 *
 * THE MONEY PATH. The lines go through `buildVatLines` (A06) when the entry carries a VAT code, so the tax is
 * computed once on the gross the person typed, then through `postEntryInternalChecked` under the closed scope
 * `book_cash_entry_internal` (K1): a public `post_entry` under the same key can neither pre-claim nor replay it.
 * The whole call is memoised under `book_cash_entry`, so a replay answers the first result and writes no second
 * entry and no second sidecar row. The sidecar is append-only (triggers); a correction is `reverse_entry`.
 *
 * THE CHECKS, each a setting (D172): the VAT code fits the direction (always: a mismatch is a wrong booking, not
 * a preference); party and purpose (`cash.require_party`, ESTV MWST-Info 16 Ziff. 1.6.3); negative cash on any day
 * from the entry's date on (`cash.negative_balance`, BVGer A-5892/2018 E. 3.1); Eigenbeleg without a Beleg
 * (`cash.require_beleg`, OR Art. 957a). Every refusal is returned before anything is written. §H-TENANT throughout.
 */
import type { WorkspaceContext } from '../../context.js';
import { withCashRight } from '../admin/cashRight.js';
import { ok, err } from '../../result.js';
import type { Result } from '../../result.js';
import { getSetting } from '../../settings/settings.js';
import { buildVatLineParts, buildVatLines } from '../../vat/applyVat.js';
import { methodOn } from '../../vat/saldoGenerations.js';
import type { InternalPostScope, LineInput } from '../../ledger/postEntry.js';
import { ensureRegister, isRegisterRejection, resolveRegister } from '../registers.js';
import type { CashRegister } from '../registers.js';
import { ensureCashAccount, isAccountRejection } from '../accounts.js';
import { controlAccountRoleOf } from '../../banking/bankLines.js';
import { calendarDayOf } from '../count/day.js';
import { wouldGoNegative } from './balance.js';
import './negativeGuard.js';
import {
  ensureSeededReasons,
  findReason,
  privateAccountNumber,
  taxCodeKind,
  vatFitsDirection,
} from './reasons.js';
import type { CashDirection, CashReason } from './reasons.js';
import { postEventInternalChecked } from '../../ledger/postingRules/door.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface BookCashEntryInput {
  registerId?: unknown;
  direction?: unknown;
  amountMinor?: unknown;
  date?: unknown;
  reasonId?: unknown;
  counterAccountId?: unknown;
  vatCode?: unknown;
  party?: unknown;
  purpose?: unknown;
  text?: unknown;
  belegFileIds?: unknown;
  costCenterId?: unknown;
  /** kasse-2: the slip split by VAT rate or Grund; the gross amounts add up to `amountMinor`. */
  parts?: unknown;
  idempotencyKey?: unknown;
}

/** One part of a slip. */
export interface CashPartInput {
  amountMinor?: unknown;
  reasonId?: unknown;
  counterAccountId?: unknown;
  vatCode?: unknown;
  text?: unknown;
  costCenterId?: unknown;
}

export interface PlannedCashPart {
  readonly amountMinor: number;
  readonly reason: CashReason | null;
  readonly counter: { readonly id: string | null; readonly number: string; readonly create?: { name: string; type: 'asset' } };
  readonly vatCode: string | null;
  readonly control: 'receivable' | 'payable' | null;
  readonly text: string | null;
  /** Undefined: the entry's own cost centre. Null: none. */
  readonly costCenterId: string | null | undefined;
}

/** Everything checked and resolved, before any write. */
export interface PlannedCashEntry {
  readonly register: CashRegister;
  readonly direction: CashDirection;
  readonly amountMinor: number;
  readonly date: string;
  /** Where the money went; one part for an entry that is not split. */
  readonly parts: readonly PlannedCashPart[];
  /** The Grund and the VAT code every part shares, else null. */
  readonly reason: CashReason | null;
  readonly vatCode: string | null;
  readonly party: string | null;
  readonly purpose: string | null;
  readonly text: string | null;
  readonly belegFileIds: readonly string[];
  readonly eigenbeleg: boolean;
  readonly costCenterId: string | null;
  readonly warnings: readonly string[];
  readonly negative: { firstDate: string; balanceMinor: number } | null;
}

function optText(v: unknown, field: string, max = 500): { value: string | null } | { refusal: Result } {
  if (v === undefined || v === null) return { value: null };
  if (typeof v !== 'string' || v.length > max) return { refusal: err('invalid_input', { field }) };
  const t = v.trim();
  return { value: t === '' ? null : t };
}

function accountByNumber(ctx: WorkspaceContext, number: string): { id: string; type: string; archived: number } | undefined {
  return ctx.store.db
    .prepare('SELECT id, type, archived FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, number) as { id: string; type: string; archived: number } | undefined;
}

/** The act that settles instead, by account and direction. */
const CONTROL_ACCOUNT_HINT = {
  receivable: {
    in: 'a customer who pays an invoice in cash: record_payment on the invoice, into the Kasse',
    out: 'money back to a customer: settle their credit note from the Kasse',
  },
  payable: {
    in: 'money back from a supplier: refund_vendor_credit on their credit note, into the Kasse',
    out: 'a supplier paid in cash: pay the bill from the Kasse',
  },
} as const;

/** What a cash entry, or one part of it, says about where the money went. */
interface LegSaid {
  readonly reasonId?: unknown;
  readonly counterAccountId?: unknown;
  readonly vatCode?: unknown;
}

interface LegWorld {
  readonly register: CashRegister;
  readonly direction: CashDirection;
  readonly amountMinor: number;
  readonly date: string;
  readonly only: 'identity' | undefined;
}

type ResolvedLeg = Pick<PlannedCashPart, 'reason' | 'counter' | 'vatCode' | 'control'>;

/** The Grund, the counter account and the VAT code of the entry or of one part. `at` names the field in a refusal. */
function resolveLeg(ctx: WorkspaceContext, say: LegSaid, w: LegWorld, at: (field: string) => string): ResolvedLeg | Result {
  const { register, direction, date, only } = w;
  // The Grund, or a counter account named directly.
  let reason: CashReason | null = null;
  if (say.reasonId !== undefined && say.reasonId !== null && say.reasonId !== '') {
    if (typeof say.reasonId !== 'string') return err('invalid_input', { field: at('reasonId') });
    const found = findReason(ctx, say.reasonId);
    if (found === undefined) return err('reason_not_found', { reasonId: say.reasonId });
    if (found.archived) return err('reason_archived', { reasonId: say.reasonId });
    if (found.direction !== direction) return err('reason_direction_mismatch', { reasonId: found.code, reasonDirection: found.direction, direction });
    reason = found;
  }
  let counter: PlannedCashPart['counter'];
  if (typeof say.counterAccountId === 'string' && say.counterAccountId !== '') {
    const row = ctx.store.db
      .prepare('SELECT id, number, archived FROM account WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, say.counterAccountId) as { id: string; number: string; archived: number } | undefined;
    if (row === undefined || row.archived === 1) return err('needs_account', { field: at('counterAccountId'), reason: 'unusable' });
    counter = { id: row.id, number: row.number };
  } else if (reason !== null) {
    let number: string | null = reason.counterAccountNumber;
    if (reason.kind === 'private') number = privateAccountNumber(ctx).number;
    if (reason.kind === 'transit' && getSetting<boolean>(ctx, 'cash.deposit_via_transit')) {
      number = getSetting<string>(ctx, 'cash.transit_account').trim();
      const acc = accountByNumber(ctx, number);
      if (acc === undefined) {
        counter = { id: null, number, create: { name: 'Geldtransfer', type: 'asset' } };
      } else {
        if (acc.type !== 'asset') return err('account_type_mismatch', { number, expected: 'asset', actual: acc.type });
        if (acc.archived === 1) return err('needs_account', { number, reason: 'archived' });
        counter = { id: acc.id, number };
      }
      number = null;
    }
    if (number !== null) {
      const acc = accountByNumber(ctx, number);
      if (acc === undefined || acc.archived === 1) return err('needs_account', { role: `cash_reason:${reason.code}`, number, reason: acc === undefined ? 'missing' : 'archived' });
      if (reason.kind === 'private' && acc.type !== 'equity') return err('account_type_mismatch', { number, expected: 'equity', actual: acc.type });
      counter = { id: acc.id, number };
    }
  } else {
    return err('invalid_input', { field: at('reasonId'), expected: 'a Grund (reasonId) or a counter account (counterAccountId)' });
  }
  if (counter!.id === register.ledgerAccountId) return err('invalid_input', { field: at('counterAccountId'), reason: 'the Kasse itself' });

  // The open invoices and bills stand on these two accounts by document: cash booked straight onto one settles none.
  const controlRule = only === 'identity' ? 'off' : getSetting<string>(ctx, 'cash.control_accounts');
  const control = controlRule === 'off' || counter!.id === null ? null : controlAccountRoleOf(ctx, counter!.id);
  if (control !== null && controlRule === 'refuse') {
    return err('control_account', {
      field: say.counterAccountId === undefined || say.counterAccountId === null || say.counterAccountId === '' ? at('reasonId') : at('counterAccountId'),
      number: counter!.number,
      role: control,
      setting: 'cash.control_accounts',
      hint: CONTROL_ACCOUNT_HINT[control][direction],
    });
  }

  // The VAT code: the call's, else the Grund's. `none` books without VAT. A Grund's code applies only while the book
  // keeps VAT on the entry's date (a VAT method other than `none`): a shop outside the VAT charges and claims none
  // (MWSTG Art. 10) and has no tax codes, so its seeded Gründe book gross. Statutory, never a setting (04 §3).
  let vatCode: string | null = reason !== null && reason.vatCode !== null && methodOn(ctx, date).method !== 'none' ? reason.vatCode : null;
  if (say.vatCode !== undefined && say.vatCode !== null) {
    if (typeof say.vatCode !== 'string') return err('invalid_input', { field: at('vatCode') });
    vatCode = say.vatCode === 'none' || say.vatCode === '' ? null : say.vatCode;
  }
  if (vatCode !== null) {
    const kind = taxCodeKind(ctx, vatCode);
    if (kind === undefined) return err('unknown_tax_code', { vatCode });
    if (!vatFitsDirection(kind, direction)) return err('vat_code_direction_mismatch', { vatCode, kind, direction });
  }
  return { reason, counter: counter!, vatCode, control };
}

/** The most parts one slip is split into. */
const MAX_PARTS = 50;

const said = (v: unknown): boolean => v !== undefined && v !== null && v !== '';

/**
 * kasse-2: the parts of one slip (two VAT rates, two Gründe), each its own gross amount. A part takes the entry's Grund,
 * account and VAT code where it names none itself, and none of them where it names a Grund; the parts add up to the slip's total, or nothing is booked. Without
 * `parts` the whole entry is the one part.
 */
function planParts(ctx: WorkspaceContext, input: BookCashEntryInput, w: LegWorld): PlannedCashPart[] | Result {
  if (input.parts === undefined || input.parts === null) {
    const leg = resolveLeg(ctx, input, w, (f) => f);
    return 'ok' in leg ? leg : [{ ...leg, amountMinor: w.amountMinor, text: null, costCenterId: undefined }];
  }
  if (!Array.isArray(input.parts) || input.parts.length === 0 || input.parts.length > MAX_PARTS) {
    return err('invalid_input', { field: 'parts', expected: `1 to ${MAX_PARTS} parts` });
  }
  const out: PlannedCashPart[] = [];
  let sum = 0;
  for (const [i, raw] of (input.parts as unknown[]).entries()) {
    const at = (f: string): string => `parts[${i}].${f}`;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return err('invalid_input', { field: `parts[${i}]` });
    const p = raw as CashPartInput;
    if (typeof p.amountMinor !== 'number' || !Number.isSafeInteger(p.amountMinor) || p.amountMinor <= 0) {
      return err('invalid_input', { field: at('amountMinor'), expected: 'a positive integer in Rappen (take a discount off the part it belongs to)' });
    }
    // As in a plain call: a Grund brings its account and its VAT code, so a part with its own Grund takes nothing of the
    // entry's; an account alone changes only where the part books, and the entry's Grund and VAT code stay.
    const ownReason = said(p.reasonId);
    const leg = resolveLeg(
      ctx,
      {
        reasonId: ownReason ? p.reasonId : input.reasonId,
        counterAccountId: said(p.counterAccountId) ? p.counterAccountId : ownReason ? undefined : input.counterAccountId,
        vatCode: p.vatCode !== undefined && p.vatCode !== null ? p.vatCode : ownReason ? undefined : input.vatCode,
      },
      w,
      at,
    );
    if ('ok' in leg) return leg;
    const text = optText(p.text, at('text'), 500);
    if ('refusal' in text) return text.refusal;
    if (said(p.costCenterId) && typeof p.costCenterId !== 'string') return err('invalid_input', { field: at('costCenterId') });
    out.push({ ...leg, amountMinor: p.amountMinor, text: text.value, costCenterId: p.costCenterId === undefined ? undefined : said(p.costCenterId) ? (p.costCenterId as string) : null });
    sum += p.amountMinor;
  }
  if (sum !== w.amountMinor) {
    return err('parts_do_not_add_up', { field: 'parts', amountMinor: w.amountMinor, partsMinor: sum, differenceMinor: w.amountMinor - sum });
  }
  return out;
}

/**
 * Check and resolve a cash entry WITHOUT writing (the preview and the import read it too). The implicit Kasse
 * and the seeded reasons are answered, not stored; `bookCashEntry` stores them inside its write. `identity` stops
 * before what the book asks of a new entry (settings, balance): enough to say which standing entry a row repeats.
 */
export function planCashEntry(ctx: WorkspaceContext, input: BookCashEntryInput, only?: 'identity'): PlannedCashEntry | Result {
  const regOrErr = resolveRegister(ctx, input.registerId);
  if (isRegisterRejection(regOrErr)) return regOrErr;
  const register = regOrErr;
  if (register.archived) return err('register_archived', { registerId: register.id });
  if (input.direction !== 'in' && input.direction !== 'out') return err('invalid_input', { field: 'direction', expected: ['in', 'out'] });
  const direction = input.direction;
  if (typeof input.amountMinor !== 'number' || !Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
    return err('invalid_input', { field: 'amountMinor', expected: 'a positive integer in Rappen' });
  }
  const amountMinor = input.amountMinor;
  if (typeof input.date !== 'string' || !ISO_DATE.test(input.date) || Number.isNaN(Date.parse(`${input.date}T00:00:00Z`))) {
    return err('invalid_input', { field: 'date' });
  }
  const date = input.date;

  const parts = planParts(ctx, input, { register, direction, amountMinor, date, only });
  if ('ok' in parts) return parts;
  const first = parts[0] as PlannedCashPart;
  const reason = parts.every((p) => p.reason?.code === first.reason?.code) ? first.reason : null;
  const vatCode = parts.every((p) => p.vatCode === first.vatCode) ? first.vatCode : null;

  const party = optText(input.party, 'party', 200);
  if ('refusal' in party) return party.refusal;
  const purpose = optText(input.purpose, 'purpose', 200);
  if ('refusal' in purpose) return purpose.refusal;
  const text = optText(input.text, 'text', 500);
  if ('refusal' in text) return text.refusal;
  let costCenterId: string | null = null;
  if (input.costCenterId !== undefined && input.costCenterId !== null && input.costCenterId !== '') {
    if (typeof input.costCenterId !== 'string') return err('invalid_input', { field: 'costCenterId' });
    costCenterId = input.costCenterId;
  } else if (input.costCenterId === undefined && register.costCenterId !== null && getSetting<string>(ctx, 'cash.register_cc_default') === 'on') {
    // D285 wo-register-cc (F5): an entry with no cost centre of its own takes its Kasse's, when the book says so.
    // An explicit null (or '') still books none: the person chose no cost centre.
    costCenterId = register.costCenterId;
  }

  // The Belege: stored files of this workspace (§H-TENANT: another tenant's id is `file_not_found`).
  const belegFileIds: string[] = [];
  if (input.belegFileIds !== undefined && input.belegFileIds !== null) {
    if (!Array.isArray(input.belegFileIds) || input.belegFileIds.length > 20) return err('invalid_input', { field: 'belegFileIds' });
    for (const id of input.belegFileIds) {
      if (typeof id !== 'string' || id === '') return err('invalid_input', { field: 'belegFileIds' });
      const f = ctx.store.db.prepare('SELECT 1 FROM stored_file WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id);
      if (f === undefined) return err('file_not_found', { fileId: id });
      if (!belegFileIds.includes(id)) belegFileIds.push(id);
    }
  }

  if (only === 'identity') {
    return { register, direction, amountMinor, date, parts, reason, vatCode, party: party.value, purpose: purpose.value, text: text.value, belegFileIds, eigenbeleg: false, costCenterId, warnings: [], negative: null };
  }

  const warnings: string[] = [];
  if (parts.some((p) => p.control !== null)) warnings.push('cash_control_account');
  // Cash changes hands on a day that has come: a later one is a typing error, as the count says (`day_in_future`).
  const futureRule = getSetting<string>(ctx, 'cash.future_entry');
  // The calendar day, not the business day: after midnight and before `cash.day_ends_at` today has begun.
  const today = calendarDayOf(ctx.clock.now());
  if (futureRule !== 'off' && date > today) {
    if (futureRule === 'refuse') return err('day_in_future', { field: 'date', day: date, today, setting: 'cash.future_entry' });
    warnings.push('cash_future_date');
  }
  // ka-book-party: from whom or to whom; an expense also what for.
  const partyRule = getSetting<string>(ctx, 'cash.require_party');
  if (partyRule !== 'off') {
    const missing: string[] = [];
    if (party.value === null) missing.push('party');
    if (direction === 'out' && purpose.value === null && text.value === null && parts.some((p) => p.reason === null && p.text === null)) missing.push('purpose');
    if (missing.length > 0) {
      if (partyRule === 'refuse') return err('needs_party', { missing, setting: 'cash.require_party' });
      for (const m of missing) warnings.push(m === 'party' ? 'cash_party_missing' : 'cash_purpose_missing');
    }
  }
  // ka-book-no-beleg: without a Beleg the entry needs a text saying why, and is marked Eigenbeleg.
  let eigenbeleg = false;
  if (belegFileIds.length === 0 && getSetting<boolean>(ctx, 'cash.require_beleg')) {
    if (text.value === null) return err('needs_eigenbeleg_text', { field: 'text', setting: 'cash.require_beleg' });
    eigenbeleg = true;
  }
  // ka-book-negative: the Kasse never closes a day below zero, the entry's day or any later one.
  let negative: PlannedCashEntry['negative'] = null;
  const negRule = getSetting<string>(ctx, 'cash.negative_balance');
  if (negRule !== 'off' && direction === 'out') {
    const check = wouldGoNegative(ctx, register, date, -amountMinor);
    if (check.negative && check.firstDate !== null && check.balanceMinor !== null) {
      if (negRule === 'refuse') {
        return err('cash_would_go_negative', { date: check.firstDate, balanceMinor: check.balanceMinor, setting: 'cash.negative_balance' });
      }
      negative = { firstDate: check.firstDate, balanceMinor: check.balanceMinor };
      warnings.push('cash_negative');
    }
  }

  return {
    register,
    direction,
    amountMinor,
    date,
    parts,
    reason,
    vatCode,
    party: party.value,
    purpose: purpose.value,
    text: text.value,
    belegFileIds,
    eigenbeleg,
    costCenterId,
    warnings,
    negative,
  };
}

/** Whether a plan came back as a rejection. */
export function isPlanRejection(v: PlannedCashEntry | Result): v is Result {
  return 'ok' in v;
}

/**
 * The journal lines of a planned entry, on the stored register and the resolved counter accounts. Each part's VAT is worked
 * out on its own gross, once; the Kasse is one line over the whole slip.
 */
function linesOf(ctx: WorkspaceContext, plan: PlannedCashEntry, kasseId: string, counterIds: readonly string[]): LineInput[] {
  const own: LineInput[] = [];
  const kasseSide = plan.direction === 'in' ? 'debit' : 'credit';
  plan.parts.forEach((p, i) => {
    const account = counterIds[i] as string;
    const cc = p.costCenterId === undefined ? plan.costCenterId : p.costCenterId;
    if (p.vatCode === null) {
      own.push({ account, [plan.direction === 'in' ? 'credit' : 'debit']: p.amountMinor, ...(cc !== null ? { costCenter: cc } : {}) } as LineInput);
      return;
    }
    const vat = {
      revenueOrExpenseAccount: account,
      amountMinor: p.amountMinor,
      amountIsGross: true,
      taxCode: p.vatCode,
      direction: plan.direction === 'in' ? 'output' : 'input',
      supplyDate: plan.date,
      ...(cc !== null ? { costCenterId: cc } : {}),
    } as const;
    if (plan.parts.length === 1) {
      own.push(...(buildVatLines(ctx, { ...vat, counterAccount: kasseId }) as unknown as LineInput[]));
      return;
    }
    const built = buildVatLineParts(ctx, vat);
    // What the part takes from the Kasse is what the slip says, whatever the code's kind.
    if (built.counter.side !== kasseSide || built.counter.amountMinor !== p.amountMinor) throw new Error(`part_amount_changed: ${p.vatCode}`);
    own.push(...(built.own as unknown as LineInput[]));
  });
  if (plan.parts.length === 1 && plan.parts[0]?.vatCode !== null) return own;
  const kasse = { account: kasseId, [kasseSide]: plan.amountMinor } as LineInput;
  return plan.direction === 'in' ? [kasse, ...own] : [...own, kasse];
}

export interface CashEntryView {
  readonly id: string;
  readonly entryId: string;
  readonly registerId: string;
  readonly direction: CashDirection;
  readonly amountMinor: number;
  readonly date: string;
  readonly reasonCode: string | null;
  /** The counter account; of a split entry the first part's. */
  readonly counterAccountId: string;
  readonly vatCode: string | null;
  /** The parts of a split slip, else empty. */
  readonly parts: readonly { amountMinor: number; reasonCode: string | null; counterAccountId: string; vatCode: string | null; text: string | null }[];
  readonly party: string | null;
  readonly purpose: string | null;
  readonly text: string | null;
  readonly belegFileIds: readonly string[];
  readonly eigenbeleg: boolean;
  readonly cashNumber: string | null;
}

/**
 * Store and post a planned entry (inside the caller's memoised write). `scope` and `key` are the inner posting's:
 * `book_cash_entry_internal` with the verb's own key, or `import_cash_book_internal` with a per-row key.
 */
export function writePlannedEntry(ctx: WorkspaceContext, plan: PlannedCashEntry, key: string, scope: InternalPostScope): Result {
  const reg = ensureRegister(ctx, plan.register.implicit ? undefined : plan.register.id);
  if (isRegisterRejection(reg)) return reg;
  if (plan.parts.some((p) => p.reason !== null && !p.reason.stored)) ensureSeededReasons(ctx);
  const reasonIdOf = (reason: CashReason | null): string | null => (reason === null ? null : (findReason(ctx, reason.code)?.id ?? null));
  const counterIds: string[] = [];
  for (const { counter } of plan.parts) {
    if (counter.id !== null) {
      counterIds.push(counter.id);
      continue;
    }
    const created = ensureCashAccount(ctx, counter.number, counter.create?.name ?? 'Geldtransfer', counter.create?.type ?? 'asset');
    if (isAccountRejection(created)) return created;
    counterIds.push(created.id);
  }
  const split = plan.parts.length > 1;
  const counterId = counterIds[0] as string;
  let lines: LineInput[];
  try {
    lines = linesOf(ctx, plan, reg.ledgerAccountId, counterIds);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (message.startsWith('missing_vat_account:')) return err('needs_account', { role: 'vatAccount', number: message.split(': ')[1] ?? null, reason: 'missing' });
    return err('vat_build_failed', { reason: message });
  }
  const description = plan.text ?? [...new Set(plan.parts.map((p) => p.reason?.name)), plan.party].filter((s) => s !== undefined && s !== null).join(', ');
  const base = (ctx.store.db.prepare('SELECT base_currency FROM workspace WHERE id = ?').get(ctx.workspaceId) as { base_currency: string } | undefined)?.base_currency ?? 'CHF';
  const posted = postEventInternalChecked(
    ctx, 'cash entry booked',
    {
      date: plan.date,
      description: description === '' ? 'Kassenbuchung' : description,
      lines,
      source: 'manual',
      idempotencyKey: key,
      ...(reg.currency !== base ? { currency: reg.currency } : {}),
    },
    scope,
  );
  if (!posted.ok) return posted;
  let cashNumber: number | null = null;
  if (getSetting<boolean>(ctx, 'ledger.belegnummer_cash_series')) {
    const row = ctx.store.db
      .prepare('SELECT COALESCE(MAX(cash_number), 0) AS n FROM cash_book_entry WHERE workspace_id = ? AND register_id = ?')
      .get(ctx.workspaceId, reg.id) as { n: number };
    cashNumber = row.n + 1;
  }
  const id = ctx.ids.next('cashent');
  ctx.store.db
    .prepare(
      `INSERT INTO cash_book_entry (id, workspace_id, register_id, entry_id, direction, amount_minor, date, reason_id,
                                    counter_account_id, vat_code, party, purpose, text, beleg_file_ids, eigenbeleg,
                                    cash_number, idempotency_key, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      ctx.workspaceId,
      reg.id,
      posted.entryId,
      plan.direction,
      plan.amountMinor,
      plan.date,
      reasonIdOf(plan.reason),
      counterId,
      plan.vatCode,
      plan.party,
      plan.purpose,
      plan.text,
      JSON.stringify(plan.belegFileIds),
      plan.eigenbeleg ? 1 : 0,
      cashNumber,
      key,
      ctx.clock.now(),
      ctx.actor,
    );
  if (split) {
    const insert = ctx.store.db.prepare(
      `INSERT INTO cash_book_entry_part (id, workspace_id, cash_entry_id, seq, amount_minor, reason_id, counter_account_id, vat_code, text)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    plan.parts.forEach((p, i) => insert.run(ctx.ids.next('cashpart'), ctx.workspaceId, id, i + 1, p.amountMinor, reasonIdOf(p.reason), counterIds[i] as string, p.vatCode, p.text));
  }
  const entry: CashEntryView = {
    id,
    entryId: posted.entryId,
    registerId: reg.id,
    direction: plan.direction,
    amountMinor: plan.amountMinor,
    date: plan.date,
    reasonCode: plan.reason?.code ?? null,
    counterAccountId: counterId,
    vatCode: plan.vatCode,
    parts: split
      ? plan.parts.map((p, i) => ({ amountMinor: p.amountMinor, reasonCode: p.reason?.code ?? null, counterAccountId: counterIds[i] as string, vatCode: p.vatCode, text: p.text }))
      : [],
    party: plan.party,
    purpose: plan.purpose,
    text: plan.text,
    belegFileIds: plan.belegFileIds,
    eigenbeleg: plan.eigenbeleg,
    cashNumber: cashNumber === null ? null : `K${cashNumber}`,
  };
  return ok({ entry, entryId: posted.entryId, warnings: plan.warnings, negative: plan.negative });
}

/** book_cash_entry: check, then post one entry and its sidecar row, memoised on `idempotencyKey`. */
export function bookCashEntry(outer: WorkspaceContext, input: BookCashEntryInput): Result {
  // D243 R06 ka-multi-right: the in-engine `post` assert is answered by the cash right the boundary checked.
  const ctx = withCashRight(outer, 'cash.enter');
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey === '') return err('invalid_input', { field: 'idempotencyKey' });
  const key = input.idempotencyKey;
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'book_cash_entry');
  if (replayed !== undefined) return replayed;
  const plan = planCashEntry(ctx, input);
  if (isPlanRejection(plan)) return plan;
  // A24 US-A24.84 (SR-B): a refusal met inside the memo (the inner posting's `period_locked`, a register or
  // account the plan could not make) is THROWN inside it and answered outside it, so the memo never stores it
  // and the register and cash account written before the post roll back with it. Thrown here, in this verb's own
  // compute, and not in `writePlannedEntry`: the cash book import keeps reporting a row it cannot book (D278).
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'book_cash_entry', () => {
      const written = writePlannedEntry(ctx, plan, key, 'book_cash_entry_internal');
      if (!written.ok) throw new CashEntryAbort(written);
      return written;
    });
  } catch (e) {
    if (e instanceof CashEntryAbort) return e.result;
    throw e;
  }
}

/** `bookCashEntry`'s own abort: carries the refusal out of its memo (US-A24.84). Caught only by `bookCashEntry`. */
class CashEntryAbort extends Error {
  constructor(readonly result: Result) {
    super('cash_entry_refused');
  }
}
