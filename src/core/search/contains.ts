/**
 * «Does this text hold that one», in time that grows with the two lengths ADDED, never multiplied (D361, piece 2).
 *
 * `String.includes` compares a long needle again at almost every place of a text made of repeats: 300 texts of 20,000
 * signs and a needle of 10,000 took over ten seconds. A search limit at the door does not reach every such needle,
 * because some are stored (a view, a report, the condition of an automation) or are data themselves (a reference on a
 * bill). So every place in `src/` that looks for a text that is not TILL's own asks here
 * (`test/search/contains.test.mjs` holds the list of the others). Same answer as `includes`.
 *
 * `LIKE` in SQL has the same weakness and cannot be repaired here: its searches are held by `searchLimit.ts`.
 */
const SHORT_NEEDLE = 64;

let last: { needle: string; back: Int32Array } | undefined;

/** How far the needle still fits after a miss behind its first `i + 1` signs (Knuth, Morris, Pratt). Kept for the next text. */
function backOf(needle: string): Int32Array {
  if (last?.needle === needle) return last.back;
  const back = new Int32Array(needle.length);
  for (let i = 1, k = 0; i < needle.length; i += 1) {
    while (k > 0 && needle.charCodeAt(i) !== needle.charCodeAt(k)) k = back[k - 1]!;
    if (needle.charCodeAt(i) === needle.charCodeAt(k)) k += 1;
    back[i] = k;
  }
  last = { needle, back };
  return back;
}

/** Every place the needle stands at, from the left, overlapping ones too, in one walk over the text. */
export function* placesOfText(text: string, needle: string): Generator<number> {
  if (needle.length === 0 || text.length < needle.length) return;
  const back = backOf(needle);
  for (let i = 0, k = 0; i < text.length; i += 1) {
    const sign = text.charCodeAt(i);
    while (k > 0 && sign !== needle.charCodeAt(k)) k = back[k - 1]!;
    if (sign === needle.charCodeAt(k)) k += 1;
    if (k === needle.length) {
      yield i - k + 1;
      k = back[k - 1]!;
    }
  }
}

/** The first place at or after `from`, or -1. */
export function indexOfText(text: string, needle: string, from = 0): number {
  if (needle.length <= SHORT_NEEDLE) return text.indexOf(needle, from);
  const first = placesOfText(from === 0 ? text : text.slice(from), needle).next();
  return first.done === true ? -1 : first.value + from;
}

export const containsText = (text: string, needle: string): boolean => indexOfText(text, needle) !== -1;
