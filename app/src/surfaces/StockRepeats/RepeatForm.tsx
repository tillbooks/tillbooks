/**
 * The form of a repeat, docked at the right (the owner's pick of 25.12.2026). It has no save button (S23).
 *
 * It invents no way to store: it stands on the Studio's two shared ones.
 *  - A STORED repeat goes over the desk of its record (`lib/desk.ts`), as the fields of the item page do. A value somebody
 *    leaves stands on the page at once and goes out with what its writer saw, as `expected`; the writes of one repeat go one
 *    after the other; the desk lives as long as the app, so a form that closes loses neither a running write nor how it
 *    ended. A value that was not stored leaves its field: the form shows again what is, and the foot says why. So does a value
 *    somebody else changed meanwhile (`value_changed`). «Beenden» and «Wieder öffnen» (behind «Mehr») go the same way, in
 *    the same order.
 *  - A NEW repeat is a kept entry (`lib/useKeptForm.ts`): what is typed is found again, and every save of it carries the
 *    entry's one key, so it is written down at most once however many answers get lost. It is written down as soon as
 *    `stock_repeat_save` has what it needs; until then the foot says what is still missing. Once written down, the same
 *    form goes on as that repeat's, with the fields where they stood.
 *
 * Only days not booked yet follow a change.
 */
import { useEffect, useId, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';

import { formatDate, useT } from '../../i18n';
import { DateField } from '../../components/DateField';
import { Field } from '../../components/Field';
import { IconButton } from '../../components/IconButton';
import { KeptMark } from '../../components/KeptMark';
import { OverflowMenu } from '../../components/OverflowMenu';
import { Select } from '../../components/Select';
import { VOCABULARY, WarnTriangleGlyph } from '../../components/icons';
import { Tooltip } from '../../components/Tooltip';
import { refusalText } from '../../components/states';
import { firstInvalidOrField, hasOpenPopup, useFocusTrap } from '../../components/useFocusTrap';
import { useMedia } from '../../lib/useMedia';
import { Fix, Locked } from './DayPanel';
import { isErr, type Err, type RestResponse } from '../../lib/client';
import type { KeptEntry } from '../../lib/keptEntry';
import { useClient } from '../../lib/client-context';
import { deskOf, RECORD, type Desk } from '../../lib/desk';
import { parseFrancsToMinor, parseStockQty } from '../../lib/stockInput';
import { useBeside, useDesk, useDeskNow, useDeskRead } from '../../lib/useDesk';
import { useKept, useKeptDay, useKeptForm } from '../../lib/useKeptForm';
import { addDays, parseRepeat, REPEAT_KINDS, REPEAT_UNITS, seriesDays, type Repeat, type RepeatKind, type RepeatUnit } from './repeats';

export interface ItemOption {
  id: string;
  name: string;
  unit: string | null;
}
export interface PlaceOption {
  id: string;
  name: string;
}

/** What the page is told by a form, also by one that has closed meanwhile. */
export interface FormTells {
  /** The books may have changed: the lists are read again. */
  onSaved: () => void;
  /** A new repeat is written down. `here`: its form still stands. */
  onCreated: (repeat: Repeat, here: boolean) => void;
  /** Ended or opened again. */
  onEnded: (name: string, reopened: boolean, undo: () => Promise<boolean>) => void;
  /** Something was refused and its form is gone: the page says it. `repeatId` null for a new one. */
  onRefusedUnseen: (what: 'save' | 'end' | 'reopen', name: string, why: string, repeatId: string | null) => void;
  /** The form was closed with an edit that cannot be sent because something is missing. */
  onUnsendable: (name: string, missing: readonly string[], repeatId: string | null) => void;
}

interface FormLine {
  itemId: string;
  qty: string;
  cost: string;
}
interface FormState {
  name: string;
  kind: RepeatKind;
  locationId: string;
  toLocationId: string;
  every: string;
  unit: RepeatUnit;
  /** '' is none. */
  startOn: string;
  endOn: string;
  lines: FormLine[];
}

/** A line as the engine holds it and compares it. */
interface StoredLine {
  itemId: string;
  qty: number;
  unitCostMinor: number | null;
}
/** The values of a repeat this form changes, as `stock_repeat_save` takes them and `expected` names them. */
interface Stored {
  name: string;
  kind: RepeatKind;
  locationId: string;
  toLocationId: string | null;
  every: number;
  unit: RepeatUnit;
  startOn: string;
  endOn: string | null;
  lines: StoredLine[];
}
const FIELDS = ['name', 'kind', 'locationId', 'toLocationId', 'every', 'unit', 'startOn', 'endOn', 'lines'] as const;
type StoredField = (typeof FIELDS)[number];
/** The one part of the record these values belong to (`lib/typed.ts`). */
const PART = 'repeat';

const francs = (minor: number | null): string => (minor === null ? '' : (minor / 100).toFixed(2));
const lineOf = (l: { itemId: string; qty: number; unitCostMinor?: number | null }): StoredLine => ({ itemId: l.itemId, qty: l.qty, unitCostMinor: l.unitCostMinor ?? null });

const storedOf = (r: Repeat): Stored => ({
  name: r.name,
  kind: r.kind,
  locationId: r.locationId,
  toLocationId: r.toLocationId,
  every: r.every,
  unit: r.unit,
  startOn: r.startOn,
  endOn: r.endOn,
  lines: r.lines.map(lineOf),
});

const stateOf = (s: Stored): FormState => ({
  name: s.name,
  kind: s.kind,
  locationId: s.locationId,
  toLocationId: s.toLocationId ?? '',
  every: String(s.every),
  unit: s.unit,
  startOn: s.startOn,
  endOn: s.endOn ?? '',
  lines: s.lines.map((l) => ({ itemId: l.itemId, qty: String(l.qty), cost: francs(l.unitCostMinor) })),
});

/** The values a form holds, as the engine takes them, or the words for what is still missing. */
function valuesOf(s: FormState): { missing: string[] } | { values: Stored } {
  const missing: string[] = [];
  if (s.name.trim() === '') missing.push('missingName');
  if (s.locationId === '') missing.push('missingPlace');
  if (s.kind === 'transfer' && (s.toLocationId === '' || s.toLocationId === s.locationId)) missing.push('missingTo');
  if (s.lines.length === 0) missing.push('missingItems');
  const every = parseStockQty(s.every);
  const lines = s.lines.map((l) => ({ itemId: l.itemId, qty: parseStockQty(l.qty), cost: l.cost.trim() === '' ? null : parseFrancsToMinor(l.cost) }));
  if (s.lines.length > 0 && lines.some((l) => l.qty === null || l.qty < 1)) missing.push('missingQty');
  // A cost that is no amount is not «no cost»: it is said, never dropped.
  if (s.kind === 'receipt' && s.lines.some((l) => l.cost.trim() !== '' && parseFrancsToMinor(l.cost) === null)) missing.push('missingCost');
  if (every === null || every < 1) missing.push('missingEvery');
  if (s.startOn === '') missing.push('missingStart');
  if (missing.length > 0 || every === null) return { missing };
  return {
    values: {
      name: s.name.trim(),
      kind: s.kind,
      locationId: s.locationId,
      toLocationId: s.kind === 'transfer' ? s.toLocationId : null,
      every,
      unit: s.unit,
      startOn: s.startOn,
      endOn: s.endOn === '' ? null : s.endOn,
      // Only a receipt has a cost.
      lines: lines.map((l) => ({ itemId: l.itemId, qty: l.qty as number, unitCostMinor: s.kind === 'receipt' ? l.cost : null })),
    },
  };
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const WORDS = { own: 'stockRepeats.errors' } as const;
/** On the desk while «Beenden» or «Wieder öffnen» is on its way: chosen again, also in a form opened anew, it goes once. */
const ENDING = 'stockRepeats.ending';

/** A new repeat on its way: what went out, and the form that hears the answer (the newest one that shows its entry). */
interface Flight {
  sent: FormState;
  name: string;
  answer: Promise<RestResponse>;
  taker: object;
}
const flights = new WeakMap<KeptEntry, Flight>();

/** Nobody draws this desk's line on this page: what it would say, the form or the page has said. */
function quiet(desk: Desk): void {
  for (let line = desk.now().line; line !== null; line = desk.now().line) desk.close(line.id);
}

function useHere(): { readonly current: boolean } {
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  return here;
}

/** Of each field somebody is typing in: what stood on the page when its typing began, and how many refusals had come by then. */
type Began = ReadonlyMap<StoredField, { value: unknown; after: number }>;

/**
 * Hands the values of a repeat to its desk: only what differs from `row` (what stood on the page) goes out, each with the value it
 * takes the place of. Null: nothing differs. Else whether it was refused and what it sent, once the write has ended and the page has read again.
 */
function store(
  desk: Desk,
  repeatId: string,
  row: Stored,
  values: Stored,
  act: { name: string; why: (e: Err) => string; stands: () => boolean },
  /** A write says what its writer SAW: of a field typed in, what stood there when the typing began; of any other, what stands now. */
  began: Began = new Map(),
): Promise<{ refused: Err | null; changes: readonly StoredField[] }> | null {
  const patch = Object.fromEntries(FIELDS.filter((f) => !same(values[f], row[f])).map((f) => [f, values[f]])) as Partial<Stored>;
  const changes = Object.keys(patch) as StoredField[];
  if (changes.length === 0) return null;
  // A second place and a cost belong to a kind: the kind they were typed for is part of what this form saw.
  const leans = typeof patch.toLocationId === 'string' || (patch.lines ?? []).some((l) => l.unitCostMinor !== null);
  // What was seen earlier is brought to now: a write of this form refused since then never stood, so what it replaced counts.
  const sawOf = (f: StoredField): unknown => {
    const at = began.get(f);
    return at === undefined ? row[f] : desk.typed.stood({ part: PART, values: { [f]: at.value }, after: at.after })[f];
  };
  const saw = Object.fromEntries([...changes, ...(leans && !('kind' in patch) ? (['kind'] as const) : [])].map((f) => [f, sawOf(f)]));
  return desk
    .put({
      ...act,
      values: patch,
      seen: desk.typed.seen(PART, saw),
      store: async ({ key, send, expected }) => {
        const res = await send('stock_repeat_save', { repeatId, ...patch, expected, idempotencyKey: key });
        return isErr(res as Err) ? (res as Err) : null;
      },
    })
    .then(({ refused }) => {
      quiet(desk);
      return { refused, changes };
    });
}

export function RepeatForm({
  repeat,
  today,
  items,
  places,
  canWrite,
  workspaceId,
  tells,
  closer,
  onClose,
}: {
  /** The repeat that is open; null writes down a new one, and the form goes on as that repeat's once it is written down. */
  repeat: Repeat | null;
  today: string;
  items: readonly ItemOption[];
  places: readonly PlaceOption[];
  canWrite: boolean;
  workspaceId: string;
  tells: FormTells;
  /** How the page closes this form when another one takes its place. */
  closer: MutableRefObject<(() => void) | null>;
  onClose: () => void;
}) {
  const t = useT();
  const client = useClient();
  const here = useHere();
  const told = useRef(tells);
  told.current = tells;
  const id = repeat?.id ?? null;
  const [error, setError] = useState<Err | null>(null);
  const [said, setSaid] = useState(false);
  const [moved, setMoved] = useState<string | null>(null);
  const why = (e: Err) => refusalText(t, e, { ...WORDS, params: { on: typeof e.on === 'string' ? formatDate(e.on) : '' } });

  // --- a stored repeat: over the desk of its record ---
  const desk = useDesk('stock_repeat', id ?? '', workspaceId);
  const beside = useBeside(desk);
  useDeskNow(desk);
  // Read for the desk's version: after every write of this repeat, whoever sent it.
  const read = useDeskRead<Repeat>(desk, id === null ? null : JSON.stringify(['stock_repeat', id]), async () => {
    const res = await client.call('stock_repeat_list', { workspaceId, repeatId: id });
    if (isErr(res.body)) return res.body;
    return parseRepeat(res.body) ?? ({ ok: false, error: 'transport_error' } as Err);
  });
  /** The fields as the books hold them, as far as this form knows; the days come with the page's list. */
  const books = repeat === null ? null : read.value !== null && read.value.id === repeat.id ? read.value : repeat;
  /** What stands on the page: what is stored, and over it what is on its way. */
  const row = books === null ? null : desk.typed.over(PART, storedOf(books));
  /** What is being typed in a stored repeat and was not handed over yet. */
  const [draft, setDraft] = useState<Partial<FormState>>({});
  /** Of each field in the draft, what stood on the page when its typing began. */
  const began = useRef(new Map<StoredField, { value: unknown; after: number }>());
  /** Typed while the repeat was being written down: handed over as soon as the form is that repeat's. */
  const [carried, setCarried] = useState(false);
  // A form opened on a stored repeat types nothing over what the page's list said some time ago: it waits for its own reading.
  const [openedStored] = useState(repeat !== null);
  const unread = openedStored && read.value === null && read.error === null;

  // --- a new repeat: a kept entry with one key ---
  const kept = useKeptForm(workspaceId, 'stockRepeats.new', { onAct: () => setError(null) });
  const [name, setName] = useKept(kept, 'name', '');
  const [kind, setKind] = useKept<RepeatKind>(kept, 'kind', 'issue');
  const [locationId, setLocationId, seedLocationId] = useKept(kept, 'locationId', places[0]?.id ?? '');
  const [toLocationId, setToLocationId] = useKept(kept, 'toLocationId', '');
  const [every, setEvery] = useKept(kept, 'every', '1');
  const [unit, setUnit] = useKept<RepeatUnit>(kept, 'unit', 'week');
  const [startOn, setStartOn] = useKeptDay(kept, 'startOn', addDays(today, 1));
  const [endOn, setEndOn] = useKept(kept, 'endOn', '');
  const [lines, setLines] = useKept<FormLine[]>(kept, 'lines', []);
  const set: { [F in keyof FormState]: (value: FormState[F]) => void } = { name: setName, kind: setKind, locationId: setLocationId, toLocationId: setToLocationId, every: setEvery, unit: setUnit, startOn: setStartOn, endOn: setEndOn, lines: setLines };
  // The places are read after the page: the first one stands in the field, as nobody's entry.
  const firstPlace = places[0]?.id ?? '';
  useEffect(() => {
    if (firstPlace !== '') seedLocationId(firstPlace);
  }, [firstPlace, seedLocationId]);
  /** This form, for a save that outlives it. */
  const [me] = useState(() => ({}));
  /** Somebody typed in the new form. */
  const typed = useRef(false);

  const form: FormState = row === null ? { name, kind, locationId, toLocationId, every, unit, startOn, endOn, lines } : { ...stateOf(row), ...draft };
  /** What stands in the fields now, also for an answer that comes before the next drawing. */
  const latest = useRef(form);
  latest.current = form;

  const closed = books?.closed === true;
  /** «Ab» set to a day that is booked already, or to one before it: it does not go in, and the form offers the day after. */
  const [tooEarly, setTooEarly] = useState(false);
  // While «Beenden» or «Wieder öffnen» is on its way nothing is typed: it would belong to neither state.
  const [endingNow, setEndingNow] = useState(false);
  const locked = !canWrite || closed || unread || endingNow || desk.open.has(ENDING);
  const lastBooked = useMemo(() => (repeat === null ? null : (repeat.handled.filter((h) => h.status === 'booked').at(-1)?.on ?? null)), [repeat]);

  /** A change of the stored repeat goes to its desk. False: something is missing, and nothing went out. */
  const handStored = (state: FormState, stood: Stored, repeatId: string): boolean => {
    const made = valuesOf(state);
    if ('missing' in made) return false;
    const saw = began.current;
    began.current = new Map();
    setDraft({});
    const title = made.values.name;
    const ended = store(desk, repeatId, stood, made.values, { name: `${t('stockRepeats.form.title')} ${title}`, why, stands: () => here.current }, saw);
    void ended?.then(({ refused, changes }) => {
      told.current.onSaved();
      if (refused === null) {
        if (here.current) setSaid(true);
      } else if (here.current) {
        setError(refused);
        setMoved(null);
        // A value that was not stored leaves its field, also where somebody typed on in it meanwhile (the lines are one value).
        setDraft((d) => {
          for (const f of changes) began.current.delete(f);
          return Object.fromEntries(Object.entries(d).filter(([f]) => !changes.includes(f as StoredField))) as Partial<FormState>;
        });
      } else told.current.onRefusedUnseen('save', title, why(refused), repeatId);
    });
    return true;
  };

  /** The answer to a new repeat on its way. Only the form that holds it by then hears it: the one that sent it, or one opened on the same entry since. */
  const answered = (flight: Flight, res: RestResponse) => {
    if (flight.taker !== me || flights.get(kept.entry) !== flight) return;
    flights.delete(kept.entry);
    told.current.onSaved();
    const made = isErr(res.body) ? null : parseRepeat(res.body);
    if (made === null) {
      const refused: Err = isErr(res.body) ? res.body : { ok: false, error: 'transport_error' };
      if (here.current) setError(refused);
      else told.current.onRefusedUnseen('save', flight.name, why(refused), null);
      return;
    }
    // What was typed while it was written down is a change of the repeat that now exists, never a second one: the entry is
    // stored, whatever stands in its fields by now, so a later «Neu» starts empty.
    const now = latest.current;
    kept.entry.isStored();
    const on = Object.fromEntries((Object.keys(flight.sent) as (keyof FormState)[]).filter((f) => !same(now[f], flight.sent[f])).map((f) => [f, now[f]])) as Partial<FormState>;
    const typedOn = Object.keys(on).length > 0;
    if (here.current) {
      setError(null);
      setDraft(on);
      setCarried(typedOn);
      setSaid(!typedOn);
      return told.current.onCreated(made, true);
    }
    told.current.onCreated(made, false);
    if (!typedOn) return;
    const wanted = valuesOf(now);
    if ('missing' in wanted) return told.current.onUnsendable(now.name.trim(), wanted.missing, made.id);
    const title = wanted.values.name;
    const at = deskOf(client, { book: workspaceId, kind: 'stock_repeat', id: made.id });
    void store(at, made.id, storedOf(made), wanted.values, { name: `${t('stockRepeats.form.title')} ${title}`, why, stands: () => false })?.then(({ refused }) => {
      told.current.onSaved();
      if (refused !== null) told.current.onRefusedUnseen('save', title, why(refused), made.id);
    });
  };
  const hears = useRef(answered);
  hears.current = answered;
  // Opened on an entry whose save is still on its way (its form was closed meanwhile): this form takes the answer over.
  useEffect(() => {
    const flight = flights.get(kept.entry);
    if (flight === undefined || repeat !== null) return;
    flight.taker = me;
    void flight.answer.then((res) => hears.current(flight, res));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kept.entry]);

  /** The new repeat is written down when the verb has what it needs. One call at a time, each under the entry's one key. */
  const handNew = (state: FormState): boolean => {
    const made = valuesOf(state);
    if ('missing' in made) return false;
    if (flights.has(kept.entry)) return true;
    const { values } = made;
    const answer = client.call('stock_repeat_save', { workspaceId, ...values, lines: values.lines.map(({ unitCostMinor, ...l }) => (unitCostMinor === null ? l : { ...l, unitCostMinor })), idempotencyKey: kept.key() });
    const flight: Flight = { sent: state, name: values.name, answer, taker: me };
    flights.set(kept.entry, flight);
    void answer.then((res) => hears.current(flight, res));
    return true;
  };

  const hand = (state: FormState): boolean => (row === null || id === null ? handNew(state) : handStored(state, row, id));

  // The form has become the repeat's: what was typed meanwhile is handed over, if it can be sent.
  useEffect(() => {
    if (!carried || row === null) return;
    setCarried(false);
    hand(form);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [carried, row === null]);

  /** Takes a change into the form, and hands it over when `send` says the field is left or chosen. */
  const change = (patch: Partial<FormState>, send: boolean) => {
    setError(null);
    setSaid(false);
    if (row === null) {
      for (const [field, value] of Object.entries(patch)) (set[field as keyof FormState] as (v: unknown) => void)(value);
      typed.current = true;
      latest.current = { ...latest.current, ...patch };
    } else {
      const { after } = desk.typed.seen(PART, {});
      for (const f of Object.keys(patch) as StoredField[]) if (!began.current.has(f)) began.current.set(f, { value: row[f], after });
      setDraft({ ...draft, ...patch });
    }
    if (send && !locked) hand({ ...form, ...patch });
  };
  const dirty = () => (row === null ? typed.current : Object.keys(draft).length > 0);
  const leave = () => {
    if (!locked && dirty()) hand(form);
  };

  /** Another start; an end before it falls away. */
  const startsOn = (day: string): Partial<FormState> => ({ startOn: day, ...(form.endOn !== '' && form.endOn < day ? { endOn: '' } : {}) });

  /**
   * Another rhythm starts after the last booked day (`stock_repeat_booked`), so «Ab» moves by itself: to the first day
   * after it that nobody booked or left out, so no due day is lost. Typed back to the rhythm that stands, «Ab» goes back too.
   */
  const rhythm = (patch: Partial<FormState>, send: boolean) => {
    const next = { ...form, ...patch };
    if (repeat === null || row === null || lastBooked === null) return change(patch, send);
    const sameRhythm = parseStockQty(next.every) === row.every && next.unit === row.unit;
    if (sameRhythm) {
      setMoved(null);
      return change(moved === null ? patch : { ...patch, startOn: row.startOn, endOn: row.endOn ?? '' }, send);
    }
    if (next.startOn !== '' && next.startOn <= lastBooked) {
      const from = repeat.dueDays.find((d) => d > lastBooked) ?? repeat.nextOn ?? addDays(lastBooked, 1);
      setMoved(lastBooked);
      return change({ ...patch, ...startsOn(from) }, send);
    }
    return change(patch, send);
  };

  /** «Beenden» and «Wieder öffnen»: over the desk, behind the changes that are on their way. Chosen twice, it goes once. */
  const end = (reopen: boolean): Promise<boolean> => {
    if (row === null || id === null || desk.open.has(ENDING)) return Promise.resolve(false);
    // What stands in the fields goes first; what cannot be sent stays, and the foot says what is missing.
    if (!reopen && !locked && dirty() && !hand(form)) return Promise.resolve(false);
    desk.open.set(ENDING, true);
    setEndingNow(true);
    const title = row.name;
    return beside({
      name: `${t(reopen ? 'stockRepeats.form.reopen' : 'stockRepeats.form.end')} ${title}`,
      why,
      order: RECORD,
      act: async ({ key, send }) => {
        const res = await send('stock_repeat_close', { repeatId: id, ...(reopen ? { reopen: true } : {}), idempotencyKey: key });
        return isErr(res as Err) ? { refused: res as Err } : { done: null };
      },
    }).then((ended) => {
      desk.open.delete(ENDING);
      if (here.current) setEndingNow(false);
      quiet(desk);
      told.current.onSaved();
      if (!('refused' in ended)) told.current.onEnded(title, reopen, () => end(true));
      else if (here.current) setError(ended.refused);
      else told.current.onRefusedUnseen(reopen ? 'reopen' : 'end', title, why(ended.refused), id);
      return !('refused' in ended);
    });
  };

  /**
   * The form closes at once, always. What stands in its fields is handed over first; what cannot be sent because something is
   * missing is said by the page, since the form is gone. A new repeat that is on its way takes what was typed after it along.
   */
  const askClose = () => {
    if (!locked && dirty() && !hand(form) && !flights.has(kept.entry)) {
      const made = valuesOf(form);
      tells.onUnsendable(form.name.trim(), 'missing' in made ? made.missing : [], id);
    }
    onClose();
  };

  // Another form that opens in this one's place closes it first, as the cross does.
  useEffect(() => {
    closer.current = askClose;
    return () => {
      closer.current = null;
    };
  });

  const made = valuesOf(form);
  const missing = 'missing' in made ? made.missing : [];
  const foot = (
    <Foot
      error={error === null ? null : why(error)}
      missing={canWrite && !closed ? missing : []}
      stored={row !== null && said && Object.keys(draft).length === 0}
      more={
        row === null ? null : closed ? (
          canWrite ? (
            <button type="button" className="btn btn--secondary" onClick={() => end(true)}>
              {t('stockRepeats.form.reopen')}
            </button>
          ) : (
            <Locked label={t('stockRepeats.form.reopen')} reason={t('stockRepeats.day.noRight')} />
          )
        ) : canWrite ? (
          <OverflowMenu label={t('stockRepeats.form.more')} align="start" items={[{ key: 'end', label: t('stockRepeats.form.end'), onSelect: () => end(false) }]} />
        ) : null
      }
    />
  );
  return (
    <Dock title={row === null ? t('stockRepeats.form.titleNew') : t('stockRepeats.form.title')} fresh={row === null} mark={row === null ? <KeptMark form={kept} /> : null} onClose={askClose} foot={foot}>
      <div {...(row === null ? kept.mark : {})}>
        <Fields
          form={form}
          locked={locked}
          ended={closed && canWrite}
          today={today}
          items={items}
          places={places}
          names={books?.lines ?? []}
          moved={moved}
          change={change}
          rhythm={rhythm}
          leave={leave}
          onStart={(day) => {
            // The days up to the last booked one are the books': another start comes after it.
            const early = lastBooked !== null && day !== null && day <= lastBooked && day !== row?.startOn;
            setTooEarly(early);
            if (early) return;
            setMoved(null);
            change(day === null ? { startOn: '' } : startsOn(day), day !== null);
          }}
          early={
            tooEarly && lastBooked !== null && !locked ? (
              <Fix
                hard
                onPress={() => {
                  setTooEarly(false);
                  setMoved(null);
                  change(startsOn(addDays(lastBooked, 1)), true);
                }}
              >
                {t('stockRepeats.form.startBooked', { date: formatDate(lastBooked), next: formatDate(addDays(lastBooked, 1)) })}
              </Fix>
            ) : null
          }
        />
      </div>
    </Dock>
  );
}

// --- what both show --------------------------------------------------------------------------------------------------------------

/**
 * Where the form stands: at the right edge, the page staying in use beside it (a wide window makes room, a narrower one lets it lie over
 * the list). On a phone it is a full sheet and holds the keyboard. Escape and the cross close it; the focus goes back to what opened it.
 */
function Dock({ title, fresh, mark, onClose, foot, children }: { title: string; fresh: boolean; mark: ReactNode; onClose: () => void; foot: ReactNode; children: ReactNode }) {
  const t = useT();
  const sheet = useMedia('(max-width: 719px)');
  const dock = useRef<HTMLDivElement | null>(null);
  const shut = useRef(onClose);
  shut.current = onClose;
  useFocusTrap(dock, { onEscape: onClose, active: sheet, initialFocus: firstInvalidOrField });
  useEffect(() => {
    if (sheet) return undefined;
    const node = dock.current;
    if (node === null) return undefined;
    // A new repeat starts at its name; of one that stands, nobody knows yet which field it is about.
    if (!node.contains(document.activeElement)) (fresh ? firstInvalidOrField(node) : node).focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => {
      const at = e.target instanceof Element ? e.target : null;
      // Only from within the form, or from nowhere: what else is open on the page hears its own Escape.
      if (e.key !== 'Escape' || e.defaultPrevented || (at !== document.body && !node.contains(at)) || hasOpenPopup(node) || at?.closest('[data-holds-escape]') != null) return;
      e.preventDefault();
      shut.current();
    };
    document.addEventListener('keydown', key, true);
    return () => document.removeEventListener('keydown', key, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheet]);
  return (
    <div ref={dock} className="stock-repeats__dock" role="dialog" aria-modal={sheet || undefined} aria-label={title} tabIndex={-1}>
      <header className="stock-repeats__dockHead">
        <h2>{title}</h2>
        {mark}
        <IconButton icon="close" small context={title} name={t('stockRepeats.form.close')} placement="bottom" onClick={onClose} />
      </header>
      <div className="stock-repeats__dockBody">{children}</div>
      {foot}
    </div>
  );
}

/** What is missing or was refused, and what can be done with the whole repeat. With nothing to say there is no foot. */
function Foot({ error, missing, stored, more }: { error: string | null; missing: readonly string[]; stored: boolean; more: ReactNode }) {
  const t = useT();
  const says = error !== null || missing.length > 0;
  return (
    <>
      {/* Stored as it was typed: heard, not drawn. */}
      <span className="visually-hidden" role="status">
        {stored ? t('stockRepeats.form.stored') : ''}
      </span>
      <footer className="stock-repeats__foot">
        {says && (
          <span className={error !== null ? 'stock-repeats__refusal' : 'stock-repeats__missing'} role={error !== null ? 'alert' : 'status'}>
            <WarnTriangleGlyph size={16} aria-hidden="true" />
            <span>{error ?? t('stockRepeats.form.missing', { what: missing.map((m) => t(`stockRepeats.form.${m}`)).join(', ') })}</span>
          </span>
        )}
        {more}
      </footer>
    </>
  );
}

function Fields({
  form,
  locked,
  ended,
  today,
  items,
  places,
  names,
  moved,
  change,
  rhythm,
  leave,
  onStart,
  early,
}: {
  form: FormState;
  locked: boolean;
  /** An ended repeat is changed once it is open again: what adds and removes stays in its place, at rest. */
  ended: boolean;
  today: string;
  items: readonly ItemOption[];
  places: readonly PlaceOption[];
  /** The names of the lines the books hold, for an item that has left the list. */
  names: readonly { itemId: string; itemName: string }[];
  /** The booked day another rhythm had to start after. */
  moved: string | null;
  /** `send`: the field is left or chosen, so the change is handed over. */
  change: (patch: Partial<FormState>, send: boolean) => void;
  rhythm: (patch: Partial<FormState>, send: boolean) => void;
  leave: () => void;
  /** «Ab» was set by hand. */
  onStart: (day: string | null) => void;
  /** Under «Ab»: the day chosen is booked already, and the way on. */
  early: ReactNode;
}) {
  const t = useT();
  const itemOf = (itemId: string) => items.find((i) => i.id === itemId);
  const lineName = (itemId: string) => itemOf(itemId)?.name ?? names.find((l) => l.itemId === itemId)?.itemName ?? itemId;
  const free = items.filter((i) => !form.lines.some((l) => l.itemId === i.id));
  const every = parseStockQty(form.every);
  const preview =
    form.startOn === '' || every === null || every < 1
      ? []
      : seriesDays({ startOn: form.startOn, every, unit: form.unit, endOn: form.endOn === '' ? null : form.endOn }, form.startOn < today ? addDays(today, 1) : form.startOn, addDays(today, 3700), 4);
  const everyId = useId();
  const untilId = useId();
  /** The article just added: its quantity is what comes next. */
  const added = useRef<string | null>(null);
  const [adding, setAdding] = useState(false);
  const setLine = (index: number, patch: Partial<FormLine>) => change({ lines: form.lines.map((l, i) => (i === index ? { ...l, ...patch } : l)) }, false);
  return (
    <div className="stock-repeats__form">
      <Field label={t('stockRepeats.form.name')} size="full">
        <input className="field" placeholder={t('stockRepeats.form.namePlaceholder')} value={form.name} readOnly={locked} maxLength={200} onChange={(e) => change({ name: e.target.value }, false)} onBlur={leave} />
      </Field>
      <Field label={t('stockRepeats.form.kind')} size="full">
        <Select value={form.kind} disabled={locked} options={REPEAT_KINDS.map((k) => ({ value: k, label: t(`stockRepeats.kind.${k}`) }))} onChange={(kind) => change({ kind: kind as RepeatKind, ...(kind === 'transfer' ? {} : { toLocationId: '' }) }, true)} />
      </Field>
      <Field label={t(form.kind === 'transfer' ? 'stockRepeats.form.placeFrom' : 'stockRepeats.form.place')} size="full">
        <Select value={form.locationId} disabled={locked} options={places.map((p) => ({ value: p.id, label: p.name }))} onChange={(locationId) => change({ locationId }, true)} />
      </Field>
      {form.kind === 'transfer' && (
        <Field label={t('stockRepeats.form.to')} size="full">
          <Select value={form.toLocationId} disabled={locked} options={places.filter((p) => p.id !== form.locationId).map((p) => ({ value: p.id, label: p.name }))} onChange={(toLocationId) => change({ toLocationId }, true)} />
        </Field>
      )}
      <div className="form-row">
        <label htmlFor={everyId}>{t('stockRepeats.form.every')}</label>
        <span className="stock-repeats__every">
          <input
            id={everyId}
            className="field t-num"
            inputMode="numeric"
            value={form.every}
            readOnly={locked}
            aria-invalid={every === null || every < 1 ? true : undefined}
            onChange={(e) => rhythm({ every: e.target.value }, false)}
            onBlur={leave}
          />
          <Select
            ariaLabel={t('stockRepeats.form.unit')}
            value={form.unit}
            disabled={locked}
            options={REPEAT_UNITS.map((u) => ({ value: u, label: t(every === 1 ? `stockRepeats.form.unitWord.${u}` : `stockRepeats.form.unitWords.${u}`) }))}
            onChange={(unit) => rhythm({ unit: unit as RepeatUnit }, true)}
          />
        </span>
      </div>
      <Field label={t('stockRepeats.form.from')} size="full">
        <DateField value={form.startOn === '' ? null : form.startOn} readOnly={locked} required onChange={onStart} />
      </Field>
      {early}
      <div className="form-row">
        <label htmlFor={untilId}>{t('stockRepeats.form.until')}</label>
        <span className="stock-repeats__until">
          <DateField
            id={untilId}
            value={form.endOn === '' ? null : form.endOn}
            readOnly={locked}
            placeholder={t('stockRepeats.form.noEnd')}
            min={form.startOn === '' ? null : form.startOn}
            onChange={(endOn) => change({ endOn: endOn ?? '' }, true)}
          />
          {form.endOn !== '' && (!locked || ended) && <IconButton icon="close" small disabled={locked} context={t('stockRepeats.form.until')} name={t('stockRepeats.form.noEnd')} onClick={() => change({ endOn: '' }, true)} />}
        </span>
      </div>
      {/* The start moved by itself behind the booked days: seen in the field, said to who cannot see it. */}
      <span className="visually-hidden" role="status">
        {moved === null ? '' : t('stockRepeats.form.movedStart', { date: formatDate(moved) })}
      </span>
      {preview.length > 0 && (
        <p className="stock-repeats__preview t-num" data-testid="repeat-preview">
          {preview.map(formatDate).join(', ')}
        </p>
      )}

      <h3 className="stock-repeats__formHead">{t('stockRepeats.form.items')}</h3>
      <ul className="stock-repeats__formLines" hidden={form.lines.length === 0}>
        {form.lines.map((line, index) => {
          const name = lineName(line.itemId);
          const qty = parseStockQty(line.qty);
          return (
            <li key={line.itemId} className="stock-repeats__formLine" data-cost={form.kind === 'receipt' || undefined}>
              <span className="stock-repeats__item">{name}</span>
              <input
                ref={(el) => {
                  if (el === null || added.current !== line.itemId) return;
                  added.current = null;
                  el.focus();
                  el.select();
                }}
                className="field t-num stock-repeats__qtyInput"
                inputMode="numeric"
                aria-label={t('stockRepeats.form.qty', { item: name })}
                aria-invalid={line.qty !== '' && (qty === null || qty < 1) ? true : undefined}
                value={line.qty}
                readOnly={locked}
                onChange={(e) => setLine(index, { qty: e.target.value })}
                onBlur={leave}
              />
              <span className="stock-repeats__unit">{itemOf(line.itemId)?.unit ?? ''}</span>
              {(!locked || ended) && <IconButton icon="close" small disabled={locked} context={t('stockRepeats.form.removeItem', { item: name })} name={t('stockRepeats.form.removeItem', { item: name })} onClick={() => change({ lines: form.lines.filter((_, i) => i !== index) }, true)} />}
              {form.kind === 'receipt' && (
                <>
                  <input
                    className="field t-num stock-repeats__qtyInput"
                    inputMode="decimal"
                    placeholder="0.00"
                    aria-label={t('stockRepeats.form.cost', { item: name })}
                    aria-invalid={line.cost.trim() !== '' && parseFrancsToMinor(line.cost) === null ? true : undefined}
                    value={line.cost}
                    readOnly={locked}
                    onChange={(e) => setLine(index, { cost: e.target.value })}
                    onBlur={leave}
                  />
                  <span className="stock-repeats__unit">CHF</span>
                </>
              )}
            </li>
          );
        })}
      </ul>
      {(!locked || ended) && free.length > 0 && (
        <Tooltip content={t('stockRepeats.form.addItem')} suppressed={adding}>
          <Select
            className="stock-repeats__add"
            ariaLabel={t('stockRepeats.form.addItem')}
            value=""
            leading={<VOCABULARY.add.glyph size={16} />}
            disabled={locked}
            popMinWidth={240}
            onOpenChange={setAdding}
            options={free.map((i) => ({ value: i.id, label: i.name }))}
            onChange={(itemId) => {
              added.current = itemId;
              change({ lines: [...form.lines, { itemId, qty: '1', cost: '' }] }, false);
            }}
          />
        </Tooltip>
      )}
    </div>
  );
}
