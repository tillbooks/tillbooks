/**
 * WHICH STORED LINE EACH SENT LINE IS, when a draft's lines are rewritten. Decided ONCE per save, over all lines, before
 * anything is written; what hangs on a line (its order link, billed hours, rebilled expenses, its account) then follows
 * the line's id and nothing else.
 *
 * IT NEVER GUESSES (22.12.2026, rebuilt after three critic rounds). Ranking lines by likeness always had a counterexample:
 * a line edited to the figures its neighbour had took that neighbour's place, and an order or an hour was billed twice.
 *
 *  1. A line sent with an id is that stored line, whatever else it says.
 *  2. A line sent with `id: null` is a new line and takes nothing over.
 *  3. A line that names an order line (`soLineId`) is the stored line that bills it. When another line says exactly what
 *     that stored line says, and no other stored line reads the same and is there to take it, both claim it: refused as in 5.
 *  4. A line sent without an id is a stored line only when it says exactly the same: article, words, quantity, unit,
 *     price, day of service and VAT code.
 *  5. If a line is left over that is neither, and a stored line that bills something is left over too, nobody but the
 *     caller knows whether that is an edit or a removal and a new line: the save is refused and names both. The same
 *     when several stored lines read alike, one of them bills something, and not all of them were sent.
 *     Where nothing billed is at stake, a line left over is a new line.
 *
 * Pure: reads nothing, writes nothing.
 */

export interface MatchableLine {
  position: number;
  itemId: string | null;
  description: string | null;
  quantityMilli: number;
  unitPriceMinor: number;
  taxCode: string | null;
  supplyDate: string | null;
  supplyPeriodEnd: string | null;
  /** D04.3a: the percent or what comes off, as one word; null without a discount. */
  discount: string | null;
  /** The factor of another unit than the article's own, where the caller holds one: the same number in another unit is another price. */
  factor?: string | null;
}

export interface StoredMatchLine extends MatchableLine {
  id: string;
  /** What hangs on the line: `hours`, `order`, `account`, `texts`, `quote` (the price agreed in the quote it came from). Empty: nothing is lost with it. */
  bills: readonly string[];
  /** The order lines billed on it. */
  soLineIds: readonly string[];
  /** D04.3a: what its discount takes off, only on a line that has one. */
  discountMinor?: number;
}

export interface SentMatchLine extends MatchableLine {
  /** The `id` as sent: a string, null (a new line) or undefined (not said). */
  sentId?: unknown;
  soLineId?: string | undefined;
}

export interface LineSuccession {
  /** By index of `lines`: the stored id that line keeps, or undefined for a new line. */
  ids: (string | undefined)[];
  /** By index of `lines`, only where nobody named the line: the stored lines that are gone and could have been it just as well. */
  twins?: Map<number, string[]>;
  /** Set when only the caller can tell (rule 5): the sent lines by index, the stored lines that bill something. */
  unclear?: { lines: number[]; stored: StoredMatchLine[] };
}

const content = (l: MatchableLine): string => JSON.stringify([l.itemId, l.description ?? '', l.quantityMilli, l.unitPriceMinor, l.taxCode, l.supplyDate, l.supplyPeriodEnd, l.factor ?? null, l.discount]);

export function succeedDraftLines(stored: readonly StoredMatchLine[], lines: readonly SentMatchLine[]): LineSuccession {
  const free = new Map(stored.map((o) => [o.id, o]));
  const ids: (string | undefined)[] = lines.map(() => undefined);
  const open = new Set(lines.map((_, index) => index));
  const take = (index: number, o: StoredMatchLine): void => {
    ids[index] = o.id;
    free.delete(o.id);
    open.delete(index);
  };
  const best = (index: number, candidates: readonly StoredMatchLine[]): StoredMatchLine | undefined => {
    const l = lines[index] as SentMatchLine;
    return candidates.find((o) => o.position === l.position && content(o) === content(l)) ?? candidates.find((o) => content(o) === content(l)) ?? candidates.find((o) => o.position === l.position) ?? candidates[0];
  };

  // 1, 2. What the caller said.
  const copies = new Set<number>();
  lines.forEach((l, index) => {
    if (l.sentId === null) open.delete(index);
    else if (typeof l.sentId === 'string') {
      const o = free.get(l.sentId);
      if (o !== undefined) take(index, o);
      else if (stored.some((s) => s.id === l.sentId)) copies.add(index); // a second line with one id: a copy, never a twin
    }
  });
  // 3. The order line it names; a line that also says the same is served first, and one that another line claims word for word last. A line that
  //    repeats several stored ones claims this one only when the others that read alike do not go round.
  const repeated = (o: StoredMatchLine): number[] => {
    const same = [...open].filter((index) => !copies.has(index) && (lines[index] as SentMatchLine).soLineId === undefined && content(lines[index] as SentMatchLine) === content(o));
    return same.length > [...free.values()].filter((s) => s !== o && content(s) === content(o)).length ? same : [];
  };
  const claimedTwice = new Map<StoredMatchLine, number[]>();
  const found = new Map<number, (s: StoredMatchLine) => boolean>();
  for (const same of [true, false]) {
    for (const index of [...open]) {
      const l = lines[index] as SentMatchLine;
      if (l.soLineId === undefined || copies.has(index)) continue;
      const billing = [...free.values()].filter((s) => s.soLineIds.includes(l.soLineId as string) && (!same || content(s) === content(l)));
      const alone = billing.filter((s) => repeated(s).length === 0);
      const o = best(index, alone.length > 0 ? alone : billing);
      if (o === undefined) continue;
      take(index, o);
      found.set(index, (s) => s.soLineIds.includes(l.soLineId as string));
      if (!same && repeated(o).length > 0) claimedTwice.set(o, [index, ...repeated(o)]);
    }
  }
  // 4. Exactly the same content; among lines that read alike, the same place first.
  const alike = new Map<string, StoredMatchLine[]>();
  for (const o of free.values()) alike.set(content(o), [...(alike.get(content(o)) ?? []), o]);
  for (const samePlace of [true, false]) {
    for (const index of [...open]) {
      const l = lines[index] as SentMatchLine;
      if (copies.has(index)) continue;
      const o = [...free.values()].find((s) => content(s) === content(l) && (!samePlace || s.position === l.position));
      if (o === undefined) continue;
      take(index, o);
      found.set(index, (s) => content(s) === content(o));
    }
  }
  const either = new Map([...found].map(([index, may]) => [index, [...free.values()].filter(may).map((s) => s.id)] as const).filter(([, gone]) => gone.length > 0));
  const twinsOf = either.size > 0 ? { twins: either } : {};
  // 5. What only the caller can tell.
  const lost = [...free.values()].filter((o) => o.bills.length > 0);
  const missing = open.size > 0 ? lost : [];
  const twins: StoredMatchLine[] = [];
  const twinLines: number[] = [];
  for (const group of alike.values()) {
    const kept = group.filter((o) => !free.has(o.id));
    if (kept.length === 0 || kept.length === group.length || !group.some((o) => o.bills.length > 0)) continue;
    twins.push(...group);
    ids.forEach((id, index) => {
      if (kept.some((o) => o.id === id)) twinLines.push(index);
    });
  }
  twins.push(...claimedTwice.keys());
  twinLines.push(...[...claimedTwice.values()].flat());
  if (missing.length === 0 && twins.length === 0) return { ids, ...twinsOf };
  return {
    ids,
    ...twinsOf,
    unclear: {
      lines: [...new Set([...(missing.length > 0 ? open : []), ...twinLines])].sort((a, b) => a - b),
      stored: [...new Set([...missing, ...twins])].sort((a, b) => a.position - b.position),
    },
  };
}

/** What a company lets happen to a line of a quote nobody named (`documents.quote_line_without_id`). */
export const QUOTE_LINE_SETTING = 'documents.quote_line_without_id';
const QUOTE = 'quote';

/**
 * The same decision where a line of a quote may be left behind. `refuse`: it holds the save like anything else that hangs
 * on a line. `allow`: only the price agreed is at stake, so the save goes on and `left` names the lines whose quote is
 * forgotten. What else hangs on such a line still holds the save.
 */
export function succeedAgreedLines(stored: readonly StoredMatchLine[], lines: readonly SentMatchLine[], mode: string): LineSuccession & { left: StoredMatchLine[] } {
  const strict = succeedDraftLines(stored, lines);
  if (strict.unclear === undefined || mode !== 'allow') return { ...strict, left: [] };
  const loose = succeedDraftLines(stored.map((o) => ({ ...o, bills: o.bills.filter((b) => b !== QUOTE) })), lines);
  const kept = new Set(loose.ids);
  return { ...loose, left: loose.unclear !== undefined ? [] : strict.unclear.stored.filter((o) => o.bills.includes(QUOTE) && !kept.has(o.id)) };
}

/** A left line as the answer names it: the price that was agreed, and what its discount took off, that the draft no longer knows. */
export const leftWarning = (left: readonly StoredMatchLine[]): { code: string; lines: { position: number; description: string | null; unitPriceMinor: number; discountMinor?: number }[]; count: number } => ({
  code: 'quote_line_left',
  lines: left.map((o) => ({ position: o.position, description: o.description, unitPriceMinor: o.unitPriceMinor, ...(o.discountMinor === undefined ? {} : { discountMinor: o.discountMinor }) })),
  count: left.length,
});

/** The refusal of a save only its caller can explain. `idKey`: how the verb calls the id of a line. */
export function lineIdsRefusal(unclear: NonNullable<LineSuccession['unclear']>, idKey: 'id' | 'soLineId'): Record<string, unknown> {
  const agreed = unclear.stored.some((o) => o.bills.includes(QUOTE));
  return {
    positions: unclear.lines.map((index) => index + 1),
    stored: unclear.stored.map((o) => ({ [idKey]: o.id, position: o.position, description: o.description, quantityMilli: o.quantityMilli, unitPriceMinor: o.unitPriceMinor, supplyDate: o.supplyDate, bills: o.bills })),
    reason: `these stored lines bill hours or an order, carry the price agreed in a quote, book on their own account or carry a text of their own, and the lines at these positions do not say which line they are (no ${idKey}): send the ${idKey} of every line that stays, and ${idKey} null for a new line. Nothing was changed.`,
    ...(agreed ? { setting: QUOTE_LINE_SETTING, value: 'refuse' } : {}),
  };
}
