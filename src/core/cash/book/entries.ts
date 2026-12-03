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
import { buildVatLines } from '../../vat/applyVat.js';
import { methodOn } from '../../vat/saldoGenerations.js';
import { postEntryInternalChecked } from '../../ledger/innerPosting.js';
import type { InternalPostScope, LineInput } from '../../ledger/postEntry.js';
import { ensureRegister, isRegisterRejection, resolveRegister } from '../registers.js';
import type { CashRegister } from '../registers.js';
import { ensureCashAccount, isAccountRejection } from '../accounts.js';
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
  idempotencyKey?: unknown;
}

/** Everything checked and resolved, before any write. */
export interface PlannedCashEntry {
  readonly register: CashRegister;
  readonly direction: CashDirection;
  readonly amountMinor: number;
  readonly date: string;
  readonly reason: CashReason | null;
  readonly counter: { readonly id: string | null; readonly number: string; readonly create?: { name: string; type: 'asset' } };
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

/**
 * Check and resolve a cash entry WITHOUT writing (the preview and the import read it too). The implicit Kasse
 * and the seeded reasons are answered, not stored; `bookCashEntry` stores them inside its write.
 */
export function planCashEntry(ctx: WorkspaceContext, input: BookCashEntryInput): PlannedCashEntry | Result {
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

  // The Grund, or a counter account named directly.
  let reason: CashReason | null = null;
  if (input.reasonId !== undefined && input.reasonId !== null && input.reasonId !== '') {
    if (typeof input.reasonId !== 'string') return err('invalid_input', { field: 'reasonId' });
    const found = findReason(ctx, input.reasonId);
    if (found === undefined) return err('reason_not_found', { reasonId: input.reasonId });
    if (found.archived) return err('reason_archived', { reasonId: input.reasonId });
    if (found.direction !== direction) return err('reason_direction_mismatch', { reasonId: found.code, reasonDirection: found.direction, direction });
    reason = found;
  }
  let counter: PlannedCashEntry['counter'];
  if (typeof input.counterAccountId === 'string' && input.counterAccountId !== '') {
    const row = ctx.store.db
      .prepare('SELECT id, number, archived FROM account WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, input.counterAccountId) as { id: string; number: string; archived: number } | undefined;
    if (row === undefined || row.archived === 1) return err('needs_account', { field: 'counterAccountId', reason: 'unusable' });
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
    return err('invalid_input', { field: 'reasonId', expected: 'a Grund (reasonId) or a counter account (counterAccountId)' });
  }
  if (counter!.id === register.ledgerAccountId) return err('invalid_input', { field: 'counterAccountId', reason: 'the Kasse itself' });

  // The VAT code: the call's, else the Grund's. `none` books without VAT. A Grund's code applies only while the book
  // keeps VAT on the entry's date (a VAT method other than `none`): a shop outside the VAT charges and claims none
  // (MWSTG Art. 10) and has no tax codes, so its seeded Gründe book gross. Statutory, never a setting (04 §3).
  let vatCode: string | null = reason !== null && reason.vatCode !== null && methodOn(ctx, date).method !== 'none' ? reason.vatCode : null;
  if (input.vatCode !== undefined && input.vatCode !== null) {
    if (typeof input.vatCode !== 'string') return err('invalid_input', { field: 'vatCode' });
    vatCode = input.vatCode === 'none' || input.vatCode === '' ? null : input.vatCode;
  }
  if (vatCode !== null) {
    const kind = taxCodeKind(ctx, vatCode);
    if (kind === undefined) return err('unknown_tax_code', { vatCode });
    if (!vatFitsDirection(kind, direction)) return err('vat_code_direction_mismatch', { vatCode, kind, direction });
  }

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

  const warnings: string[] = [];
  // ka-book-party: from whom or to whom; an expense also what for.
  const partyRule = getSetting<string>(ctx, 'cash.require_party');
  if (partyRule !== 'off') {
    const missing: string[] = [];
    if (party.value === null) missing.push('party');
    if (direction === 'out' && purpose.value === null && text.value === null && reason === null) missing.push('purpose');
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
    reason,
    counter: counter!,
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

/** The journal lines of a planned entry, on the stored register and the resolved counter account. */
function linesOf(ctx: WorkspaceContext, plan: PlannedCashEntry, kasseId: string, counterId: string): LineInput[] {
  const cc = plan.costCenterId !== null ? { costCenter: plan.costCenterId } : {};
  if (plan.vatCode !== null) {
    return buildVatLines(ctx, {
      counterAccount: kasseId,
      revenueOrExpenseAccount: counterId,
      amountMinor: plan.amountMinor,
      amountIsGross: true,
      taxCode: plan.vatCode,
      direction: plan.direction === 'in' ? 'output' : 'input',
      supplyDate: plan.date,
      ...(plan.costCenterId !== null ? { costCenterId: plan.costCenterId } : {}),
    }) as unknown as LineInput[];
  }
  return plan.direction === 'in'
    ? [{ account: kasseId, debit: plan.amountMinor }, { account: counterId, credit: plan.amountMinor, ...cc }]
    : [{ account: counterId, debit: plan.amountMinor, ...cc }, { account: kasseId, credit: plan.amountMinor }];
}

export interface CashEntryView {
  readonly id: string;
  readonly entryId: string;
  readonly registerId: string;
  readonly direction: CashDirection;
  readonly amountMinor: number;
  readonly date: string;
  readonly reasonCode: string | null;
  readonly counterAccountId: string;
  readonly vatCode: string | null;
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
  if (plan.reason !== null && !plan.reason.stored) ensureSeededReasons(ctx);
  const reasonRow = plan.reason === null ? undefined : findReason(ctx, plan.reason.code);
  let counterId = plan.counter.id;
  if (counterId === null) {
    const created = ensureCashAccount(ctx, plan.counter.number, plan.counter.create?.name ?? 'Geldtransfer', plan.counter.create?.type ?? 'asset');
    if (isAccountRejection(created)) return created;
    counterId = created.id;
  }
  let lines: LineInput[];
  try {
    lines = linesOf(ctx, plan, reg.ledgerAccountId, counterId);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (message.startsWith('missing_vat_account:')) return err('needs_account', { role: 'vatAccount', number: message.split(': ')[1] ?? null, reason: 'missing' });
    return err('vat_build_failed', { reason: message });
  }
  const description = plan.text ?? [plan.reason?.name, plan.party].filter((s) => s !== undefined && s !== null).join(', ');
  const base = (ctx.store.db.prepare('SELECT base_currency FROM workspace WHERE id = ?').get(ctx.workspaceId) as { base_currency: string } | undefined)?.base_currency ?? 'CHF';
  const posted = postEntryInternalChecked(
    ctx,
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
      reasonRow?.id ?? null,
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
  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'book_cash_entry', () => writePlannedEntry(ctx, plan, key, 'book_cash_entry_internal'));
}
