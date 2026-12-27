/**
 * The blocks of a text between an opening and the first closing mark behind it (D361), as `open[\s\S]*?close` finds
 * them, in one walk. The pattern looks for the closing mark again from every opening one, so a file of openings without
 * an end takes time that grows with its square: 2 MB of `<PmtInf>` held the process for minutes. Here the first opening
 * without an end ends the search, because no later one can have an end either.
 *
 * `open` and `close` carry the flag `g`. A block may hold openings of its own: they belong to it.
 */
export interface Block {
  /** Where the opening mark starts and the closing one ends. */
  start: number;
  end: number;
  /** What the opening mark matched, for its groups. */
  open: RegExpExecArray;
  inner: string;
}

export function* blocksBetween(text: string, open: RegExp, close: RegExp): Generator<Block> {
  for (let at = 0; ; ) {
    open.lastIndex = at;
    const first = open.exec(text);
    if (first === null) return;
    const from = first.index + first[0].length;
    close.lastIndex = from;
    const last = close.exec(text);
    if (last === null) return;
    at = last.index + last[0].length;
    yield { start: first.index, end: at, open: first, inner: text.slice(from, last.index) };
  }
}

/** The blocks as they stand, marks included, and the text without them. */
export function cutBlocks(text: string, open: RegExp, close: RegExp): { blocks: string[]; rest: string } {
  const blocks: string[] = [];
  let rest = '';
  let at = 0;
  for (const block of blocksBetween(text, open, close)) {
    blocks.push(text.slice(block.start, block.end));
    rest += text.slice(at, block.start);
    at = block.end;
  }
  return { blocks, rest: rest + text.slice(at) };
}
