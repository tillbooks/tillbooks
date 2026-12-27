/** The table in seen order: every line with its number, every part, and what is folded under a head. */
import type { VatCode } from '../../Vat/types';
import { blockRange, type PlaceModel, type PlaceRow } from './placement';
import type { Coming, DraftView, PageLine, PagePart } from './draftTypes';

export type TableRow = { id: string; folded: boolean; boundTo: string | null; /** Not answered yet: the engine has said nothing about it. */ coming?: true } & ({ kind: 'line'; line: PageLine; n: number } | { kind: 'part'; part: PagePart; sumMinor: number | null; count: number });

/** The source a line came with: its head and its lines share this key. */
const sourceOf = (l: PageLine): string | null => (l.source?.id == null ? null : `${l.source.kind}:${l.source.id}`);

function placeRows(view: DraftView): PlaceRow[] {
  const lines = new Map(view.lines.map((l) => [l.id, l]));
  const parts = new Map(view.parts.map((p) => [p.id, p]));
  const out: PlaceRow[] = [];
  let line: string | null = null;
  for (const r of view.rows) {
    if ('line' in r) {
      const l = lines.get(r.line);
      if (l === undefined) continue;
      line = l.id;
      out.push({ id: l.id, kind: 'line', sourceKey: sourceOf(l) });
      continue;
    }
    const p = parts.get(r.part);
    if (p === undefined) continue;
    const sourceKey = p.sourceKind === null ? null : `${p.sourceKind}:${p.sourceId}`;
    out.push({ id: p.id, kind: p.kind, label: p.label ?? '', ...(sourceKey === null ? {} : { sourceKey }), boundTo: p.kind === 'text' && p.bound ? line : null });
  }
  return out;
}

/** The model the places are computed from; `folds` are the heads whose lines are out of sight. */
export function placeModel(view: DraftView, folds: ReadonlySet<string>): PlaceModel {
  const rows = placeRows(view);
  for (const id of folds) {
    const [from, to] = blockRange(rows, id);
    for (let i = from + 1; from >= 0 && i < to; i++) (rows[i] as PlaceRow).folded = true;
  }
  const at = (place: 'head' | 'foot') => view.parts.filter((p) => p.place === place).sort((a, b) => a.seq - b.seq).map((p) => ({ id: p.id }));
  return { head: at('head'), rows, foot: at('foot') };
}

export function tableRows(view: DraftView, model: PlaceModel): TableRow[] {
  const lines = new Map(view.lines.map((l) => [l.id, l]));
  const parts = new Map(view.parts.map((p) => [p.id, p]));
  let n = 0;
  return model.rows.flatMap((r): TableRow[] => {
    const base = { id: r.id, folded: r.folded === true, boundTo: r.boundTo ?? null };
    const line = lines.get(r.id);
    if (line !== undefined) return [{ ...base, kind: 'line', line, n: ++n }];
    const part = parts.get(r.id);
    return part === undefined ? [] : [{ ...base, kind: 'part', part, ...held(view, model, part) }];
  });
}

/** The rows that are on their way, below the others, where they will stand. */
export function comingRows(coming: readonly Coming[], lines: number): TableRow[] {
  let n = lines;
  return coming.flatMap(({ id, line, part }): TableRow[] => {
    const base = { id, folded: false, boundTo: null, coming: true } as const;
    if (line !== undefined) return [{ ...base, kind: 'line', line, n: ++n }];
    return part === undefined ? [] : [{ ...base, kind: 'part', part, sumMinor: null, count: 0 }];
  });
}

/**
 * What a head holds: the amounts of its lines out of one answer, added up. Nothing is priced here; an open price leaves
 * the sum out. (A subtotal's figure is the paper's own, `useSheet`.)
 */
function held(view: DraftView, model: PlaceModel, part: PagePart): { sumMinor: number | null; count: number } {
  const lines = new Map(view.lines.map((l) => [l.id, l]));
  if (part.kind !== 'group') return { count: 0, sumMinor: null };
  const [from, to] = blockRange(model.rows, part.id);
  const ids = model.rows.slice(from + 1, to).map((r) => r.id);
  const own = ids.map((id) => lines.get(id)).filter((l): l is PageLine => l !== undefined && l.optional !== true);
  return { count: own.length, sumMinor: own.length === 0 || own.some((l) => l.priceOpen === true) ? null : own.reduce((a, l) => a + l.lineTotalMinor, 0) };
}

/** The code most lines carry; a line shows its rate only when it differs from it. */
export function commonCode(lines: readonly PageLine[]): string | null {
  const count = new Map<string, number>();
  for (const l of lines) count.set(l.taxCode ?? '', (count.get(l.taxCode ?? '') ?? 0) + 1);
  let best: string | null = null;
  for (const [code, n] of count) if (best === null || n > (count.get(best) ?? 0)) best = code;
  return best;
}

export const percent = (rateBp: number): string => `${(rateBp / 100).toFixed(1).replace(/\.0$/, '')} %`;

/** «8.1 %», or the code's own short word where the rate alone says too little; «0 %» without one. */
export function rateText(code: string | null, codes: readonly VatCode[]): string {
  // `none` says out loud what an empty code says: no VAT (a deposit).
  if (code === null || code === '' || code === 'none') return '0 %';
  const c = codes.find((x) => x.code === code);
  if (c === undefined) return code;
  return percent(c.rateBp);
}

/**
 * The rate of a position that is not edited: the one its paper prints. A code says today's rate, which need not be the
 * one of the position's day, so without a paper only a rate of none is said.
 */
export function readRate(line: Pick<PageLine, 'id' | 'taxCode'>, codes: readonly VatCode[], printed: Readonly<Record<string, string>> | undefined): string | null {
  const own = printed?.[line.id];
  if (own !== undefined) return own;
  return rateText(line.taxCode ?? '', codes) === '0 %' ? '0 %' : null;
}

/** The same on a draft: until its paper is there, today's rate of the code stands for it. */
export const printedRate = (line: Pick<PageLine, 'id' | 'taxCode'>, codes: readonly VatCode[], printed: Readonly<Record<string, string>> | undefined, readOnly: boolean): string | null =>
  readOnly ? readRate(line, codes, printed) : (printed?.[line.id] ?? rateText(line.taxCode, codes));

export const nameOf = (l: Pick<PageLine, 'description'>): string => (l.description ?? '').split('\n')[0]?.trim() ?? '';
