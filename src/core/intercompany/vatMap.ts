/**
 * A46 K2 (US-A46.91): the receiver's map from a sender's VAT code to its own input-VAT code, `ic_vat_map`.
 *
 * The input code is the receiver's choice (MWSTG Art. 28 Abs. 1 Bst. a fixes the AMOUNT the sender invoiced, not
 * the receiver's code), so the map is a company table of the RECEIVER, written in its own seat (`ctxAction`,
 * `manage_vat_config`, today's right of `vat_code_upsert`), never a group row. Keyed by the sender's code AND its
 * rate as they arrive in the outbox payload, never by the rate alone: two sender codes at 810 bp (material,
 * investments) are two rows. Versioned and append-only like the K2 group tables: the version in force is the
 * highest `seq` per (partner, sender code, rate); a change is a new version, never an update in place.
 *
 * This file is the only one under `src/core/intercompany/` that names `ic_vat_map` (the K2 line of lint (b)).
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { depthRank, groupFactsOf, seatGroupAtOff } from './groupFacts.js';

export const IC_VAT_MAP_SCHEMA_SQL = `
-- A46 K2 (US-A46.91): the receiver's input-VAT code per sender code and rate, per partner company.
CREATE TABLE IF NOT EXISTS ic_vat_map (
  workspace_id        TEXT NOT NULL REFERENCES workspace(id),
  partner_company_id  TEXT NOT NULL,
  sender_code         TEXT NOT NULL,
  sender_rate_bp      INTEGER NOT NULL,
  seq                 INTEGER NOT NULL,
  receiver_code       TEXT,
  set_by              TEXT NOT NULL,
  at                  TEXT NOT NULL,
  UNIQUE (workspace_id, partner_company_id, sender_code, sender_rate_bp, seq)
);

CREATE TRIGGER IF NOT EXISTS ic_vat_map_no_update
BEFORE UPDATE ON ic_vat_map
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TRIGGER IF NOT EXISTS ic_vat_map_no_delete
BEFORE DELETE ON ic_vat_map
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;
`;

export interface IcVatMapRow {
  readonly partnerCompanyId: string;
  readonly senderCode: string;
  readonly senderRateBp: number;
  readonly receiverCode: string | null;
}

export interface IcVatMapSetInput {
  partnerCompanyId?: unknown;
  senderCode?: unknown;
  senderRateBp?: unknown;
  receiverCode?: unknown;
  idempotencyKey?: unknown;
}

/**
 * The version in force for (partner, sender code, sender rate), looked up by the code AND the rate. `undefined`:
 * no row, the take proposes the receiver's input code of equal rate (K3).
 */
export function icVatMapLookup(ctx: WorkspaceContext, partnerCompanyId: string, senderCode: string, senderRateBp: number): IcVatMapRow | undefined {
  const r = ctx.store.db
    .prepare(
      `SELECT partner_company_id, sender_code, sender_rate_bp, receiver_code FROM ic_vat_map
        WHERE workspace_id = ? AND partner_company_id = ? AND sender_code = ? AND sender_rate_bp = ?
        ORDER BY seq DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, partnerCompanyId, senderCode, senderRateBp) as
    | { partner_company_id: string; sender_code: string; sender_rate_bp: number; receiver_code: string | null }
    | undefined;
  return r === undefined
    ? undefined
    : { partnerCompanyId: r.partner_company_id, senderCode: r.sender_code, senderRateBp: r.sender_rate_bp, receiverCode: r.receiver_code };
}

/** Every row in force of the seat, one per (partner, sender code, rate). */
export function icVatMapList(ctx: WorkspaceContext): IcVatMapRow[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT m.partner_company_id, m.sender_code, m.sender_rate_bp, m.receiver_code FROM ic_vat_map m
        WHERE m.workspace_id = ? AND m.seq = (
          SELECT MAX(n.seq) FROM ic_vat_map n
           WHERE n.workspace_id = m.workspace_id AND n.partner_company_id = m.partner_company_id
             AND n.sender_code = m.sender_code AND n.sender_rate_bp = m.sender_rate_bp)
        ORDER BY m.partner_company_id, m.sender_code, m.sender_rate_bp`,
    )
    .all(ctx.workspaceId) as { partner_company_id: string; sender_code: string; sender_rate_bp: number; receiver_code: string | null }[];
  return rows.map((r) => ({ partnerCompanyId: r.partner_company_id, senderCode: r.sender_code, senderRateBp: r.sender_rate_bp, receiverCode: r.receiver_code }));
}

/**
 * The seat's own group facts the Konzern surface opens with (§4.1d), inside the one limit §4.1d accepts for any
 * reader of the seat: the ids of the other members with their relation to the seat (holds, held, neither) and the
 * seat's own partner rows (its own contact and its own account; never a name, a figure or a row of another company).
 * The group's id and its depth are group facts beyond that limit: they are added only for a caller `seesGroup`
 * admits (the holder of `group.view` in that group, the right `group_get` needs). Null outside a group and below
 * `view`, so a one-person book's answer carries no group key (D278).
 */
export function seatGroupAnswer(ctx: WorkspaceContext, today: string, seesGroup: (groupId: string) => boolean): Record<string, unknown> | null {
  const facts = groupFactsOf(ctx, today, 'view');
  if (facts === null) return null;
  return {
    ...(seesGroup(facts.groupId) ? { groupId: facts.groupId, depth: facts.depth } : {}),
    members: facts.members.map((c) => ({ companyWorkspaceId: c, relation: facts.relation[c] ?? 'neither' })),
    partners: facts.partners.map((p) => ({ partnerCompanyId: p.partnerCompanyId, contactId: p.contactId, defaultExpenseAccount: p.defaultExpenseAccount })),
    // US-A46.85 (critic R2, orchestrator ruling): whether a Buchung may name a partner on a Konzernkonto line, i.e. the
    // group is at intercompany or deeper. A boolean, not the depth: it says no more than `update_account icAccount: true`
    // already does to any company reader (accepted at intercompany, refused group_depth below).
    partnerOnLine: depthRank(facts.depth) >= depthRank('intercompany'),
  };
}

/**
 * The seat's group while it is switched off (`group.depth` `off`), for the one caller who could find it anyway: a holder
 * of `group.view` in it (the right `group_get` needs, which answers at every depth). It says the group's id and whether
 * this caller may switch it on; nothing about another company. Any other reader, a company outside a group and a group
 * at `view` or deeper: null, so their answer is today's (D278).
 */
export function seatGroupOffAnswer(
  ctx: WorkspaceContext,
  today: string,
  seesGroup: (groupId: string) => boolean,
  mayManage: (groupId: string) => boolean,
): { groupId: string; canSwitchOn: boolean } | null {
  const groupId = seatGroupAtOff(ctx, today);
  return groupId === null || !seesGroup(groupId) ? null : { groupId, canSwitchOn: mayManage(groupId) };
}

/** `ic_vat_map_set` in the receiver's own seat. `today` is the seat's book day (the day the rates are judged on). */
export function icVatMapSet(ctx: WorkspaceContext, input: IcVatMapSetInput, today: string): Result {
  const partner = input.partnerCompanyId;
  if (typeof partner !== 'string' || partner.length === 0) return err('invalid_input', { field: 'partnerCompanyId' });
  const senderCode = typeof input.senderCode === 'string' ? input.senderCode.trim() : '';
  if (senderCode.length === 0 || senderCode.length > 40) return err('invalid_input', { field: 'senderCode' });
  const rate = input.senderRateBp;
  if (typeof rate !== 'number' || !Number.isInteger(rate) || rate < 0 || rate > 10000) return err('invalid_input', { field: 'senderRateBp' });
  const receiver = input.receiverCode ?? null;
  if (receiver !== null && (typeof receiver !== 'string' || receiver.length === 0)) return err('invalid_input', { field: 'receiverCode' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });

  // A replay answers its stored answer before any state check (the K2 pattern, `groupAction`; critic F4): a retry
  // after the depth was lowered or the partner left returns what the first call did.
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'ic_vat_map_set');
  if (replayed !== undefined) return replayed;

  // The map is an intercompany behaviour (US-A46.1): inert, and refused, below the depth `intercompany`.
  const facts = groupFactsOf(ctx, today, 'intercompany');
  if (facts === null) return err('invalid_input', { field: 'group.depth', reason: 'group_depth', needs: 'intercompany' });
  if (!facts.members.includes(partner)) return err('unknown_partner', { field: 'partnerCompanyId' });

  if (receiver !== null) {
    const code = ctx.store.db
      .prepare('SELECT kind, rate_bp FROM tax_code WHERE workspace_id = ? AND code = ?')
      .get(ctx.workspaceId, receiver) as { kind: string; rate_bp: number } | undefined;
    if (code === undefined) return err('not_found', { field: 'receiverCode', code: receiver });
    if (code.kind !== 'input') return err('invalid_input', { field: 'receiverCode', reason: 'not_input_tax', kind: code.kind });
    // An input code stored at rate 0 (VST-M, VST-I) takes whatever rate the vendor charged (A05 seed, enums.ts):
    // it fits any sender rate. A code of a rate class (VST-M26 at 260) fits that rate only.
    if (code.rate_bp !== 0 && code.rate_bp !== rate) {
      return err('invalid_input', { field: 'receiverCode', reason: 'rate_differs', receiverRateBp: code.rate_bp, senderRateBp: rate });
    }
  }

  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'ic_vat_map_set', () => {
    const inForce = icVatMapLookup(ctx, partner, senderCode, rate);
    const answer = { partnerCompanyId: partner, senderCode, senderRateBp: rate, receiverCode: receiver };
    // Equal content to the version in force writes no row (the K2 pattern).
    if (inForce !== undefined && inForce.receiverCode === receiver) return ok({ ...answer, unchanged: true });
    const next = (
      ctx.store.db
        .prepare(
          'SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM ic_vat_map WHERE workspace_id = ? AND partner_company_id = ? AND sender_code = ? AND sender_rate_bp = ?',
        )
        .get(ctx.workspaceId, partner, senderCode, rate) as { n: number }
    ).n;
    ctx.store.db
      .prepare(
        `INSERT INTO ic_vat_map (workspace_id, partner_company_id, sender_code, sender_rate_bp, seq, receiver_code, set_by, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ctx.workspaceId, partner, senderCode, rate, next, receiver, ctx.actor, ctx.clock.now());
    return ok({ ...answer, unchanged: false });
  });
}
