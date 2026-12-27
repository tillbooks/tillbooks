/**
 * C00 US-C00.9: the delivery address of a purchase order in an erasure. TILL removes one only where the book itself says whose
 * it is: the order names the person, or a frozen version repeats what was typed for them on that very order. On an order that
 * has left the person only their name is taken out, because the rest can be our own address; the answer names the order.
 */
import type { WorkspaceContext } from '../context.js';
import { redactPersonalJson } from '../agent/trace.js';

/** Order id to the texts its stored calls and answers show as typed for the person on that very order. */
export type TypedOnOrders = ReadonlyMap<string, ReadonlySet<string>>;

/** Where the calls and their answers stand. */
const STORED = [['idempotency', 'result_json'], ['agent_call', 'args_json'], ['agent_action', 'payload_json'], ['agent_action', 'result_json']] as const;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object';

/** What a stored call says, or nothing when it is no JSON. */
function parse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch (e) {
    if (e instanceof SyntaxError) return undefined;
    throw e;
  }
}

/** Every object below `value` that delivers to one of `ids`, with the order it speaks of, where it says one. */
function readStored(value: unknown, ids: ReadonlySet<string>, found: (order: string | null, text: string) => void): void {
  if (!isObject(value)) return;
  const text = value['deliverToText'];
  const contact = value['deliverToContactId'];
  if ((value['deliverToKind'] ?? 'customer') === 'customer' && typeof contact === 'string' && ids.has(contact) && typeof text === 'string' && text.trim() !== '') {
    const order = value['poId'] ?? value['id'];
    found(typeof order === 'string' ? order : null, text.trim());
  }
  for (const v of Object.values(value)) readStored(v, ids, found);
}

/** What was typed for the person as a delivery address: `texts` anywhere, `onOrders` with the order. Reads only. */
export function typedForPerson(ctx: WorkspaceContext, identity: readonly string[]): { readonly texts: ReadonlySet<string>; readonly onOrders: TypedOnOrders } {
  const db = ctx.store.db;
  const ids = new Set(identity);
  const texts = new Set<string>();
  const onOrders = new Map<string, Set<string>>();
  for (const [table, column] of STORED) {
    for (const id of identity) {
      const rows = db.prepare(`SELECT ${column} AS json FROM ${table} WHERE workspace_id = ? AND instr(${column}, ?) > 0`).iterate(ctx.workspaceId, `"${id}"`) as Iterable<{ json: string }>;
      for (const { json } of rows) {
        if (!json.includes('"deliverToText"')) continue;
        readStored(parse(json), ids, (order, text) => {
          texts.add(text);
          if (order !== null) onOrders.set(order, (onOrders.get(order) ?? new Set()).add(text));
        });
      }
    }
  }
  return { texts, onOrders };
}

/**
 * Take `names` out of the delivery text of each order that has left the person, and out of its frozen versions, so the active
 * one still equals the order. An order of an older book can go to our own place and still carry the person's link: it says two
 * things, so it counts as one that has left them. An order of another recipient is not touched.
 * Answers the number of orders changed and every text that stays there, by order.
 */
export function eraseNameOnFormerOrders(ctx: WorkspaceContext, identity: readonly string[], onOrders: TypedOnOrders, names: readonly string[]): { changed: number; left: TypedOnOrders } {
  const db = ctx.store.db;
  const carryTheLink = db
    .prepare("SELECT id FROM purchase_order WHERE workspace_id = ? AND deliver_to_kind IS NOT 'customer' AND deliver_to_contact_id IN (SELECT value FROM json_each(?))")
    .all(ctx.workspaceId, JSON.stringify(identity)) as { id: string }[];
  const twoThings = new Set(carryTheLink.map((o) => o.id));
  const read = db.prepare('SELECT deliver_to_contact_id AS contact, deliver_to_text AS text FROM purchase_order WHERE workspace_id = ? AND id = ?');
  const write = db.prepare('UPDATE purchase_order SET deliver_to_text = ? WHERE workspace_id = ? AND id = ?');
  const versions = db.prepare("SELECT id, json_extract(header_snapshot, '$.deliverToText') AS text FROM po_version WHERE workspace_id = ? AND po_id = ? AND json_extract(header_snapshot, '$.deliverToText') IS NOT NULL");
  const writeVersion = db.prepare("UPDATE po_version SET header_snapshot = json_set(header_snapshot, '$.deliverToText', ?) WHERE workspace_id = ? AND id = ?");
  const without = (text: string): string => (names.length === 0 ? text : redactPersonalJson(text, names));
  const left = new Map<string, Set<string>>();
  let changed = 0;
  for (const id of new Set([...onOrders.keys(), ...twoThings])) {
    const order = read.get(ctx.workspaceId, id) as { contact: string | null; text: string | null } | undefined;
    if (order === undefined) continue;
    const stays = new Set([...(onOrders.get(id) ?? [])].flatMap((t) => [t, without(t)]));
    left.set(id, stays);
    if (order.contact !== null && !twoThings.has(id)) continue;
    let touched = 0;
    if (twoThings.has(id) && order.text !== null) stays.add(without(order.text));
    if (order.text !== null && without(order.text) !== order.text) touched += write.run(without(order.text), ctx.workspaceId, id).changes;
    for (const v of versions.all(ctx.workspaceId, id) as { id: string; text: string }[]) {
      if (twoThings.has(id)) stays.add(without(v.text));
      if (without(v.text) !== v.text) touched += writeVersion.run(without(v.text), ctx.workspaceId, v.id).changes;
    }
    if (touched > 0) changed += 1;
  }
  return { changed, left };
}
