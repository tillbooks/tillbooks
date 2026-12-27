type Row = Record<string, unknown>;

export interface PriceBook {
  deps: Row;
  workspaceId: string;
  /** One verb in this book; a refusal throws. */
  run: (verb: string, input?: Row) => Row;
  /** The REST twin as the Studio calls it: the answer, refusals included. */
  rest: (verb: string, input: Row) => { status: number; body: Row };
  items: { cable: string; wide: string; box: string; switch: string; cutting: string; drum: string; set: string; draft: string };
  customers: { bau: string; elektro: string; technik: string; import: string; lang: string; gone: string };
  lists: { bau: string; handwerk: string; partner: string; import: string };
}

/** `empty`: a new book without an item. `units`: the setting `items.units`. */
export function priceBook(options?: { location?: string; today?: string; empty?: boolean; units?: boolean }): PriceBook;
