/**
 * US-C00.H1 (D344): a company belongs to a head office, and the head office may pay for it.
 *
 * MONEY. `headOfficePaysFor` is the one question that lets a payment of one customer settle another customer's invoice
 * (`planPayment`, A14's X1). It answers from ONE row a person wrote with both words in it («belongs to» and «pays»), never
 * from a name, an address, a merge or an employer link, and it fails closed: a missing row, a relation without the second
 * word, a retired, erased or non-company contact all read as "no".
 *
 * ONE LEVEL: a head office has no head office, a branch has no branches. A LEAF like `erasure.ts` (raw SQL, no import of
 * `contact.ts`), because the contact master, the merge and the payment planner all ask it.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { requireString } from '../ledger/inputGuards.js';
import { isContactErased, survivorOf } from './erasure.js';

export interface SetHeadOfficeInput {
  contactId: string;
  /** The head office, or null: the contact belongs to nobody any more. */
  headOfficeId: string | null;
  headOfficePays?: boolean;
  idempotencyKey: string;
}

/** Why a relation cannot be written (`invalid_head_office.why`). */
export type HeadOfficeRefusal = 'self' | 'not_company' | 'is_branch' | 'has_branches' | 'archived' | 'erased';

const SENTENCES: Readonly<Record<HeadOfficeRefusal, { en: string; 'de-CH': string }>> = {
  self: { en: 'A company cannot be its own head office.', 'de-CH': 'Eine Firma kann nicht ihr eigener Hauptsitz sein.' },
  not_company: { en: 'Head office and branch are both companies, not people.', 'de-CH': 'Hauptsitz und Filiale sind beide Firmen, keine Personen.' },
  is_branch: {
    en: 'The chosen head office belongs to a head office itself. There is only one level.',
    'de-CH': 'Der gewählte Hauptsitz gehört selbst zu einem Hauptsitz. Es gibt nur eine Stufe.',
  },
  has_branches: {
    en: 'This company is a head office itself. End its branches first.',
    'de-CH': 'Diese Firma ist selbst ein Hauptsitz. Löse zuerst ihre Filialen.',
  },
  archived: { en: 'One of the two contacts is archived.', 'de-CH': 'Einer der beiden Kontakte ist archiviert.' },
  erased: { en: 'The data of one of the two contacts was erased.', 'de-CH': 'Die Daten eines der beiden Kontakte wurden gelöscht.' },
};

interface PartyRow {
  id: string;
  name: string;
  kind: string;
  archived: number;
  merged_into_id: string | null;
}

interface RelationRow {
  contact_id: string;
  head_office_id: string;
  head_office_pays: number;
}

function party(ctx: WorkspaceContext, contactId: string): PartyRow | undefined {
  return ctx.store.db
    .prepare('SELECT id, name, kind, archived, merged_into_id FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, contactId) as PartyRow | undefined;
}

function relationOf(ctx: WorkspaceContext, contactId: string): RelationRow | undefined {
  return ctx.store.db
    .prepare('SELECT contact_id, head_office_id, head_office_pays FROM contact_head_office WHERE workspace_id = ? AND contact_id = ?')
    .get(ctx.workspaceId, contactId) as RelationRow | undefined;
}

function branchRows(ctx: WorkspaceContext, headOfficeId: string): (RelationRow & { name: string; kind: string; merged_into_id: string | null })[] {
  return ctx.store.db
    .prepare(
      `SELECT r.contact_id, r.head_office_id, r.head_office_pays, c.name, c.kind, c.merged_into_id
         FROM contact_head_office r JOIN contact c ON c.workspace_id = r.workspace_id AND c.id = r.contact_id
        WHERE r.workspace_id = ? AND r.head_office_id = ?
        ORDER BY c.name, c.id`,
    )
    .all(ctx.workspaceId, headOfficeId) as (RelationRow & { name: string; kind: string; merged_into_id: string | null })[];
}

/** A contact that can take part in a payment for another: live, a company, not erased. */
function standing(ctx: WorkspaceContext, row: PartyRow | undefined): boolean {
  return row !== undefined && row.merged_into_id === null && row.kind === 'company' && !isContactErased(ctx, row.id);
}

/**
 * MONEY: may a payment of `payerId` settle an open item of `contactId`, because the first is the head office that pays for
 * the second? Both ids are live ones (the caller resolved the merge chain). One direction only: a branch never pays for its
 * head office and never for a sister.
 */
export function headOfficePaysFor(ctx: WorkspaceContext, payerId: string, contactId: string): boolean {
  const relation = relationOf(ctx, contactId);
  if (relation === undefined || relation.head_office_pays !== 1 || relation.head_office_id !== payerId) return false;
  return standing(ctx, party(ctx, payerId)) && standing(ctx, party(ctx, contactId));
}

/** The branches `headOfficeId` pays for, in the order of their names. Empty for everybody who is no paying head office. */
export function branchesPaidBy(ctx: WorkspaceContext, headOfficeId: string): string[] {
  return branchRows(ctx, headOfficeId)
    .map((b) => b.contact_id)
    .filter((id) => headOfficePaysFor(ctx, headOfficeId, id));
}

/** What `get_contact` says beside the contact: whom it belongs to, and who belongs to it. */
export function headOfficeView(ctx: WorkspaceContext, contactId: string): {
  headOffice: { contactId: string; name: string; pays: boolean } | null;
  branches: { contactId: string; name: string; headOfficePays: boolean }[];
} {
  const own = relationOf(ctx, contactId);
  return {
    headOffice:
      own === undefined
        ? null
        : { contactId: own.head_office_id, name: party(ctx, own.head_office_id)?.name ?? '', pays: own.head_office_pays === 1 },
    branches: branchRows(ctx, contactId).map((b) => ({ contactId: b.contact_id, name: b.name, headOfficePays: b.head_office_pays === 1 })),
  };
}

function refuse(why: HeadOfficeRefusal, contactId: string, extra: Record<string, unknown> = {}): Err {
  return err('invalid_head_office', { why, contactId, ...extra, sentence: SENTENCES[why] });
}

/** A company in a relation cannot become a person (`update_contact`): the same rule as an employer with staff. */
export function headOfficeKindRefusal(ctx: WorkspaceContext, contactId: string): Err | null {
  const inRelation = relationOf(ctx, contactId) !== undefined || branchRows(ctx, contactId).length > 0;
  return inRelation ? refuse('not_company', contactId) : null;
}

/** Is this party usable, on this side of a new relation? A refusal, or null. */
function unusable(ctx: WorkspaceContext, contactId: string, side: 'contactId' | 'headOfficeId', askState: boolean): Err | null {
  const row = party(ctx, contactId);
  if (row === undefined) return err('not_found', { [side]: contactId });
  if (row.merged_into_id !== null) {
    return err('contact_merged', { field: side, contactId, survivorId: survivorOf(ctx, contactId)?.id ?? row.merged_into_id });
  }
  if (!askState) return null;
  if (isContactErased(ctx, contactId)) return refuse('erased', contactId, { field: side });
  if (row.kind !== 'company') return refuse('not_company', contactId, { field: side });
  if (row.archived !== 0) return refuse('archived', contactId, { field: side });
  return null;
}

/** What the relation is said to be: asked before an agent's call becomes a proposal, and by the act itself. */
export function headOfficeShapeRefusal(input: Pick<SetHeadOfficeInput, 'headOfficeId' | 'headOfficePays'>): Err | null {
  // Ending a relation is said (null), never read out of a field that is not there.
  if (input.headOfficeId !== null) {
    const bad = requireString(input.headOfficeId, 'headOfficeId');
    if (bad) return bad;
  }
  if (input.headOfficePays !== undefined && typeof input.headOfficePays !== 'boolean') return err('invalid_input', { field: 'headOfficePays' });
  if (input.headOfficeId === null && input.headOfficePays === true) {
    return err('invalid_input', { field: 'headOfficePays', reason: 'nobody_to_pay', hint: 'headOfficeId null ends the relation' });
  }
  return null;
}

/**
 * Say whom a company belongs to and whether that head office pays, or end it (`headOfficeId: null`). Books nothing and
 * changes no booked payment. Judged inside the write's own transaction: another process may have made the head office a
 * branch since. A refusal is never remembered, so the same key works once its cause is gone.
 */
export function setHeadOffice(ctx: WorkspaceContext, input: SetHeadOfficeInput): Result {
  const guard = requireString(input.contactId, 'contactId') ?? requireString(input.idempotencyKey, 'idempotencyKey') ?? headOfficeShapeRefusal(input);
  if (guard) return guard;
  const pays = input.headOfficePays === true;

  const key = JSON.stringify(['contacts_set_head_office', input.contactId, input.headOfficeId, pays, input.idempotencyKey]);
  return ctx.store.tx(() => {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'contacts_set_head_office');
    if (replayed !== undefined) return replayed;
    const head = input.headOfficeId;
    const refused = judge(ctx, input.contactId, head);
    if (refused !== null) return refused;
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'contacts_set_head_office', () => {
      const before = relationOf(ctx, input.contactId);
      const same = head === null ? before === undefined : before?.head_office_id === head && before.head_office_pays === (pays ? 1 : 0);
      if (!same) {
        const at = ctx.clock.now();
        if (head === null) {
          ctx.store.db.prepare('DELETE FROM contact_head_office WHERE workspace_id = ? AND contact_id = ?').run(ctx.workspaceId, input.contactId);
        } else {
          ctx.store.db
            .prepare(
              `INSERT INTO contact_head_office (workspace_id, contact_id, head_office_id, head_office_pays, set_by, set_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT (workspace_id, contact_id) DO UPDATE SET
                 head_office_id = excluded.head_office_id, head_office_pays = excluded.head_office_pays,
                 set_by = excluded.set_by, set_at = excluded.set_at`,
            )
            .run(ctx.workspaceId, input.contactId, head, pays ? 1 : 0, ctx.actor, at);
        }
        recordRelation(ctx, input.contactId, head === null ? 'ended' : pays ? 'pays' : 'belongs');
      }
      return ok({ contactId: input.contactId, ...headOfficeView(ctx, input.contactId) });
    });
  });
}

function judge(ctx: WorkspaceContext, contactId: string, headOfficeId: string | null): Err | null {
  const branch = unusable(ctx, contactId, 'contactId', headOfficeId !== null);
  if (branch !== null) return branch;
  if (headOfficeId === null) return null;
  if (headOfficeId === contactId) return refuse('self', contactId);
  const head = unusable(ctx, headOfficeId, 'headOfficeId', true);
  if (head !== null) return head;
  const above = relationOf(ctx, headOfficeId);
  if (above !== undefined) return refuse('is_branch', headOfficeId, { headOfficeId: above.head_office_id });
  const below = branchRows(ctx, contactId);
  if (below.length > 0) return refuse('has_branches', contactId, { branches: below.length });
  return null;
}

/** Who set or ended it, and when, stands in the audit chain under the branch: the relation row itself is overwritten. */
function recordRelation(ctx: WorkspaceContext, contactId: string, how: 'belongs' | 'pays' | 'ended'): void {
  const action = how === 'pays' ? 'head_office_set_paying' : how === 'belongs' ? 'head_office_set' : 'head_office_end';
  ctx.audit.record({ entityKind: 'contact', entityId: contactId, action, actor: ctx.actor, at: ctx.clock.now() });
}

/** One relation an act on a contact ended, named in that act's answer. */
export interface EndedRelation {
  contactId: string;
  headOfficeId: string;
  /** A merge only: the survivor's own link had been ended before, so the duplicate's did not come back in its place. */
  why?: 'ended_before';
}

/** Is the last word about whom this company belongs to, itself or as a contact merged into it, that it belongs to nobody any more? */
function wasEnded(ctx: WorkspaceContext, contactId: string): boolean {
  const last = ctx.store.db
    .prepare(
      `WITH RECURSIVE same(id) AS (SELECT @id UNION SELECT c.id FROM contact c JOIN same ON c.merged_into_id = same.id WHERE c.workspace_id = @ws)
       SELECT action FROM audit_log
        WHERE workspace_id = @ws AND entity_kind = 'contact' AND entity_id IN (SELECT id FROM same) AND action IN ('head_office_set', 'head_office_set_paying', 'head_office_end')
        ORDER BY rowid DESC LIMIT 1`,
    )
    .get({ ws: ctx.workspaceId, id: contactId }) as { action: string } | undefined;
  return last?.action === 'head_office_end';
}

/**
 * Inside `mergeContacts`' transaction: the duplicate's relation moves to the survivor. What stands on the survivor is never
 * replaced: its own head office stays, one that was ended stays ended (owner, 24.12.2026), and a moved relation that would
 * name the company itself or make a second level ends. The caller names every one that ended.
 * A person as survivor carries none.
 */
export function mergeHeadOffice(ctx: WorkspaceContext, sourceId: string, targetId: string): { moved: number; ended: EndedRelation[] } {
  const db = ctx.store.db;
  const ws = ctx.workspaceId;
  const ended: EndedRelation[] = [];
  let moved = 0;
  const end = (row: RelationRow, why?: 'ended_before'): void => {
    db.prepare('DELETE FROM contact_head_office WHERE workspace_id = ? AND contact_id = ?').run(ws, row.contact_id);
    ended.push({ contactId: row.contact_id, headOfficeId: row.head_office_id, ...(why === undefined ? {} : { why }) });
    recordRelation(ctx, row.contact_id, 'ended');
  };
  // From here on another company pays, or is paid for: the branch's own chain says so, as when a person sets it.
  const move = (row: RelationRow, column: 'contact_id' | 'head_office_id'): void => {
    moved += db.prepare(`UPDATE contact_head_office SET ${column} = ? WHERE workspace_id = ? AND contact_id = ?`).run(targetId, ws, row.contact_id).changes;
    recordRelation(ctx, column === 'contact_id' ? targetId : row.contact_id, row.head_office_pays === 1 ? 'pays' : 'belongs');
  };
  // Between the two of them first: after the merge it would name the company itself.
  for (const [a, b] of [[sourceId, targetId], [targetId, sourceId]] as const) {
    const between = relationOf(ctx, a);
    if (between !== undefined && between.head_office_id === b) end(between);
  }
  const company = party(ctx, targetId)?.kind === 'company';
  const up = relationOf(ctx, sourceId);
  if (up !== undefined) {
    if (!company || relationOf(ctx, targetId) !== undefined || branchRows(ctx, targetId).length > 0) end(up);
    else if (wasEnded(ctx, targetId)) end(up, 'ended_before');
    else move(up, 'contact_id');
  }
  for (const down of branchRows(ctx, sourceId)) {
    if (!company || relationOf(ctx, targetId) !== undefined) end(down);
    else move(down, 'head_office_id');
  }
  return { moved, ended };
}

/** Inside `anonymiseContact`'s transaction: the erased identity leaves the relation on both sides. */
export function endHeadOfficeOf(ctx: WorkspaceContext, identity: readonly string[]): number {
  let ended = 0;
  for (const id of identity) {
    for (const row of [relationOf(ctx, id), ...branchRows(ctx, id)]) {
      if (row === undefined) continue;
      ended += ctx.store.db.prepare('DELETE FROM contact_head_office WHERE workspace_id = ? AND contact_id = ?').run(ctx.workspaceId, row.contact_id).changes;
      recordRelation(ctx, row.contact_id, 'ended');
    }
  }
  return ended;
}
