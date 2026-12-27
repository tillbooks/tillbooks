/**
 * THE ADDRESS, FROM THE FIRST KEY TO THE BOOK (docs/planning/lane-rulings/profile-address.md). The address is stored as one,
 * and only against the version whose five values stood in front of this person. This file is the whole order of events: a pure
 * function `(state, event) -> (state, what to send)`, one state per company, no React and no clock of its own.
 *
 * No event but a read in `rest` takes a value from the book, so whatever is typed always belongs to a pair of values and
 * version that was drawn. Nothing typed goes away but by «Zurück zu …», Escape or «Gespeicherte lassen».
 */
import { ADDRESS_FIELDS, read, splitTown, type Address, type FieldKey } from './model';

export type AddressField = (typeof ADDRESS_FIELDS)[number];
export type AddressValues = Record<AddressField, string>;
/** Five values and the version the engine named with them. */
export interface Held {
  values: AddressValues;
  version: string;
}
export interface Book extends Held {
  by: string | null;
  at: string | null;
}
/** The engine's refusal of a value, a right or a sign-in. */
export interface Said {
  error: string;
  [key: string]: unknown;
}
/** Why an address waits: a part is missing, a part cannot be read, or the engine's own answer. */
export type Word = { missing: AddressField[] } | { field: AddressField; why: string } | { said: Said };
/** What was typed after an address went out, and whether that is finished too. */
export interface Next {
  values: AddressValues;
  finished: boolean;
}
export interface Sent {
  values: AddressValues;
  seen: string;
}
/** `since`: a read counts only when it began after this moment. */
export interface Rest {
  at: 'rest';
  held: Held | null;
  since: number;
}
export type AddressState =
  | Rest
  /** `judged`: finished once already since the last key. */
  | { at: 'draft'; values: AddressValues; seen: string; back: Rest; word: Word | null; judged: boolean }
  | { at: 'sending'; sent: Sent; next: Next | null; back: Rest }
  /** `since`: the moment it stood there, for the buttons. */
  | { at: 'refused'; mine: AddressValues; book: Book; since: number; word: Word | null }
  | { at: 'unanswered'; sent: Sent; next: Next | null; back: Rest; since: number };

export type Outcome = { kind: 'stored'; version: string } | { kind: 'moved'; book: Book } | { kind: 'refused'; said: Said } | { kind: 'lost' };
export type AddressEvent =
  | { type: 'read'; held: Held; began: number }
  | { type: 'key'; field: AddressField; value: string }
  | { type: 'finish' }
  /** Gone on from the address where only the button stores: typed back to what stood there, nothing waits. */
  | { type: 'left' }
  | { type: 'answer'; sent: Sent; outcome: Outcome; now: number }
  /** Escape in a field, «Zurück zu …». */
  | { type: 'back'; now: number }
  /** The three buttons name the state they were drawn from: a press on an older one does nothing. */
  | { type: 'again' | 'mine' | 'theirs'; of: AddressState; now: number };

export interface Step {
  state: AddressState;
  send: Sent | null;
  /** What stands in the book is no longer known: read it again. */
  reread: boolean;
}

export const START: Rest = { at: 'rest', held: null, since: -Infinity };

export function valuesOfAddress(a: Address | null | undefined): AddressValues {
  return { street: a?.street ?? '', buildingNo: a?.buildingNo ?? '', zip: a?.zip ?? '', town: a?.town ?? '', country: a?.country ?? '' };
}
/** The address the engine names in `address_changed_since`. */
export function bookOf(current: unknown): Book {
  const c = current as { address: Address | null; version: string; at: string | null; by: string | null };
  return { values: valuesOfAddress(c.address), version: c.version, at: c.at, by: c.by };
}
export const sameValues = (a: AddressValues, b: AddressValues): boolean => ADDRESS_FIELDS.every((f) => a[f] === b[f]);
/** Where no country is stored the page draws Switzerland, so that is what a change begins with. */
const begun = (values: AddressValues): AddressValues => ({ ...values, country: values.country === '' ? 'CH' : values.country });

/** The five values the page draws in its fields. */
export function drawn(state: AddressState): AddressValues | null {
  switch (state.at) {
    case 'rest':
      return state.held?.values ?? null;
    case 'draft':
      return state.values;
    case 'refused':
      return state.mine;
    default:
      return (state.next ?? state.sent).values;
  }
}

/** Something typed is not known to be in the book. */
export const waits = (state: AddressState): boolean => state.at !== 'rest';

/** An address needs no house number (the QR-bill leaves it out); the other four parts belong to every one. */
export const missingIn = (values: AddressValues): AddressField[] => ADDRESS_FIELDS.filter((f) => f !== 'buildingNo' && values[f].trim() === '');

/**
 * A finished address: whole and readable, or the word for why not. «8004 Zürich» in the postcode is taken apart before a part
 * is missed, never over a town somebody typed. A postcode of Switzerland or Liechtenstein has four digits.
 */
function judge(raw: AddressValues, before: AddressValues | null): { values: AddressValues; word: Word | null } {
  const split = splitTown(raw.zip, raw.country);
  const values = { ...raw, ...(split !== null && ['', before?.town, split.town].includes(raw.town.trim()) ? split : {}) };
  for (const field of ADDRESS_FIELDS) {
    const r = read(field as FieldKey, values[field]);
    if ('why' in r) return { values, word: { field, why: r.why } };
    values[field] = r.value;
  }
  if (['CH', 'LI'].includes(values.country) && values.zip !== '') {
    values.zip = values.zip.replace(/^(?:CH|LI|FL)[- ]?(?=\d)/i, '');
    if (!/^\d{4}$/.test(values.zip)) return { values, word: { field: 'zip', why: 'zip' } };
  }
  const missing = missingIn(values);
  return { values, word: missing.length > 0 ? { missing } : null };
}

const stay = (state: AddressState): Step => ({ state, send: null, reread: false });
const go = (sent: Sent, next: Next | null, back: Rest): Step => ({ state: { at: 'sending', sent, next, back }, send: sent, reread: false });

/** A draft that is finished: out it goes, or it says what is wrong, or there is nothing to store. */
function finish(values: AddressValues, seen: string, back: Rest): Step {
  const j = judge(values, back.held?.values ?? null);
  if (j.word !== null) return stay({ at: 'draft', values: j.values, seen, back, word: j.word, judged: true });
  if (back.held !== null && sameValues(j.values, back.held.values)) return { state: back, send: null, reread: true };
  return go({ values: j.values, seen }, null, back);
}

function answered(state: Extract<AddressState, { at: 'sending' }>, outcome: Outcome, now: number): Step {
  const { sent, next, back } = state;
  switch (outcome.kind) {
    case 'stored': {
      const rest: Rest = { at: 'rest', held: { values: sent.values, version: outcome.version }, since: now };
      if (next === null) return stay(rest);
      return next.finished ? finish(next.values, outcome.version, rest) : stay({ at: 'draft', values: next.values, seen: outcome.version, back: rest, word: null, judged: false });
    }
    case 'moved':
      return stay({ at: 'refused', mine: next?.values ?? sent.values, book: outcome.book, since: now, word: null });
    case 'lost':
      return stay({ at: 'unanswered', sent, next, back, since: now });
    default: {
      // What was typed since may be the repair: if it is another address and finished, it goes.
      if (next !== null && next.finished && !sameValues(judge(next.values, back.held?.values ?? null).values, sent.values)) return finish(next.values, sent.seen, back);
      return stay({ at: 'draft', values: next?.values ?? sent.values, seen: sent.seen, back, word: { said: outcome.said }, judged: next === null || next.finished });
    }
  }
}

export function step(state: AddressState, event: AddressEvent): Step {
  switch (event.type) {
    case 'read':
      return stay(state.at === 'rest' && event.began > state.since ? { ...state, held: event.held } : state);

    case 'key': {
      const put = (values: AddressValues): AddressValues => ({ ...values, [event.field]: event.value });
      switch (state.at) {
        case 'rest':
          return state.held === null ? stay(state) : stay({ at: 'draft', values: put(begun(state.held.values)), seen: state.held.version, back: state, word: null, judged: false });
        case 'draft':
          return stay({ ...state, values: put(state.values), word: null, judged: false });
        case 'refused':
          return stay({ ...state, mine: put(state.mine), word: null });
        default:
          return stay({ ...state, next: { values: put((state.next ?? state.sent).values), finished: false } });
      }
    }

    case 'finish':
      switch (state.at) {
        case 'draft':
          return state.judged ? stay(state) : finish(state.values, state.seen, state.back);
        case 'sending':
          return stay(state.next === null ? state : { ...state, next: { ...state.next, finished: true } });
        case 'unanswered':
          return state.next === null || state.next.finished ? stay(state) : go(state.sent, { ...state.next, finished: true }, state.back);
        default:
          return stay(state);
      }

    case 'left':
      return state.at === 'draft' && state.back.held !== null && sameValues(state.values, begun(state.back.held.values)) ? { state: state.back, send: null, reread: true } : stay(state);

    case 'answer':
      return state.at === 'sending' && state.sent === event.sent ? answered(state, event.outcome, event.now) : stay(state);

    case 'back':
      switch (state.at) {
        case 'draft':
          return { state: state.back, send: null, reread: true };
        case 'sending':
          return stay({ ...state, next: null });
        case 'unanswered':
          return { state: { ...state.back, since: event.now }, send: null, reread: true };
        default:
          return stay(state);
      }

    case 'again':
      if (event.of !== state) return stay(state);
      // The same once more first, it may be stored already; then what was typed since. The press means what stands in the fields.
      if (state.at === 'unanswered') return go(state.sent, state.next === null ? null : { ...state.next, finished: true }, state.back);
      return state.at === 'draft' && state.word !== null && 'said' in state.word ? finish(state.values, state.seen, state.back) : stay(state);

    case 'mine': {
      if (event.of !== state || state.at !== 'refused') return stay(state);
      const rest: Rest = { at: 'rest', held: state.book, since: state.since };
      const j = judge(state.mine, state.book.values);
      if (j.word !== null) return stay({ ...state, mine: j.values, word: j.word });
      return sameValues(j.values, state.book.values) ? stay(rest) : go({ values: j.values, seen: state.book.version }, null, rest);
    }

    case 'theirs':
      return stay(event.of === state && state.at === 'refused' ? { at: 'rest', held: state.book, since: state.since } : state);
  }
}
