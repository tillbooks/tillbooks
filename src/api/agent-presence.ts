/**
 * Whether an agent speaks to THIS process, and what it set up through it: the read the first start needs before any
 * company exists (the owner's pick of 23.12.2026, «Geführte Schritte»). Agent traces hang on a company; the first start
 * has none, so the door itself remembers, in memory and for the life of the process only. Nothing is written to a book.
 *
 * Only a LOCAL agent seat counts: a served person is not «dein Agent», and naming one caller to another would tell who
 * works on the server.
 *
 * An agent on `till mcp` (stdio) runs in a process of its own. That process tells the Studio's process through a small
 * file beside `up.lock` (`agent-presence-file.ts`): `publishLocalPresence` on the stdio side, `readLocalPresence` on the
 * Studio's. Still nothing in the book. The instance setting `instance.agent_presence_local_processes` (default on)
 * turns both sides off: then only the `/mcp` door of this process counts, as before 26.12.2026.
 */

import type { SqliteStore } from '../core/store/sqlite-store.js';
import { instanceValue } from '../core/instance/store.js';
import { AGENT_PRESENCE_LOCAL_KEY } from '../core/instance/registry.js';
import { readPresenceFiles, realBookPath, removePresenceFile, writePresenceFile, type PresenceFile } from './agent-presence-file.js';

/** One thing an agent made through this door. `ref` is the row it made; never a name or a figure. */
export type AgentMade = { readonly verb: string; readonly workspaceId: string; readonly ref: string; readonly at: string };

export type AgentPresence = {
  /** The name the client declared at `initialize`, cut short, or null. A label, never an identity. */
  readonly client: string | null;
  readonly lastSeenAt: string;
  readonly made: readonly AgentMade[];
};

/** What the first start follows: the field of the answer that names the row it made, and the table the row stands in. */
const FOLLOWED: Readonly<Record<string, { field: string; table: 'workspace' | 'bank_account' }>> = {
  create_workspace: { field: 'workspaceId', table: 'workspace' },
  bootstrap_workspace: { field: 'workspaceId', table: 'workspace' },
  create_bank_account: { field: 'bankAccountId', table: 'bank_account' },
};
const MADE_MAX = 20;
const CLIENT_MAX = 40;

const presence = new WeakMap<SqliteStore, { client: string | null; lastSeenAt: string; made: AgentMade[] }>();

/** The stdio side: where this process says that its agent is here. */
interface Publisher {
  readonly supportDir: string;
  readonly dbPath: string;
  readonly startedAt: string;
  readonly now: () => string;
  wroteAtMs: number;
  wroteClient: string | null | undefined;
}
const publishers = new WeakMap<SqliteStore, Publisher>();
/** The Studio's side: where this process looks for the agents of other processes on its book. */
const readers = new WeakMap<SqliteStore, { supportDir: string; dbPath: string }>();
/** A connected but silent agent refreshes its file this often, and a busy one writes it at most this often. */
export const PRESENCE_HEARTBEAT_MS = 60_000;
const PRESENCE_WRITE_GAP_MS = 15_000;

/** The setting, read from the book both processes share. A book that cannot answer keeps the default (on). */
function localPresenceOn(store: SqliteStore): boolean {
  try {
    return instanceValue(store, AGENT_PRESENCE_LOCAL_KEY) !== false;
  } catch {
    return true;
  }
}

/** Write (or, with the setting off, take away) this process's file. Never throws: presence must not fail a call. */
function publish(store: SqliteStore, force: boolean): void {
  const pub = publishers.get(store);
  const known = presence.get(store);
  if (pub === undefined || known === undefined) return;
  try {
    if (!localPresenceOn(store)) {
      if (pub.wroteAtMs !== 0) removePresenceFile(pub.supportDir, process.pid);
      pub.wroteAtMs = 0;
      pub.wroteClient = undefined;
      return;
    }
    const nowMs = Date.now();
    if (!force && pub.wroteAtMs !== 0 && pub.wroteClient === known.client && nowMs - pub.wroteAtMs < PRESENCE_WRITE_GAP_MS) return;
    const file: PresenceFile = { pid: process.pid, dbPath: pub.dbPath, client: known.client, startedAt: pub.startedAt, lastSeenAt: pub.now(), made: known.made.map((m) => ({ ...m })) };
    if (writePresenceFile(pub.supportDir, file)) {
      pub.wroteAtMs = nowMs;
      pub.wroteClient = known.client;
    }
  } catch {
    // a support directory that cannot be written is no reason to refuse the agent
  }
}

/**
 * The stdio server calls this once: from the first list or call of its agent on, this process keeps its presence file,
 * refreshes it while it lives and removes it when it ends (the returned function, and the process's own exit). A
 * `:memory:` book is nobody's shared book and writes none.
 */
export function publishLocalPresence(store: SqliteStore, opts: { supportDir: string; dbPath: string; now: () => string }): () => void {
  if (opts.dbPath === ':memory:' || opts.dbPath === '') return () => undefined;
  const pub: Publisher = { supportDir: opts.supportDir, dbPath: realBookPath(opts.dbPath), startedAt: opts.now(), now: opts.now, wroteAtMs: 0, wroteClient: undefined };
  publishers.set(store, pub);
  const beat = setInterval(() => publish(store, true), PRESENCE_HEARTBEAT_MS);
  beat.unref();
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(beat);
    publishers.delete(store);
    if (pub.wroteAtMs !== 0) removePresenceFile(pub.supportDir, process.pid);
    process.removeListener('exit', stop);
  };
  // stdin closed (how a client ends the server), a signal handled with `process.exit`, a thrown error: all pass here.
  process.once('exit', stop);
  return stop;
}

/** `till up` calls this once for a local install: `agentPresence` then also counts the stdio agents on this book. */
export function readLocalPresence(store: SqliteStore, opts: { supportDir: string; dbPath: string }): void {
  if (opts.dbPath === ':memory:' || opts.dbPath === '') return;
  readers.set(store, { supportDir: opts.supportDir, dbPath: opts.dbPath });
}

/** An agent spoke: called by the MCP door for every list and call of a local agent seat. */
export function noteAgent(store: SqliteStore, client: string | undefined, at: string): void {
  const label = typeof client === 'string' ? client.replace(/[^\p{L}\p{N} ._()-]/gu, '').trim().slice(0, CLIENT_MAX) : '';
  const known = presence.get(store);
  if (known === undefined) presence.set(store, { client: label === '' ? null : label, lastSeenAt: at, made: [] });
  else {
    known.lastSeenAt = at;
    if (label !== '') known.client = label;
  }
  publish(store, false);
}

/**
 * What a followed verb answered. A refusal, a preview and a proposal made nothing, so they are not remembered; neither is
 * the answer to a key sent again: its row is older than the call (`startedAt`), and maybe somebody else's.
 */
export function noteAgentMade(store: SqliteStore, verb: string, args: Record<string, unknown>, answer: Record<string, unknown>, startedAt: string): void {
  const followed = FOLLOWED[verb];
  const known = presence.get(store);
  if (followed === undefined || known === undefined || answer.ok !== true || answer.drafted === true || answer.dryRun === true) return;
  const ref = answer[followed.field];
  const workspaceId = followed.table === 'workspace' ? ref : args.workspaceId;
  if (typeof ref !== 'string' || typeof workspaceId !== 'string') return;
  if (known.made.some((m) => m.ref === ref)) return;
  const row = store.db.prepare(`SELECT created_at FROM ${followed.table} WHERE id = ?`).get(ref) as { created_at: string } | undefined;
  if (row === undefined || row.created_at < startedAt) return;
  known.made.push({ verb, workspaceId, ref, at: row.created_at });
  if (known.made.length > MADE_MAX) known.made.shift();
  publish(store, true);
}

/**
 * What a presence file says its agent made, held against THIS book: the row stands in the followed table, in the company
 * the entry names, and is no older than the agent's process. The time is the row's own. Anything else is dropped: a
 * file is a claim any program of this user can write.
 */
function verifiedMade(store: SqliteStore, file: PresenceFile): AgentMade[] {
  const out: AgentMade[] = [];
  for (const m of file.made) {
    const followed = FOLLOWED[m.verb];
    if (followed === undefined) continue;
    let createdAt: string | undefined;
    if (followed.table === 'workspace') {
      if (m.ref !== m.workspaceId) continue;
      createdAt = (store.db.prepare('SELECT created_at FROM workspace WHERE id = ?').get(m.ref) as { created_at: string } | undefined)?.created_at;
    } else {
      createdAt = (store.db.prepare('SELECT created_at FROM bank_account WHERE id = ? AND workspace_id = ?').get(m.ref, m.workspaceId) as { created_at: string } | undefined)
        ?.created_at;
    }
    // `startedAt` is the file's own word: an honest agent is held to it, a forged early one can only name a row the book
    // holds in that company, which the reader's own filter still judges.
    if (createdAt === undefined || createdAt < new Date(Date.parse(file.startedAt)).toISOString()) continue;
    out.push({ verb: m.verb, workspaceId: m.workspaceId, ref: m.ref, at: createdAt });
  }
  return out;
}

/** The stdio agents on this book, as far as their files hold against it. A time in the future is cut to now. */
function localAgents(store: SqliteStore): { client: string | null; lastSeenAt: string; made: AgentMade[] }[] {
  const reader = readers.get(store);
  if (reader === undefined || !localPresenceOn(store)) return [];
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  try {
    return readPresenceFiles(reader.supportDir, reader.dbPath, nowMs).map((file) => ({
      client: file.client === null ? null : file.client.replace(/[^\p{L}\p{N} ._()-]/gu, '').trim().slice(0, CLIENT_MAX) || null,
      lastSeenAt: Date.parse(file.lastSeenAt) > nowMs ? nowIso : new Date(Date.parse(file.lastSeenAt)).toISOString(),
      made: verifiedMade(store, file),
    }));
  } catch {
    return [];
  }
}

/** How long an agent that is not heard here still counts as connected: one that has not worked for a month may be gone. */
const LAST_AGENT_DAYS = 30;

/**
 * The agent that last worked in one of the reader's companies, by any door: an agent on `till mcp` (Claude Desktop's
 * extension) runs in a process of its own and is not heard here, but its session stands in the book. A name and a moment
 * only; null when none worked within the last 30 days or none gave a name. TILL's own question field (`agent_ask`, transport
 * key `composer:`) is not an agent of the person.
 */
export function lastAgentOf(store: SqliteStore, now: string, sees: (workspaceId: string) => boolean): { client: string; lastSeenAt: string } | null {
  const rows = store.db
    .prepare("SELECT workspace_id, client_label, last_at FROM agent_session WHERE client_label IS NOT NULL AND client_label <> '' AND (transport_key IS NULL OR transport_key NOT LIKE 'composer:%') AND last_at >= ? ORDER BY last_at DESC, id DESC")
    .iterate(new Date(Date.parse(now) - LAST_AGENT_DAYS * 86_400_000).toISOString()) as IterableIterator<{ workspace_id: string; client_label: string; last_at: string }>;
  for (const row of rows) if (sees(row.workspace_id)) return { client: row.client_label.replace(/[^\p{L}\p{N} ._()-]/gu, '').trim().slice(0, CLIENT_MAX), lastSeenAt: row.last_at };
  return null;
}

/** `sees`: the companies the reader may open; what was made in another one is not told. */
export function agentPresence(store: SqliteStore, sees: (workspaceId: string) => boolean = () => true): AgentPresence | null {
  const known = presence.get(store);
  const all = [...(known === undefined ? [] : [known]), ...localAgents(store)];
  if (all.length === 0) return null;
  // One answer, as the first start reads it: the agent seen last names it, and what ANY of them made is told.
  const last = all.reduce((a, b) => (b.lastSeenAt > a.lastSeenAt ? b : a));
  const made = new Map<string, AgentMade>();
  for (const one of all) for (const m of one.made) if (!made.has(m.ref)) made.set(m.ref, m);
  const told = [...made.values()].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).slice(-MADE_MAX);
  return { client: last.client, lastSeenAt: last.lastSeenAt, made: told.filter((m) => sees(m.workspaceId)).map((m) => ({ ...m })) };
}
