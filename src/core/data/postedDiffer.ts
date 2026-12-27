/**
 * POSTED ENTRIES THAT DIFFER FROM THE BACKUP (spec G04 §0d). The books forbid a change of a posted entry, so if one that
 * was posted when the backup was taken reads otherwise today, something outside TILL's rules happened: a damaged file, or a
 * file somebody changed. It is told as that, first and by name, never as a change somebody made.
 *
 * A number and a project link are given to a posted entry later by ordinary verbs: only one the backup HOLDS can differ.
 * Which of the two files is right is not claimed; the answer says what stands where.
 */
import type { Database } from 'better-sqlite3';
import type { WorkspaceContext } from '../context.js';
import { entryTextHiddenInEither } from '../settlement/entryText.js';
import { columnsOf, ofSnapshot, print, tableExists, value } from './rowCompare.js';

type Cell = string | number | null;

/** One thing that differs, as read from the rows. */
export interface PostedDifference {
  readonly part: 'entry' | 'line' | 'number' | 'project';
  readonly id: string;
  /** `missing`: only the backup holds it. `added`: only the books do. */
  readonly what: 'changed' | 'missing' | 'added';
  readonly column?: string;
  readonly backup?: Cell;
  readonly now?: Cell;
  /** The line's account number, as the backup has it where it does. */
  readonly account?: string | null;
  readonly debitMinor?: number;
  readonly creditMinor?: number;
  readonly currency?: string;
  readonly textHidden?: true;
}

export interface PostedDiffering {
  readonly entryId: string;
  readonly number: string | null;
  readonly date: string;
  readonly text: string | null;
  readonly textHidden?: true;
  readonly amountMinor: number;
  readonly currency: string | null;
  readonly differences: readonly PostedDifference[];
  /** How many further differences this entry has. */
  readonly more: number;
}

/** At most this many entries, and this many differences of each, are written out; the counts say the rest. */
const ENTRIES_MAX = 50;
const DIFFERENCES_MAX = 10;

const NUMBERS = 'journal_entry_number';
const PROJECTS = 'journal_line_project';

/** The columns both files know, in one order. */
function shared(live: Database, snap: Database, table: string): string[] {
  const there = new Set(ofSnapshot(() => columnsOf(snap, table)).map((c) => c.name));
  return columnsOf(live, table).map((c) => c.name).filter((c) => there.has(c));
}

export interface PostedCompared {
  /** The entries that were posted when the backup was taken: they are judged here and nowhere else. */
  readonly posted: ReadonlySet<string>;
  /** Their lines, as the backup has them, each with its entry. */
  readonly lines: ReadonlyMap<string, string>;
  /** Those of them that read otherwise today. */
  readonly differing: readonly string[];
}

/** Reads both files once and says which posted entries differ. */
export function comparePosted(live: Database, snap: Database, ws: string): PostedCompared {
  const posted = new Set<string>();
  const differs = new Set<string>();
  const iterate = <T>(db: Database, sql: string): Iterable<T> => db.prepare(sql).iterate(ws) as Iterable<T>;

  const entries = shared(live, snap, 'journal_entry');
  const entrySql = `SELECT r.id AS id, ${print(entries)} AS row, r.status = 'posted' AS posted FROM journal_entry r WHERE r.workspace_id = ?`;
  const then = new Map<string, string>();
  ofSnapshot(() => {
    for (const r of iterate<{ id: string; row: string; posted: number }>(snap, entrySql)) if (r.posted === 1) then.set(r.id, r.row);
  });
  for (const id of then.keys()) posted.add(id);
  for (const r of iterate<{ id: string; row: string }>(live, entrySql)) {
    const old = then.get(r.id);
    if (old === undefined) continue;
    then.delete(r.id);
    if (old !== r.row) differs.add(r.id);
  }
  for (const id of then.keys()) differs.add(id);

  // Through its entry on both sides: a line that points at an account nobody has is still a line of this entry.
  const lines = shared(live, snap, 'journal_line');
  const lineSql = `SELECT r.id AS id, r.entry_id AS entry, ${print(lines)} AS row FROM journal_line r WHERE r.entry_id IN (SELECT e.id FROM journal_entry e WHERE e.workspace_id = ?)`;
  const linesThen = new Map<string, { entry: string; row: string }>();
  const entryOfLine = new Map<string, string>();
  ofSnapshot(() => {
    for (const r of iterate<{ id: string; entry: string; row: string }>(snap, lineSql)) if (posted.has(r.entry)) linesThen.set(r.id, r);
  });
  const linked = tableExists(live, PROJECTS) && ofSnapshot(() => tableExists(snap, PROJECTS));
  for (const [id, line] of linesThen) entryOfLine.set(id, line.entry);
  for (const r of iterate<{ id: string; entry: string; row: string }>(live, lineSql)) {
    if (!posted.has(r.entry)) continue;
    const old = linesThen.get(r.id);
    if (old?.row === r.row) linesThen.delete(r.id);
    else differs.add(r.entry);
  }
  for (const line of linesThen.values()) differs.add(line.entry);

  for (const [table, key, entryOf] of [
    [NUMBERS, 'entry_id', (id: string) => id],
    [PROJECTS, 'line_id', (id: string) => entryOfLine.get(id)],
  ] as const) {
    if (table === PROJECTS ? !linked : !ofSnapshot(() => tableExists(snap, table))) continue;
    const sql = `SELECT r."${key}" AS id, ${print(shared(live, snap, table))} AS row FROM "${table}" r WHERE r.workspace_id = ?`;
    const held = new Map<string, string>();
    ofSnapshot(() => {
      for (const r of iterate<{ id: string; row: string }>(snap, sql)) held.set(r.id, r.row);
    });
    for (const r of iterate<{ id: string; row: string }>(live, sql)) if (held.get(r.id) === r.row) held.delete(r.id);
    for (const id of held.keys()) {
      const entry = entryOf(id);
      if (entry !== undefined && posted.has(entry)) differs.add(entry);
    }
  }
  return { posted, lines: entryOfLine, differing: [...differs] };
}

type Row = Record<string, Cell>;

/** The first of the differing entries, newest first, each with what differs. */
export function describePosted(ctx: WorkspaceContext, snap: Database, differing: readonly string[]): PostedDiffering[] {
  const live = ctx.store.db;
  const ws = ctx.workspaceId;
  if (differing.length === 0) return [];
  const hidden = entryTextHiddenInEither(ctx, snap);
  const heads = ofSnapshot(
    () =>
      snap
        .prepare('SELECT id, date, description FROM journal_entry WHERE workspace_id = ? AND id IN (SELECT value FROM json_each(?)) ORDER BY date DESC, created_at DESC, id DESC LIMIT ?')
        .all(ws, JSON.stringify(differing), ENTRIES_MAX) as { id: string; date: string; description: string | null }[],
  );
  const has = (table: string): boolean => tableExists(live, table) && ofSnapshot(() => tableExists(snap, table));
  const columns = new Map(['journal_entry', 'journal_line', NUMBERS, PROJECTS].filter(has).map((t) => [t, shared(live, snap, t)] as const));
  const rowsOf = (db: Database, table: string, where: string, ...params: readonly unknown[]): Row[] => {
    const list = columns.get(table);
    return list === undefined ? [] : (db.prepare(`SELECT ${list.map((c) => `${value(c)} AS "${c}"`).join(', ')} FROM "${table}" r WHERE ${where}`).all(...params) as Row[]);
  };
  const accountIn = (db: Database, id: Cell): string | null => (db.prepare('SELECT number FROM account WHERE id = ? AND workspace_id = ?').get(id, ws) as { number: string } | undefined)?.number ?? null;
  const accountOf = (id: Cell): string | null => ofSnapshot(() => accountIn(snap, id)) ?? accountIn(live, id);

  return heads.map((head) => {
    const withheld = hidden(head.id);
    const out: PostedDifference[] = [];
    const cells = (part: PostedDifference['part'], id: string, table: string, then: Row, now: Row, extra: { account?: string | null } = {}): void => {
      for (const column of columns.get(table) ?? []) {
        if (then[column] === now[column]) continue;
        const secret = withheld && column === 'description';
        const said = (v: Cell | undefined): Cell => (secret ? null : column === 'account_id' ? (accountOf(v ?? null) ?? v ?? null) : (v ?? null));
        out.push({ part, id, what: 'changed', column, backup: said(then[column]), now: said(now[column]), ...extra, ...(secret ? { textHidden: true as const } : {}) });
      }
    };
    const lineSaid = (line: Row): Pick<PostedDifference, 'account' | 'debitMinor' | 'creditMinor' | 'currency'> => ({
      account: accountOf(line.account_id ?? null) ?? String(line.account_id),
      debitMinor: Number(line.debit_minor),
      creditMinor: Number(line.credit_minor),
      currency: String(line.currency),
    });

    const then = ofSnapshot(() => rowsOf(snap, 'journal_entry', 'r.id = ?', head.id))[0] as Row;
    const now = rowsOf(live, 'journal_entry', 'r.id = ? AND r.workspace_id = ?', head.id, ws)[0];
    const linesThen = ofSnapshot(() => rowsOf(snap, 'journal_line', 'r.entry_id = ? ORDER BY r.rowid', head.id));
    if (now === undefined) out.push({ part: 'entry', id: head.id, what: 'missing' });
    else {
      cells('entry', head.id, 'journal_entry', then, now);
      const linesNow = new Map(rowsOf(live, 'journal_line', 'r.entry_id = ? ORDER BY r.rowid', head.id).map((l) => [l.id as string, l]));
      for (const line of linesThen) {
        const id = line.id as string;
        const today = linesNow.get(id);
        linesNow.delete(id);
        if (today === undefined) out.push({ part: 'line', id, what: 'missing', ...lineSaid(line) });
        else cells('line', id, 'journal_line', line, today, { account: accountOf(line.account_id ?? null) });
      }
      for (const [id, line] of linesNow) out.push({ part: 'line', id, what: 'added', ...lineSaid(line) });
      for (const [part, table, where] of [
        ['number', NUMBERS, 'r.entry_id = ?'],
        ['project', PROJECTS, 'r.line_id IN (SELECT l.id FROM journal_line l WHERE l.entry_id = ?)'],
      ] as const) {
        const key = part === 'number' ? 'entry_id' : 'line_id';
        const today = new Map(rowsOf(live, table, `${where} AND r.workspace_id = ?`, head.id, ws).map((r) => [r[key] as string, r]));
        for (const held of ofSnapshot(() => rowsOf(snap, table, where, head.id))) {
          const id = held[key] as string;
          const other = today.get(id);
          if (other === undefined) out.push({ part, id, what: 'missing', ...(part === 'number' ? { backup: held.display ?? null } : { backup: held.project_id ?? null }) });
          else cells(part, id, table, held, other);
        }
      }
    }
    const number = ofSnapshot(() => (columns.has(NUMBERS) ? (snap.prepare(`SELECT display FROM ${NUMBERS} WHERE entry_id = ? AND workspace_id = ?`).get(head.id, ws) as { display: string } | undefined) : undefined))?.display;
    return {
      entryId: head.id,
      number: number ?? null,
      date: head.date,
      text: withheld ? null : head.description,
      ...(withheld && head.description !== null ? { textHidden: true as const } : {}),
      amountMinor: linesThen.reduce((sum, l) => sum + Number(l.debit_minor), 0),
      currency: (linesThen[0]?.currency as string | undefined) ?? null,
      differences: out.slice(0, DIFFERENCES_MAX),
      more: Math.max(0, out.length - DIFFERENCES_MAX),
    };
  });
}
