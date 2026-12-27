type Row = Record<string, unknown>;

export interface ItemBook {
  deps: Row;
  workspaceId: string;
  /** One verb in this book; a refusal throws. */
  run: (verb: string, input?: Row) => Row;
  /** The REST twin as the Studio calls it: the answer, refusals included. */
  rest: (verb: string, input: Row) => { status: number; body: Row };
  items: { cable: string; box: string; service: string; draft: string };
  suppliers: string[];
  customers: string[];
}

export function itemBook(options?: { location?: string; today?: string }): ItemBook;
/** Whether the engine calls this verb a write, by its own list. */
export function isWrite(verb: string): boolean;
