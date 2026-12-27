/**
 * The save of a change to a stored record: `docs/planning/lane-rulings/one-product/contact-save.md` has the rules.
 *
 * What goes out is what stood on the screen at the click, `expected` with it, and the engine decides. A save without a clear
 * answer leaves its fields open: they go out again with every following save, all of them under one key until the books
 * answered one, so that of several saves on their way at most one is written. A value of this form's own found in the books
 * is no conflict, a foreign one stops the save and is shown before the next click.
 */
import type { Err, RestResponse } from './client';
import { saveEnd, type KeptEntry } from './keptEntry';

export type Texts = Readonly<Record<string, string>>;

export interface RecordChange {
  readonly patch: Readonly<Record<string, unknown>>;
  /** Of each field what the form showed as stored. */
  readonly expected: Readonly<Record<string, unknown>>;
}

/**
 * `stored`: the books hold `patch`. `open`: no answer. `refused`: nothing was written; `now` is what the refusal says stands
 * there. `unread`: nothing was written, and a save let go of was found in the books, so they are read before anything else goes out.
 * `elsewhere`: the form is gone, or somebody let the change go meanwhile; the entry knows what is to be known.
 */
export type RecordSaveEnd =
  | { readonly end: 'stored'; readonly patch: RecordChange['patch'] }
  | { readonly end: 'open'; readonly error: Err }
  | { readonly end: 'refused'; readonly error: Err; readonly now: Readonly<Record<string, unknown>> }
  | { readonly end: 'unread' }
  | { readonly end: 'elsewhere' };

export interface RecordSave {
  readonly entry: KeptEntry;
  readonly change: RecordChange;
  /** One comparable text per value, as `useKeptForm` compares them. */
  readonly texts: (values: Readonly<Record<string, unknown>>) => Texts;
  readonly send: (args: RecordChange & { readonly idempotencyKey: string; readonly attempt: number }) => Promise<RestResponse>;
  /** Is the form that saves still there? */
  readonly here: () => boolean;
}

export async function saveRecord({ entry, change, texts, send, here }: RecordSave): Promise<RecordSaveEnd> {
  const { patch } = change;
  if (Object.keys(patch).length === 0) return { end: 'stored', patch };
  let { expected } = change;
  // Once more for the key, once more for the own values, and no more than that in one click.
  let mayRenew = true;
  let mayOwn = true;
  for (;;) {
    const out = entry.sends(texts(patch), texts(expected));
    const response = await entry.flies(send({ patch, expected, idempotencyKey: out.key, attempt: out.n }));
    const answer = saveEnd(response);
    if (entry.isPast(out.n, answer)) return { end: 'elsewhere' };
    if (answer === 'stored') {
      entry.landed(out.n, here());
      return here() ? { end: 'stored', patch } : { end: 'elsewhere' };
    }
    const error = response.body as Err;
    if (answer === 'lost') return here() ? { end: 'open', error } : { end: 'elsewhere' };
    entry.wasRefused(out.n, answer === 'known');
    if (!here()) return { end: 'elsewhere' };
    if (entry.isUnread) return { end: 'unread' };
    if (answer === 'known' && mayRenew) {
      mayRenew = false;
      continue;
    }
    const now = changedIn(error);
    const all = Object.entries(texts(now));
    if (mayOwn && all.length > 0 && all.every(([field, text]) => entry.owns(field, text))) {
      mayOwn = false;
      expected = { ...expected, ...now };
      continue;
    }
    return { end: 'refused', error, now };
  }
}

/** What a `value_changed` refusal says stands in the books, by field. */
function changedIn(error: Err): Record<string, unknown> {
  if (error.error !== 'value_changed' || !Array.isArray(error.changed)) return {};
  return Object.fromEntries((error.changed as { field: string; now: unknown }[]).map(({ field, now }) => [field, now]));
}
