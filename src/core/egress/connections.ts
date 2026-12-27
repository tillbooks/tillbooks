/**
 * E07, the connections a person set up: what the standing indicator says about the ways TILL
 * can dial out on purpose (a settlement source, a Shopify store, a bank over EBICS, new versions, exchange rates).
 *
 * WHY THIS EXISTS BESIDE THE SOCKET MONITOR. `monitor.ts` watches the sockets of the main thread. None
 * of the three connections opens one there: the settlement and shop requests run in a child process,
 * the bank request in a worker thread, and under `till up` the whole bank fetch runs in a worker of its
 * own. So after any of them `egress_status` still read `local` with zero sockets, which was true of the
 * count and silent about the connection. A socket patch cannot see into another process or thread, so
 * the parent says it instead: the one function that starts each request calls `noteConnectionUse`
 * right before it does.
 *
 * WHAT A NOTE IS. That TILL STARTED a request on a connection, to which host, and when. It is written
 * before the request, so a request that then fails or is refused still counts: the indicator may say
 * a connection was used when no byte arrived, never the other way round. It holds the HOST NAME only,
 * never a path, a query, a credential or anything from the books.
 *
 * OBSERVED, NEVER STORED (spec §4, P5): the notes live in this process's memory and are gone when it
 * exits, exactly like the socket count. A second TILL process (an agent's own stdio server) keeps its
 * own notes and answers for itself.
 *
 * TENANCY (§H-TENANT). A host name belongs to the workspace that set the connection up. Every note
 * carries the workspace of the action that was running (`inWorkspaceScope`, set by the action runner;
 * every door is synchronous), and `observedConnections` returns only the caller's own. A request
 * started outside any action carries no workspace: it is reported to every workspace as its kind and
 * time with the host withheld, so it is never hidden and never tells one workspace another's host.
 *
 * NOTHING HERE CAN BE SWITCHED OFF (spec §6b): no setting, no plugin hook, no automation trigger. An
 * indicator that can be quieted is one that can be made to lie.
 */

/**
 * The closed set of connections a person can set up (§H-ENUM; the public copy names the same five). `updates` is the
 * once-a-day npm version check (O01 small notice), on only after the person said yes (`releases.update_check`). `rates` is the
 * published exchange rates (US-A22.9), asked for only while `fx.rates_load` is on.
 */
export const OUTBOUND_CONNECTIONS = ['settlement', 'shop', 'bank', 'updates', 'rates'] as const;
export type OutboundConnection = (typeof OUTBOUND_CONNECTIONS)[number];

export function isOutboundConnection(value: unknown): value is OutboundConnection {
  return typeof value === 'string' && (OUTBOUND_CONNECTIONS as readonly string[]).includes(value);
}

/** One started request, as it travels from a worker thread to the main one. Plain data only. */
export interface ConnectionNote {
  workspaceId: string | null;
  kind: OutboundConnection;
  host: string | null;
  at: string;
}

/** What `egress_status` reports per connection and host. */
export interface ConnectionUse {
  kind: OutboundConnection;
  /** The host name, or null when it is withheld (no workspace) or could not be read from the address. */
  host: string | null;
  count: number;
  firstAt: string;
  lastAt: string;
}

interface Entry extends ConnectionUse {
  workspaceId: string | null;
}

/**
 * Distinct (workspace, connection, host) rows kept. Past it a new host is counted on its connection's
 * row with no host, so a use is never dropped and the memory stays bounded.
 */
const MAX_ENTRIES = 256;

const entries = new Map<string, Entry>();
let scope: string | null = null;
let forwarder: ((note: ConnectionNote) => void) | null = null;

const keyOf = (workspaceId: string | null, kind: OutboundConnection, host: string | null): string =>
  `${workspaceId ?? ''}\u0000${kind}\u0000${host ?? ''}`;

/** A host name as DNS writes it, an IPv4 address, or a bracketed IPv6 address. Nothing else is kept. */
const HOST_SHAPE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:.]+\])$/;

/** The host name of an address, lower case, or null. Never the path, the query or the user part. */
export function hostOf(address: unknown): string | null {
  if (typeof address !== 'string') return null;
  try {
    const host = new URL(address).hostname.toLowerCase();
    return host.length > 0 && host.length <= 253 && HOST_SHAPE.test(host) ? host : null;
  } catch {
    return null;
  }
}

function record(note: ConnectionNote): void {
  let key = keyOf(note.workspaceId, note.kind, note.host);
  let host = note.host;
  if (!entries.has(key) && entries.size >= MAX_ENTRIES) {
    host = null;
    key = keyOf(note.workspaceId, note.kind, null);
  }
  const seen = entries.get(key);
  if (seen === undefined) {
    entries.set(key, { workspaceId: note.workspaceId, kind: note.kind, host, count: 1, firstAt: note.at, lastAt: note.at });
    return;
  }
  seen.count += 1;
  if (note.at > seen.lastAt) seen.lastAt = note.at;
  if (note.at < seen.firstAt) seen.firstAt = note.at;
}

/**
 * Run `fn` as the work of one workspace: a request started inside it is noted for that workspace.
 * Synchronous, like every door that reaches a connection, and nests (a verb that fires another).
 */
export function inWorkspaceScope<T>(workspaceId: string, fn: () => T): T {
  const outer = scope;
  scope = workspaceId;
  try {
    return fn();
  } finally {
    scope = outer;
  }
}

/**
 * Say that TILL is about to start a request on a connection. Called by the one function that starts
 * it, in the parent, right before the child process or the worker gets the job. Never throws: the
 * indicator must not be able to break the request it reports.
 */
export function noteConnectionUse(kind: OutboundConnection, address: unknown): void {
  try {
    if (!isOutboundConnection(kind)) return;
    const note: ConnectionNote = { workspaceId: scope, kind, host: hostOf(address), at: new Date().toISOString() };
    record(note);
    forwarder?.(note);
  } catch {
    // Reporting never fails the request.
  }
}

/**
 * In a worker thread that runs the engine: hand every note to the main thread as well, where
 * `egress_status` is answered. `null` stops it.
 */
export function setConnectionForwarder(send: ((note: ConnectionNote) => void) | null): void {
  forwarder = send;
}

/**
 * In the main thread: take a note a worker sent. The shape is checked field by field, because it
 * crossed a thread boundary as plain data; anything else is dropped. Returns whether it was taken.
 */
export function absorbConnectionNote(raw: unknown): boolean {
  if (raw === null || typeof raw !== 'object') return false;
  const n = raw as Record<string, unknown>;
  if (!isOutboundConnection(n['kind'])) return false;
  const workspaceId = n['workspaceId'];
  if (workspaceId !== null && (typeof workspaceId !== 'string' || workspaceId.length === 0 || workspaceId.length > 200)) return false;
  const host = n['host'];
  if (host !== null && (typeof host !== 'string' || host.length > 253 || !HOST_SHAPE.test(host))) return false;
  const at = n['at'];
  if (typeof at !== 'string' || at.length > 40 || Number.isNaN(Date.parse(at))) return false;
  record({ workspaceId, kind: n['kind'], host, at: new Date(Date.parse(at)).toISOString() });
  return true;
}

/**
 * The connections this process has used, as one workspace may see them: its own with their hosts,
 * and any started outside a workspace with the host withheld. Newest first. Copies, never the record.
 */
export function observedConnections(workspaceId: string): ConnectionUse[] {
  const merged = new Map<string, ConnectionUse>();
  for (const e of entries.values()) {
    if (e.workspaceId !== null && e.workspaceId !== workspaceId) continue;
    const host = e.workspaceId === null ? null : e.host;
    const key = `${e.kind}\u0000${host ?? ''}`;
    const seen = merged.get(key);
    if (seen === undefined) {
      merged.set(key, { kind: e.kind, host, count: e.count, firstAt: e.firstAt, lastAt: e.lastAt });
      continue;
    }
    seen.count += e.count;
    if (e.lastAt > seen.lastAt) seen.lastAt = e.lastAt;
    if (e.firstAt < seen.firstAt) seen.firstAt = e.firstAt;
  }
  return [...merged.values()].sort((a, b) => (a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : a.kind.localeCompare(b.kind)));
}

/** Test seam ONLY: forget every note, the scope and the forwarder. Never called by shipped code. */
export function resetConnectionNotesForTests(): void {
  entries.clear();
  scope = null;
  forwarder = null;
}
