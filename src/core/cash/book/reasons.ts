/**
 * D243 R01 ka-book-reasons: the Gründe of the Kassenbuch. A Grund names a direction (Einnahme or Ausgabe), the
 * counter account and the VAT code an entry takes, so the one-line form needs only an amount and a Grund.
 *
 * The seeded list (`cash.reasons=seeded`) is ANSWERED on a read until the workspace stores a reason, and STORED
 * by the first write that needs one (the implicit-Kasse shape: a read never writes). A reason is addressed by its
 * `code` (stable before and after it is stored) or its stored id. `private` reasons take their account from the
 * legal form (`cash.private_account.<legal form>`, ka-use-private); `transit` (Bareinzahlung Bank) books on the
 * transit account when `cash.deposit_via_transit` is on (ka-use-transit). §H-TENANT on every query.
 */
import { FORMS_WITHOUT_OWNER } from '../../setup/enums.js';
import type { WorkspaceContext } from '../../context.js';
import { ok, err } from '../../result.js';
import type { Result } from '../../result.js';
import { getSetting } from '../../settings/settings.js';
import { NATURAL_IN_KINDS } from '../../vat/applyVat.js';

export type CashDirection = 'in' | 'out';
export type CashReasonKind = 'normal' | 'private' | 'transit' | 'private_goods';

export interface CashReason {
  readonly id: string | null;
  readonly code: string;
  readonly name: string;
  readonly direction: CashDirection;
  readonly kind: CashReasonKind;
  readonly counterAccountNumber: string | null;
  readonly vatCode: string | null;
  readonly archived: boolean;
  readonly stored: boolean;
}

interface SeedReason {
  code: string;
  name: string;
  direction: CashDirection;
  kind: CashReasonKind;
  counter: string | null;
  vat: string | null;
}

/**
 * The seeded Gründe, on KMU seed accounts (`kmuSeed.ts`) and the default tax codes (`vat/enums.ts`). Porto books
 * without VAT (letter post is excluded from the tax, MWSTG Art. 21 Abs. 2 Ziff. 1); every other default is the
 * ordinary case and editable.
 */
export const SEED_REASONS: readonly SeedReason[] = [
  { code: 'bareinnahme_verkauf', name: 'Bareinnahme Verkauf', direction: 'in', kind: 'normal', counter: '3200', vat: 'UST81' },
  { code: 'bankbezug', name: 'Bargeldbezug Bank', direction: 'in', kind: 'normal', counter: '1020', vat: null },
  { code: 'privateinlage', name: 'Privateinlage', direction: 'in', kind: 'private', counter: null, vat: null },
  { code: 'wareneinkauf', name: 'Wareneinkauf', direction: 'out', kind: 'normal', counter: '4200', vat: 'VST-M' },
  { code: 'office_supplies', name: 'Büromaterial', direction: 'out', kind: 'normal', counter: '6500', vat: 'VST-I' },
  { code: 'porto', name: 'Porto', direction: 'out', kind: 'normal', counter: '6500', vat: null },
  { code: 'uebriger_aufwand', name: 'Übriger Aufwand', direction: 'out', kind: 'normal', counter: '6700', vat: 'VST-I' },
  { code: 'bareinzahlung_bank', name: 'Bareinzahlung Bank', direction: 'out', kind: 'transit', counter: '1020', vat: null },
  { code: 'privatbezug', name: 'Privatbezug', direction: 'out', kind: 'private', counter: null, vat: null },
];

interface ReasonRow {
  id: string;
  code: string;
  name: string;
  direction: CashDirection;
  kind: CashReasonKind;
  counter_account_number: string | null;
  vat_code: string | null;
  archived: number;
}

function fromRow(r: ReasonRow): CashReason {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    direction: r.direction,
    kind: r.kind,
    counterAccountNumber: r.counter_account_number,
    vatCode: r.vat_code,
    archived: r.archived === 1,
    stored: true,
  };
}

function storedReasons(ctx: WorkspaceContext): CashReason[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT id, code, name, direction, kind, counter_account_number, vat_code, archived
         FROM cash_reason WHERE workspace_id = ? ORDER BY direction, name, id`,
    )
    .all(ctx.workspaceId) as ReasonRow[];
  return rows.map(fromRow);
}

/** Every Grund: the stored ones, or the seeded list while none is stored. A read: never writes. */
export function listReasons(ctx: WorkspaceContext, opts: { includeArchived?: boolean } = {}): CashReason[] {
  const stored = storedReasons(ctx);
  const all =
    stored.length > 0
      ? stored
      : SEED_REASONS.map((s) => ({
          id: null,
          code: s.code,
          name: s.name,
          direction: s.direction,
          kind: s.kind,
          counterAccountNumber: s.counter,
          vatCode: s.vat,
          archived: false,
          stored: false,
        }));
  return opts.includeArchived === true ? all : all.filter((r) => !r.archived);
}

/** Store the seeded list once (inside the caller's write). Idempotent: a stored list is left as it is. */
export function ensureSeededReasons(ctx: WorkspaceContext): void {
  const any = ctx.store.db.prepare('SELECT 1 FROM cash_reason WHERE workspace_id = ? LIMIT 1').get(ctx.workspaceId);
  if (any !== undefined) return;
  const now = ctx.clock.now();
  const insert = ctx.store.db.prepare(
    `INSERT INTO cash_reason (id, workspace_id, code, name, direction, kind, counter_account_number, vat_code, archived,
                              created_at, created_by, updated_at, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
  );
  for (const s of SEED_REASONS) {
    insert.run(ctx.ids.next('cashrsn'), ctx.workspaceId, s.code, s.name, s.direction, s.kind, s.counter, s.vat, now, ctx.actor, now, ctx.actor);
  }
}

/** One Grund by code or stored id, read-only (seeds answered too). `reason_not_found` for another tenant's id. */
export function findReason(ctx: WorkspaceContext, ref: string): CashReason | undefined {
  return listReasons(ctx, { includeArchived: true }).find((r) => r.code === ref || (r.id !== null && r.id === ref));
}

/** The tax code's kind, or undefined for an unknown or inactive code. */
export function taxCodeKind(ctx: WorkspaceContext, code: string): string | undefined {
  const row = ctx.store.db
    .prepare('SELECT kind FROM tax_code WHERE workspace_id = ? AND code = ? AND active = 1')
    .get(ctx.workspaceId, code) as { kind: string } | undefined;
  return row?.kind;
}

/**
 * ka-book-reasons: the VAT code fits the direction. An income takes a sales-side code (output, zero-rated,
 * exempt); an expense takes an ordinary input code. Bezugsteuer and Einfuhrsteuer are no cash-book case.
 */
export function vatFitsDirection(kind: string, direction: CashDirection): boolean {
  return direction === 'in' ? NATURAL_IN_KINDS.has(kind) : kind === 'input';
}

/** The account number a `private` Grund books on, from the workspace's legal form (ka-use-private). */
export function privateAccountNumber(ctx: WorkspaceContext): { number: string; legalForm: string } {
  const row = ctx.store.db.prepare('SELECT legal_form FROM workspace WHERE id = ?').get(ctx.workspaceId) as
    | { legal_form: string | null }
    | undefined;
  const form = row?.legal_form ?? null;
  // A Genossenschaft, a Verein and a Stiftung have no owner, so their one setting starts empty and the Grund asks for it.
  const key = form !== null && FORMS_WITHOUT_OWNER.has(form) ? 'without_owner' : form === 'gmbh' || form === 'ag' ? form : 'einzelfirma';
  return { number: getSetting<string>(ctx, `cash.private_account.${key}`).trim(), legalForm: form ?? 'einzelfirma' };
}

export interface SetReasonInput {
  idempotencyKey?: unknown;
  code?: unknown;
  name?: unknown;
  direction?: unknown;
  counterAccountNumber?: unknown;
  vatCode?: unknown;
}

const CODE_RE = /^[a-z][a-z0-9_]{1,39}$/;

/** Memoise a configuration write on its key: a replay answers the first result and writes nothing. */
function memoised(ctx: WorkspaceContext, key: unknown, verb: string, run: () => Result): Result {
  if (typeof key !== 'string' || key === '') return err('invalid_input', { field: 'idempotencyKey' });
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, verb);
  if (replayed !== undefined) return replayed;
  return ctx.store.rememberIdempotent(ctx.workspaceId, key, verb, run);
}

/** set_cash_reason: create a Grund, or change one by code (an archived one comes back). Validates everything first. */
export function setReason(ctx: WorkspaceContext, input: SetReasonInput): Result {
  return memoised(ctx, input.idempotencyKey, 'set_cash_reason', () => setReasonOnce(ctx, input));
}

function setReasonOnce(ctx: WorkspaceContext, input: SetReasonInput): Result {
  if (typeof input.code !== 'string' || !CODE_RE.test(input.code)) return err('invalid_input', { field: 'code' });
  if (typeof input.name !== 'string' || input.name.trim() === '' || input.name.length > 80) return err('invalid_input', { field: 'name' });
  if (input.direction !== 'in' && input.direction !== 'out') return err('invalid_input', { field: 'direction' });
  const direction = input.direction;
  let counter: string | null = null;
  if (input.counterAccountNumber !== undefined && input.counterAccountNumber !== null) {
    if (typeof input.counterAccountNumber !== 'string') return err('invalid_input', { field: 'counterAccountNumber' });
    const acc = ctx.store.db
      .prepare('SELECT id, type, archived FROM account WHERE workspace_id = ? AND number = ?')
      .get(ctx.workspaceId, input.counterAccountNumber) as { id: string; type: string; archived: number } | undefined;
    if (acc === undefined || acc.archived === 1) return err('needs_account', { number: input.counterAccountNumber, reason: acc === undefined ? 'missing' : 'archived' });
    counter = input.counterAccountNumber;
  }
  let vat: string | null = null;
  if (input.vatCode !== undefined && input.vatCode !== null && input.vatCode !== 'none') {
    if (typeof input.vatCode !== 'string') return err('invalid_input', { field: 'vatCode' });
    const kind = taxCodeKind(ctx, input.vatCode);
    if (kind === undefined) return err('unknown_tax_code', { vatCode: input.vatCode });
    if (!vatFitsDirection(kind, direction)) return err('vat_code_direction_mismatch', { vatCode: input.vatCode, kind, direction });
    vat = input.vatCode;
  }
  ensureSeededReasons(ctx);
  const now = ctx.clock.now();
  const existing = ctx.store.db
    .prepare('SELECT id, kind FROM cash_reason WHERE workspace_id = ? AND code = ?')
    .get(ctx.workspaceId, input.code) as { id: string; kind: CashReasonKind } | undefined;
  if (existing === undefined) {
    if (counter === null) return err('needs_account', { field: 'counterAccountNumber', reason: 'missing' });
    const id = ctx.ids.next('cashrsn');
    ctx.store.db
      .prepare(
        `INSERT INTO cash_reason (id, workspace_id, code, name, direction, kind, counter_account_number, vat_code, archived,
                                  created_at, created_by, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, 'normal', ?, ?, 0, ?, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, input.code, input.name.trim(), direction, counter, vat, now, ctx.actor, now, ctx.actor);
  } else {
    if (existing.kind !== 'private' && counter === null) return err('needs_account', { field: 'counterAccountNumber', reason: 'missing' });
    ctx.store.db
      .prepare(
        `UPDATE cash_reason SET name = ?, direction = ?, counter_account_number = ?, vat_code = ?, archived = 0, updated_at = ?, updated_by = ?
          WHERE workspace_id = ? AND id = ?`,
      )
      .run(input.name.trim(), direction, existing.kind === 'private' ? null : counter, vat, now, ctx.actor, ctx.workspaceId, existing.id);
  }
  ctx.audit.record({ entityKind: 'cash_reason', entityId: input.code, action: existing === undefined ? 'create' : 'update', actor: ctx.actor, at: now });
  return ok({ reason: findReason(ctx, input.code) });
}

/** archive_cash_reason: the Grund leaves the form; booked entries keep it. */
export function archiveReason(ctx: WorkspaceContext, input: { code?: unknown; idempotencyKey?: unknown }): Result {
  return memoised(ctx, input.idempotencyKey, 'archive_cash_reason', () => archiveReasonOnce(ctx, input));
}

function archiveReasonOnce(ctx: WorkspaceContext, input: { code?: unknown }): Result {
  if (typeof input.code !== 'string' || input.code === '') return err('invalid_input', { field: 'code' });
  if (findReason(ctx, input.code) === undefined) return err('reason_not_found', { code: input.code });
  ensureSeededReasons(ctx);
  const now = ctx.clock.now();
  ctx.store.db
    .prepare('UPDATE cash_reason SET archived = 1, updated_at = ?, updated_by = ? WHERE workspace_id = ? AND (code = ? OR id = ?)')
    .run(now, ctx.actor, ctx.workspaceId, input.code, input.code);
  ctx.audit.record({ entityKind: 'cash_reason', entityId: input.code, action: 'archive', actor: ctx.actor, at: now });
  return ok({ reason: findReason(ctx, input.code) });
}
