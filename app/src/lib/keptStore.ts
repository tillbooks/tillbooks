/**
 * Where a kept entry lives (`keptEntry.ts`): under the name of the person who typed it, their company and the form. A form
 * reads and writes under its own person's name alone, so nobody finds what somebody else has typed.
 *
 * The person's setting `forms.keep_entries` says how far it goes: `browser` until it is stored or let go, `window` while this
 * window is open, `ask` not at all. When the browser refuses to store, this window's memory holds it.
 */
import type { KeptDoc } from './keptEntry';

export type KeepWhere = 'browser' | 'window' | 'ask';

const PREFIX = 'till-kept:';
const VERSION = `${PREFIX}2:`;
const memory = new Map<string, string>();

const nameOf = (person: string): string => `${VERSION}${encodeURIComponent(person)}:`;
export const keptName = (person: string, workspaceId: string, form: string): string => `${nameOf(person)}${encodeURIComponent(workspaceId)}:${form}`;

const storageOf = (where: 'browser' | 'window'): Storage | null => {
  try {
    return where === 'browser' ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
};

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function parse(raw: string | null | undefined): KeptDoc | null {
  if (raw === null || raw === undefined) return null;
  try {
    const doc = JSON.parse(raw) as Partial<KeptDoc> | null;
    if (!isRecord(doc) || doc.v !== 2 || typeof doc.key !== 'string' || doc.key === '' || !isRecord(doc.fields) || !isRecord(doc.beside)) return null;
    const state = doc.state === 'open' || doc.state === 'known' ? doc.state : 'typing';
    const { sent } = doc;
    const saves = typeof doc.saves === 'number' ? doc.saves : 0;
    return { v: 2, saves, key: doc.key, fields: doc.fields, beside: doc.beside, state, sent: isRecord(sent) && isRecord(sent.fields) && isRecord(sent.beside) ? { ...sent, as: typeof sent.as === 'string' ? sent.as : '' } : null };
  } catch {
    return null;
  }
}

function lies(name: string): KeptDoc | null {
  for (const where of ['window', 'browser'] as const) {
    try {
      const doc = parse(storageOf(where)?.getItem(name));
      if (doc !== null) return doc;
    } catch {
      /* storage unavailable: the memory below */
    }
  }
  return parse(memory.get(name));
}

/** An entry that was let go leaves its key without its content, so that taking it back can tell whether another window had it meanwhile. */
const isLetGo = (doc: KeptDoc): boolean => doc.state === 'typing' && Object.keys(doc.fields).length === 0;

/** What is held under a name, wherever it was put: the setting may have changed since. */
export function readKept(name: string): KeptDoc | null {
  const doc = lies(name);
  return doc === null || isLetGo(doc) ? null : doc;
}

/** The mark of the letting go that stands here, while nobody has written since. */
export function letGoKept(name: string): string | null {
  const doc = lies(name);
  return doc !== null && isLetGo(doc) && typeof doc.beside.mark === 'string' ? doc.beside.mark : null;
}

/** Lets go of the entry with this key where it lies, and answers with the mark of it. Null: it does not lie here. */
export function leaveKept(name: string, key: string): string | null {
  if (readKept(name)?.key !== key) return null;
  const mark = crypto.randomUUID();
  const raw = JSON.stringify({ v: 2, key, fields: {}, beside: { mark }, sent: null, state: 'typing', saves: 0 } satisfies KeptDoc);
  if (memory.has(name)) memory.set(name, raw);
  for (const where of ['window', 'browser'] as const) {
    try {
      const storage = storageOf(where);
      if (storage !== null && storage.getItem(name) !== null) storage.setItem(name, raw);
    } catch {
      /* nothing held there */
    }
  }
  return mark;
}

/** The changes of stored records held for a person and company, by record: `<form>/<id>`. */
export function keptRecords(person: string, workspaceId: string, form: string): { id: string; name: string; doc: KeptDoc }[] {
  const start = `${keptName(person, workspaceId, form)}/`;
  const names = new Set(memory.keys());
  for (const where of ['window', 'browser'] as const) {
    try {
      const storage = storageOf(where);
      for (let i = 0; i < (storage?.length ?? 0); i += 1) names.add(storage?.key(i) ?? '');
    } catch {
      /* nothing held there */
    }
  }
  return [...names].filter((name) => name.startsWith(start)).flatMap((name) => {
    const doc = readKept(name);
    return doc === null ? [] : [{ id: name.slice(start.length), name, doc }];
  });
}

/** What is held for one record becomes what is held for another (a merge): the typed values and what they were typed against. False: one is held there already. */
export function moveKept(name: string, to: string): boolean {
  const doc = readKept(name);
  if (doc === null || readKept(to) !== null) return false;
  let where: KeepWhere = 'window';
  try {
    if (parse(storageOf('browser')?.getItem(name)) !== null) where = 'browser';
  } catch {
    /* storage unavailable: this window's memory */
  }
  writeKept(to, { ...doc, key: crypto.randomUUID() }, where);
  dropKept(name);
  return true;
}

export function writeKept(name: string, doc: KeptDoc, where: KeepWhere): void {
  dropKept(name);
  // Under «ask» a half-typed entry is not kept, but a save that may be in the books is never forgotten in this window.
  if (where === 'ask' && doc.state === 'typing') return;
  const raw = JSON.stringify(doc);
  try {
    const storage = storageOf(where === 'browser' ? 'browser' : 'window');
    if (storage === null) throw new Error('no storage');
    storage.setItem(name, raw);
  } catch {
    memory.set(name, raw);
  }
}

export function dropKept(name: string): void {
  memory.delete(name);
  for (const where of ['window', 'browser'] as const) {
    try {
      storageOf(where)?.removeItem(name);
    } catch {
      /* nothing held there */
    }
  }
}

/** Tidies this browser: entries of anybody but `person` go, all of them for null. The names alone already keep them apart. */
export function keepOnlyOf(person: string | null): void {
  const own = person === null ? null : nameOf(person);
  const foreign = (name: string): boolean => name.startsWith(PREFIX) && (own === null || !name.startsWith(own));
  for (const name of [...memory.keys()]) if (foreign(name)) memory.delete(name);
  for (const where of ['window', 'browser'] as const) {
    try {
      const storage = storageOf(where);
      if (storage === null) continue;
      const names = Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? '');
      for (const name of names) if (foreign(name)) storage.removeItem(name);
    } catch {
      /* nothing held there */
    }
  }
}

/**
 * A held value in the shape the form has today, or undefined when it does not fit. A draft may be older than the
 * version that reads it: a field added since takes its start value, so an old draft never breaks a form.
 */
export function mendKept<T>(start: T, held: unknown): T | undefined {
  if (held === undefined) return undefined;
  if (start === null || start === undefined) return held as T;
  if (Array.isArray(start)) {
    if (!Array.isArray(held)) return undefined;
    const row: unknown = start[0];
    if (!isRecord(row)) return held as T;
    return held.filter(isRecord).map((one) => ({ ...row, ...one })) as T;
  }
  if (isRecord(start)) {
    if (!isRecord(held)) return undefined;
    const out: Record<string, unknown> = { ...start };
    for (const [name, value] of Object.entries(held)) {
      const mended = mendKept(start[name], value);
      if (mended !== undefined) out[name] = mended;
    }
    return out as T;
  }
  return typeof held === typeof start ? (held as T) : undefined;
}

/** The same content, whatever order its names were written in. */
export const sameEntry = (a: unknown, b: unknown): boolean => Object.is(a, b) || sorted(a) === sorted(b);
const sorted = (value: unknown): string =>
  JSON.stringify(value, (_name, v: unknown) => (isRecord(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1))) : v)) ?? 'undefined';
