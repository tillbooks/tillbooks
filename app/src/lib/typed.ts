/**
 * VALUES TYPED ON A RECORD, from the moment somebody leaves the field until the page has read them back. A value is shown at once;
 * what is typed next rests on what was shown. So a write says what its writer SAW (`Seen`), and `stood` turns that into what the
 * engine should still find: where the value seen was refused meanwhile, the one that stood before it.
 *
 * `part` is the row of the record a value belongs to: the item itself, or one of its warehouses.
 */
export type Values = Readonly<Record<string, unknown>>;
export interface Seen {
  part: string;
  values: Values;
  /** How many refusals had come by then: only a later one can change what was seen. */
  after: number;
}
interface Way {
  part: string;
  values: Values;
  stored: boolean;
}
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export class Typed {
  private ways: Way[] = [];
  private refused: { part: string; field: string; wrote: unknown; stood: unknown }[] = [];

  seen(part: string, values: Values): Seen {
    return { part, values, after: this.refused.length };
  }
  /** What the engine holds where the person saw `seen`. */
  stood({ part, values, after }: Seen): Record<string, unknown> {
    const since = this.refused.slice(after).filter((r) => r.part === part);
    return Object.fromEntries(Object.entries(values).map(([field, saw]) => [field, since.reduceRight<unknown>((now, r) => (r.field === field && same(now, r.wrote) ? r.stood : now), saw)]));
  }
  /** The row with the values on their way in it; the same object when there are none. */
  over<T extends object>(part: string, row: T): T {
    const mine = this.ways.filter((w) => w.part === part);
    return mine.length === 0 ? row : Object.assign({}, row, ...mine.map((w) => w.values));
  }

  enter(part: string, values: Values): Way {
    const way: Way = { part, values, stored: false };
    this.ways = [...this.ways, way];
    return way;
  }
  /** `stood`: it was not stored, and this still stands. */
  end(way: Way, stood: Values | null): void {
    if (stood === null) {
      way.stored = true;
      return;
    }
    this.ways = this.ways.filter((w) => w !== way);
    this.refused = [...this.refused, ...Object.entries(way.values).map(([field, wrote]) => ({ part: way.part, field, wrote, stood: stood[field] ?? null }))];
  }
  /** Those stored by now. They stay until a page has read them back, or it would show the older value once more. */
  stored(): readonly Way[] {
    return this.ways.filter((w) => w.stored);
  }
  read(ways: readonly Way[]): void {
    if (ways.length > 0) this.ways = this.ways.filter((w) => !ways.includes(w));
  }
}
