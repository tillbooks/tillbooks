/**
 * WHAT A PERSON ARRANGES ON A WORKSPACE, AS DATA (D324): the boxes, the fields on the first page and the tabs, kept as views with names.
 *
 * «Standard» is the page as it ships. Nobody can overwrite it: a change made there is kept beside it («geändert»), until it
 * gets a name or goes back to the start. A change made in a view of one's own is stored in that view at once.
 *
 * One JSON preference holds everything (`{ cur, start?, views }`, short rows). What is read is checked against the page's own
 * lists every time, because the engine does not know them: an unknown box, field or tab is dropped, a missing one is at its start.
 */
import { boxesOf, packed, startBox, type Box, type BoxStart, type PackedBox } from './grid';

export interface TabOrder {
  order: readonly string[];
  hidden: readonly string[];
}

export interface Arrangement {
  boxes: readonly Box[];
  /** The fields on the first page, in their order. */
  fields: readonly string[];
  tabs: TabOrder;
}

/** What the page has: its own lists, which every stored value is checked against. */
export interface Catalogue {
  boxes: readonly BoxStart[];
  /** Every field a person may pin. */
  fields: readonly string[];
  startFields: readonly string[];
  tabs: readonly string[];
  /** The tab that always stays (the first page). */
  fixedTab?: string;
}

export interface View extends Arrangement {
  id: string;
  name: string;
}

export interface WorkspaceState {
  cur: string;
  /** What was changed on Standard; absent while it is as it ships. */
  start?: Arrangement;
  views: readonly View[];
}

export const START = 'start';
export const MAX_VIEWS = 8;
export const MAX_NAME = 40;
const VIEW_ID = /^v[1-9]\d{0,5}$/;

export const startOf = (page: Catalogue): Arrangement => ({ boxes: page.boxes.map(startBox), fields: [...page.startFields], tabs: { order: [], hidden: [] } });

const known = (value: unknown, of: readonly string[]): string[] | undefined => (Array.isArray(value) ? [...new Set((value as unknown[]).filter((v): v is string => typeof v === 'string' && of.includes(v)))] : undefined);

const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

interface Packed {
  b: PackedBox[];
  f: string[];
  t?: [string[], string[]];
}

function unpack(value: unknown, page: Catalogue): Arrangement {
  const { b, f, t } = record(value);
  const [order, hidden] = Array.isArray(t) ? (t as unknown[]) : [];
  return { boxes: boxesOf(b, page.boxes), fields: known(f, page.fields) ?? [...page.startFields], tabs: { order: known(order, page.tabs) ?? [], hidden: known(hidden, page.tabs) ?? [] } };
}

const pack = ({ boxes, fields, tabs }: Arrangement): Packed => ({ b: boxes.map(packed), f: [...fields], ...(tabs.order.length + tabs.hidden.length === 0 ? {} : { t: [[...tabs.order], [...tabs.hidden]] as [string[], string[]] }) });

const same = (a: Arrangement, b: Arrangement): boolean => JSON.stringify(pack(a)) === JSON.stringify(pack(b));

const cleanName = (name: unknown): string => (typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME).trim() : '');

export function stateOf(stored: unknown, page: Catalogue): WorkspaceState {
  const s = record(stored);
  const views: View[] = [];
  for (const v of Array.isArray(s.views) ? (s.views as unknown[]) : []) {
    const { id, name } = record(v);
    if (typeof id !== 'string' || !VIEW_ID.test(id) || cleanName(name) === '' || views.some((x) => x.id === id) || views.length >= MAX_VIEWS) continue;
    views.push({ id, name: cleanName(name), ...unpack(v, page) });
  }
  const start = s.start === undefined ? undefined : unpack(s.start, page);
  return { cur: views.some((v) => v.id === s.cur) ? (s.cur as string) : START, views, ...(start === undefined || same(start, startOf(page)) ? {} : { start }) };
}

/** As it is stored: nothing at all for a page nobody arranged. */
export function packedState(s: WorkspaceState, page: Catalogue): Record<string, unknown> {
  return {
    ...(s.cur === START ? {} : { cur: s.cur }),
    ...(s.start === undefined || same(s.start, startOf(page)) ? {} : { start: pack(s.start) }),
    ...(s.views.length === 0 ? {} : { views: s.views.map((v) => ({ id: v.id, name: v.name, ...pack(v) })) }),
  };
}

export const arrangementNow = (s: WorkspaceState, page: Catalogue): Arrangement => s.views.find((v) => v.id === s.cur) ?? s.start ?? startOf(page);
export const viewsNow = (s: WorkspaceState): { id: string; name: string }[] => s.views.map(({ id, name }) => ({ id, name }));
/** Whether the open view is arranged as the page ships. */
export const isStart = (s: WorkspaceState, page: Catalogue): boolean => same(arrangementNow(s, page), startOf(page));

/** The state after a change to the arrangement that is open. */
export function arranged(s: WorkspaceState, page: Catalogue, change: (now: Arrangement) => Arrangement): WorkspaceState {
  const next = change(arrangementNow(s, page));
  if (s.cur !== START) return { ...s, views: s.views.map((v) => (v.id === s.cur ? { ...v, ...next } : v)) };
  const { start: _was, ...rest } = s;
  return same(next, startOf(page)) ? rest : { ...rest, start: next };
}

export const openView = (s: WorkspaceState, id: string): WorkspaceState => (id === START || s.views.some((v) => v.id === id) ? { ...s, cur: id } : s);

/** The present arrangement under a name; a name that exists takes it into that view. What was changed on Standard went along. */
export function keepView(s: WorkspaceState, page: Catalogue, name: string): WorkspaceState {
  const words = cleanName(name);
  if (words === '') return s;
  const { boxes, fields, tabs } = arrangementNow(s, page);
  const { start, ...rest } = s;
  const left = s.cur === START || start === undefined ? rest : s;
  const there = s.views.find((v) => v.name.toLocaleLowerCase('de-CH') === words.toLocaleLowerCase('de-CH'));
  if (there !== undefined) return { ...left, cur: there.id, views: s.views.map((v) => (v === there ? { ...v, boxes, fields, tabs } : v)) };
  if (s.views.length >= MAX_VIEWS) return s;
  const id = `v${Math.max(0, ...s.views.map((v) => Number(v.id.slice(1)))) + 1}`;
  return { ...left, cur: id, views: [...s.views, { id, name: words, boxes, fields, tabs }] };
}

export const removeView = (s: WorkspaceState, id: string): WorkspaceState => ({ ...s, cur: s.cur === id ? START : s.cur, views: s.views.filter((v) => v.id !== id) });

export const pinned = (fields: readonly string[], id: string, on: boolean): string[] => (on ? (fields.includes(id) ? [...fields] : [...fields, id]) : fields.filter((f) => f !== id));

/** A field before another one, or at the end. */
export function placedField(fields: readonly string[], id: string, before: string | null): string[] {
  if (before === id) return [...fields];
  const out = fields.filter((f) => f !== id);
  const at = before === null ? -1 : out.indexOf(before);
  out.splice(at < 0 ? out.length : at, 0, id);
  return out;
}

export function tabsOf(tabs: TabOrder, page: Pick<Catalogue, 'tabs' | 'fixedTab'>): { all: string[]; shown: string[] } {
  const moved = tabs.order.filter((k) => page.tabs.includes(k));
  const all = [...moved, ...page.tabs.filter((k) => !moved.includes(k))];
  const shown = all.filter((k) => k === page.fixedTab || !tabs.hidden.includes(k));
  return { all, shown: shown.length > 0 ? shown : all.slice(0, 1) };
}

/** A tab some places on among those that show. */
export function movedTab(tabs: TabOrder, page: Pick<Catalogue, 'tabs' | 'fixedTab'>, id: string, by: number): TabOrder {
  const { all, shown } = tabsOf(tabs, page);
  const at = shown.indexOf(id);
  const next = shown[Math.max(0, Math.min(shown.length - 1, at + by))];
  if (at < 0 || next === undefined || next === id) return tabs;
  const order = all.filter((k) => k !== id);
  order.splice(order.indexOf(next) + (by > 0 ? 1 : 0), 0, id);
  return { ...tabs, order };
}
