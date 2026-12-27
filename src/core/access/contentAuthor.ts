/**
 * WHO WROTE WHAT A ROW DOES (G04 item 18). Three kinds of rows act with nobody asking: an automation rule, a Serie that issues,
 * a Dauerbuchung that posts. Their author column names a seat, and that is not enough to tell after a restore whether a person
 * stands behind the content: the user table never travels, a Vorschlag is replayed in the name of who approved it, and
 * `automation.edit_keeps_author` keeps a person's name on what the agent rewrote. So each write of the content says here what kind
 * of author it had (`content_by`), and the row takes that into its backup.
 *
 * STICKY. `person` says that a person made the row and every change of its content since. One change by anything else ends that
 * for good: a person who later corrects one field has not written the rest. Letting a stopped row run again counts like a change:
 * it runs because of who did it. NULL is a row from before the column, or an actor nobody here knows: unproven. A new writer of
 * these tables stamps too (`test/data/restore-content-author.test.mjs` counts them).
 */
import type { WorkspaceContext } from '../context.js';
import type { SqliteStore } from '../store/sqlite-store.js';
import { AGENT_ACTOR, SEATED_ACTORS } from './actors.js';
import { isGovernedSeat } from './capability.js';

/** `import`: a package of another company brought it (`../customization/package/looks.ts`). Who wrote it there, nobody here can say. */
export type ContentAuthor = 'person' | 'agent' | 'rule' | 'import';

/** The tables whose rows act alone (`CONTENT_AUTHOR_COLUMNS`, `./schema.ts`), and the column that names who a row runs as. */
export const ACTS_ALONE = { automation_rule: 'created_by', recurring_schedule: 'created_by', vorlage_schedule: 'set_by' } as const;
export type ActsAloneTable = keyof typeof ACTS_ALONE;

/** What wrote it when `ctx` writes now; null when nobody can say. */
export function contentAuthor(ctx: WorkspaceContext): ContentAuthor | null {
  if (isGovernedSeat(ctx.store, ctx.actor)) return 'agent';
  // A released Vorschlag runs as the person who approved it, and says what the agent wrote.
  if (ctx.origin.kind === 'release' || ctx.origin.kind === 'plugin') return 'agent';
  if (ctx.origin.kind === 'rule' || ctx.origin.kind === 'scheduled' || ctx.actor === 'system') return 'rule';
  return isKnownPerson(ctx) ? 'person' : null;
}

function isKnownPerson(ctx: WorkspaceContext): boolean {
  return !isGovernedSeat(ctx.store, ctx.actor) && (SEATED_ACTORS.some((a) => a !== AGENT_ACTOR && a === ctx.actor) || ctx.store.db.prepare('SELECT 1 FROM user WHERE actor_id = ?').get(ctx.actor) !== undefined);
}

/** Is this a person's own act, or their own click on this very proposal? A standing grant and a word passed on are neither. */
export function personsOwnAct(ctx: WorkspaceContext): boolean {
  if (ctx.origin.kind !== 'release') return contentAuthor(ctx) === 'person';
  return ctx.origin.authority === 'person' && isKnownPerson(ctx);
}

/** Does somebody else than a person speak through this call: an agent, a released Vorschlag, a plugin, a rule, the scheduler? */
export function notAPersonsWord(ctx: WorkspaceContext): boolean {
  return ['agent', 'rule'].includes(String(contentAuthor(ctx)));
}

/** A row's content was changed, or the row let run again, by `ctx`: what a person had written alone is theirs alone no more, unless a person changed it. */
export function stampContentChange(ctx: WorkspaceContext, table: 'automation_rule' | 'recurring_schedule', id: string): void {
  const author = contentAuthor(ctx);
  if (author !== 'person') ctx.store.db.prepare(`UPDATE ${table} SET content_by = ? WHERE workspace_id = ? AND id = ? AND content_by = 'person'`).run(author, ctx.workspaceId, id);
}

/** What `ctx` just wrote came from another company: the press was a person's, the content was not. */
export function stampImportedRule(ctx: WorkspaceContext, ruleId: string): void {
  ctx.store.db.prepare("UPDATE automation_rule SET content_by = 'import' WHERE workspace_id = ? AND id = ?").run(ctx.workspaceId, ruleId);
}

/** Has a person, and nobody else, written what this row does? `store` says who is an agent here, the row what it knew when written. */
export function writtenByPerson(store: SqliteStore, table: ActsAloneTable, row: Readonly<Record<string, unknown>>): boolean {
  return row['content_by'] === 'person' && !isGovernedSeat(store, String(row[ACTS_ALONE[table]]));
}

/** A member of a book that came from another computer is not known here: who it was cannot be said, so it is no person. */
export function isPerson(ctx: WorkspaceContext, actor: string | null): boolean {
  if (actor === null || isGovernedSeat(ctx.store, actor)) return false;
  return !actor.startsWith('member:') || ctx.store.db.prepare('SELECT 1 AS p FROM user WHERE actor_id = ?').get(actor) !== undefined;
}
