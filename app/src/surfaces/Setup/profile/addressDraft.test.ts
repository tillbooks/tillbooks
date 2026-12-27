import { describe, expect, it } from 'vitest';

import { START, drawn, missingIn, sameValues, step, valuesOfAddress, type AddressEvent, type AddressField, type AddressState, type AddressValues, type Held, type Outcome, type Rest, type Sent, type Step } from './addressDraft';
import { read, splitTown, type FieldKey } from './model';

const A: AddressValues = { street: 'Musterweg', buildingNo: '4', zip: '8000', town: 'Zürich', country: 'CH' };
const B: AddressValues = { ...A, street: 'Seeweg', buildingNo: '9' };
const held = (values: AddressValues, version: string): Held => ({ values, version });
const at = (values: AddressValues, version = 'v1'): AddressState => ({ at: 'rest', held: held(values, version), since: 0 });
/** One event after the other; what each sent. */
function run(state: AddressState, ...events: (AddressEvent | ((s: AddressState) => AddressEvent))[]): Step & { sent: Sent[] } {
  let last: Step = { state, send: null, reread: false };
  const sent: Sent[] = [];
  for (const e of events) {
    last = step(last.state, typeof e === 'function' ? e(last.state) : e);
    if (last.send !== null) sent.push(last.send);
  }
  return { ...last, sent };
}
const key = (field: AddressField, value: string): AddressEvent => ({ type: 'key', field, value });
const finish: AddressEvent = { type: 'finish' };
const answer = (outcome: Outcome, now = 100) => (s: AddressState): AddressEvent => {
  if (s.at !== 'sending') throw new Error(`nothing is on its way: ${s.at}`);
  return { type: 'answer', sent: s.sent, outcome, now };
};
const press = (type: 'again' | 'mine' | 'theirs') => (s: AddressState): AddressEvent => ({ type, of: s, now: 200 });
const moved: Outcome = { kind: 'moved', book: { ...held(B, 'v2'), by: 'studio', at: '2026-12-24T01:00:00.000Z' } };
const lost: Outcome = { kind: 'lost' };
const no: Outcome = { kind: 'refused', said: { error: 'permission_denied' } };

describe('the address, event by event', () => {
  it('a change belongs to what stood there at the first key: a read in between moves neither value nor version', () => {
    const r = run(at(A), key('street', 'Bergweg'), { type: 'read', held: held(B, 'v2'), began: 50 }, key('buildingNo', '5'), finish);
    expect(r.sent).toEqual([{ values: { ...A, street: 'Bergweg', buildingNo: '5' }, seen: 'v1' }]);
  });

  it('a read that began before the last answer is older than what is stored', () => {
    const stored = run(at(A), key('street', 'Bergweg'), finish, answer({ kind: 'stored', version: 'v2' }, 100));
    expect(run(stored.state, { type: 'read', held: held(A, 'v1'), began: 99 }).state).toBe(stored.state);
    expect(run(stored.state, { type: 'read', held: held(B, 'v3'), began: 101 }).state).toMatchObject({ held: held(B, 'v3') });
  });

  it('finished counts once per change, says what is missing, and takes «8004 Zürich» apart before', () => {
    const empty = at(valuesOfAddress(null));
    const r = run(empty, key('street', 'Weg'), finish);
    expect(r.state).toMatchObject({ at: 'draft', word: { missing: ['zip', 'town'] } });
    expect(run(r.state, finish).state).toBe(r.state);
    const whole = run(r.state, key('buildingNo', '1'), key('zip', '8004 Zürich'), finish);
    expect(whole.sent).toEqual([{ values: { street: 'Weg', buildingNo: '1', zip: '8004', town: 'Zürich', country: 'CH' }, seen: 'v1' }]);
    expect(run(at(A), key('street', 'x'.repeat(71)), finish)).toMatchObject({ sent: [], state: { word: { field: 'street', why: 'max70' } } });
  });

  it('typed back to what is stored: nothing goes out, and the book is read again', () => {
    expect(run(at(A), key('street', 'Berg'), key('street', ' Musterweg '), finish)).toMatchObject({ sent: [], reread: true, state: { at: 'rest', held: held(A, 'v1') } });
  });

  it('what is typed while an address is on its way goes out with the version of its answer, once it is finished', () => {
    const on = run(at(A), key('street', 'Bergweg'), finish, key('town', 'Bern'));
    expect(run(on.state, answer({ kind: 'stored', version: 'v2' })).state).toMatchObject({ at: 'draft', seen: 'v2', values: { street: 'Bergweg', town: 'Bern' } });
    const both = run(on.state, finish, answer({ kind: 'stored', version: 'v2' }));
    expect(both.sent).toEqual([{ values: { ...A, street: 'Bergweg', town: 'Bern' }, seen: 'v2' }]);
  });

  it('a refusal never releases what waits: the newest typed stands beside the book until a button is pressed', () => {
    const r = run(at(A), key('street', 'Bergweg'), finish, key('town', 'Bern'), finish, answer(moved));
    expect(r.state).toMatchObject({ at: 'refused', mine: { street: 'Bergweg', town: 'Bern' }, book: { values: B, version: 'v2' }, since: 100 });
    expect(r.sent).toHaveLength(1);
    for (const nothing of [finish, { type: 'back', now: 150 } as AddressEvent, { type: 'read', held: held(A, 'v9'), began: 150 } as AddressEvent]) expect(run(r.state, nothing).state).toBe(r.state);
    expect(run(r.state, press('mine')).sent).toEqual([{ values: { ...A, street: 'Bergweg', town: 'Bern' }, seen: 'v2' }]);
    expect(run(r.state, press('theirs')).state).toMatchObject({ at: 'rest', held: { values: B, version: 'v2' } });
    // A press on the buttons of an earlier refusal does nothing to this one.
    const later = run(r.state, press('mine'), answer({ kind: 'moved', book: { ...held(A, 'v3'), by: null, at: null } }));
    for (const type of ['mine', 'theirs'] as const) expect(run(later.state, { type, of: r.state, now: 1 }).state).toBe(later.state);
  });

  it('«Deine nehmen» with a part missing sends nothing and names it', () => {
    const r = run(at(A), key('street', 'Bergweg'), finish, answer(moved), key('zip', ''), press('mine'));
    expect(r.state).toMatchObject({ at: 'refused', word: { missing: ['zip'] } });
    expect(r.sent).toHaveLength(1);
  });

  it('no answer: the same address with the same version again, then what was typed since', () => {
    const r = run(at(A), key('street', 'Bergweg'), finish, answer(lost));
    expect(run(r.state, finish).state).toBe(r.state);
    const again = run(r.state, press('again'));
    expect(again.sent).toEqual([{ values: { ...A, street: 'Bergweg' }, seen: 'v1' }]);
    const more = run(r.state, key('town', 'Bern'), finish, answer({ kind: 'stored', version: 'v2' }));
    expect(more.sent.map((s) => [s.values.town, s.seen])).toEqual([['Zürich', 'v1'], ['Bern', 'v2']]);
    expect(run(at(A), key('street', 'Bergweg'), { type: 'back', now: 1 }).reread).toBe(true);
    expect(run(r.state, { type: 'back', now: 300 })).toMatchObject({ reread: true, state: { at: 'rest', since: 300 } });
  });

  it('«Nochmals» means what stands in the fields, also what nobody went on from yet', () => {
    const r = run(at(A), key('street', 'Tippfehlergasse'), finish, answer(lost), key('street', 'Richtiggasse'));
    const more = run(r.state, press('again'), answer({ kind: 'stored', version: 'v2' }));
    expect(more.sent.map((s) => [s.values.street, s.seen])).toEqual([['Tippfehlergasse', 'v1'], ['Richtiggasse', 'v2']]);
  });

  it('a postcode with its town is taken apart, a foreign postcode is left whole, and no typed town is replaced', () => {
    const sent = (...typed: [AddressField, string][]) => run(at(A), ...typed.map(([f, v]) => key(f, v)), finish);
    expect(sent(['zip', '3011 Bern']).sent[0]?.values).toMatchObject({ zip: '3011', town: 'Bern' });
    expect(sent(['zip', 'CH-3011'], ['town', 'Bern']).sent[0]?.values).toMatchObject({ zip: '3011', town: 'Bern' });
    expect(sent(['country', 'NL'], ['zip', '1012 AB'], ['town', 'Amsterdam']).sent[0]?.values).toMatchObject({ zip: '1012 AB', town: 'Amsterdam' });
    expect(sent(['country', 'NL'], ['zip', '1012 AB']).sent[0]?.values).toMatchObject({ zip: '1012 AB', town: A.town });
    expect(sent(['country', 'DE'], ['zip', '10115 Berlin']).sent[0]?.values).toMatchObject({ zip: '10115', town: 'Berlin' });
    const both = sent(['town', 'Genf'], ['zip', '3011 Bern']);
    expect([both.sent, both.state]).toMatchObject([[], { word: { field: 'zip', why: 'zip' }, values: { town: 'Genf', zip: '3011 Bern' } }]);
    expect(sent(['zip', '30111']).sent).toEqual([]);
  });

  it('gone on from an address typed back to what stood there, nothing waits; one that differs stays', () => {
    const typed = run(at(A), key('street', 'Bergweg'));
    expect(run(typed.state, { type: 'left' }).state).toBe(typed.state);
    expect(run(typed.state, key('street', A.street), { type: 'left' })).toMatchObject({ reread: true, state: { at: 'rest' } });
  });

  it('any other refusal keeps what was typed with the version it belongs to; «Nochmals» repeats it', () => {
    const r = run(at(A), key('street', 'Bergweg'), finish, answer(no));
    expect(r.state).toMatchObject({ at: 'draft', seen: 'v1', values: { street: 'Bergweg' }, word: { said: { error: 'permission_denied' } } });
    expect([run(r.state, finish).sent, run(r.state, press('again')).sent.length]).toEqual([[], 1]);
    const repaired = run(at(A), key('street', 'Berg\u2603'), finish, key('street', 'Bergweg'), finish, answer(no));
    expect(repaired.sent.map((s) => [s.values.street, s.seen])).toEqual([['Berg\u2603', 'v1'], ['Bergweg', 'v1']]);
  });

  it('put back while one is on its way drops only what was typed since', () => {
    const r = run(at(A), key('street', 'Bergweg'), finish, key('town', 'Bern'), { type: 'back', now: 1 });
    expect(drawn(r.state)).toEqual({ ...A, street: 'Bergweg' });
  });
});

describe('a postcode with its town in one field', () => {
  it.each([
    ['8004 Zürich', 'CH', { zip: '8004', town: 'Zürich' }],
    ['LI-9490 Vaduz', 'LI', { zip: '9490', town: 'Vaduz' }],
    ['1012 AB Amsterdam', 'NL', { zip: '1012 AB', town: 'Amsterdam' }],
    ['1012ab Den Haag', 'NL', { zip: '1012 AB', town: 'Den Haag' }],
    ['1012 AB', 'NL', null],
    ['10115 Berlin', 'DE', { zip: '10115', town: 'Berlin' }],
  ])('«%s» in %s', (raw, country, parts) => expect(splitTown(raw, country)).toEqual(parts));
});

/* ---- two people, every order of events ------------------------------------------------------------------------------ */

const norm = (v: AddressValues): AddressValues => {
  const s = { ...v, ...(splitTown(v.zip, v.country) ?? {}) };
  return Object.fromEntries(Object.entries(s).map(([f, x]) => { const r = read(f as FieldKey, x); return [f, 'value' in r ? r.value : x]; })) as unknown as AddressValues;
};
const WORDS: Record<AddressField, string[]> = { street: ['Weg', 'Gasse', '', 'x'.repeat(71)], buildingNo: ['1', '2', ''], zip: ['8000', '8004 Bern', '3000', ''], town: ['Zürich', 'Bern', ''], country: ['CH', 'LI'] };

function walk(seed: number, length: number): string {
  let n = seed >>> 0;
  const rnd = (k: number): number => {
    n = (Math.imul(n ^ (n >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0;
    return ((n ^ (n >>> 13)) >>> 3) % k;
  };
  let clock = 1;
  const book: Held[] = [held(rnd(3) === 0 ? valuesOfAddress(null) : A, 'v0')];
  const now = (): Held => book[book.length - 1] as Held;
  const put = (values: AddressValues): void => void (sameValues(values, now().values) || book.push(held(values, `v${book.length}`)));
  let state = START as AddressState;
  /** Every pair of values and version that stood on this person's page. */
  const seen = new Map<string, AddressValues>();
  let owed: AddressValues | null = null;
  let flight: { sent: Sent; outcome: Outcome | null } | null = null;
  const reads: { began: number; held: Held | null }[] = [];
  const sentKinds = new Set<string>();
  const arrive = (sent: Sent): Outcome => {
    if (sent.values.country === 'LI' && rnd(3) === 0) return no;
    if (sameValues(sent.values, now().values)) return { kind: 'stored', version: now().version };
    if (sent.seen !== now().version) return { kind: 'moved', book: { ...now(), by: null, at: null } };
    // The engine replaces an address only where this person saw it.
    expect(seen.get(sent.seen)).toEqual(now().values);
    put(sent.values);
    return { kind: 'stored', version: now().version };
  };
  const act = (event: AddressEvent): void => {
    const before = state;
    const r = step(state, event);
    state = r.state;
    clock += 1;
    if (event.type === 'key' && state !== before) owed = drawn(state);
    if (event.type === 'back' && state !== before) owed = state.at === 'rest' ? null : drawn(state);
    // «left» gives up only what is the same as what stood there.
    if ((event.type === 'theirs' || event.type === 'left') && state !== before) owed = null;
    if (state.at === 'rest' && state.held !== null) seen.set(state.held.version, state.held.values);
    if (state.at === 'refused') seen.set(state.book.version, state.book.values);
    if (r.send !== null) {
      expect(flight).toBeNull();
      expect(seen.has(r.send.seen)).toBe(true);
      expect(missingIn(r.send.values)).toEqual([]);
      flight = { sent: r.send, outcome: null };
    }
    if (r.reread) reads.push({ began: clock, held: null });
    // What the page calls stored was in the book.
    if (state.at === 'rest' && state.held !== null) expect(book).toContainEqual(held(state.held.values, state.held.version));
    // Whatever was typed last stands on the page or is in the book.
    if (owed !== null) {
      const mine = norm(owed);
      if (state.at !== 'rest') expect(norm(drawn(state) as AddressValues)).toEqual(mine);
      else {
        expect(book.some((b) => sameValues(b.values, mine))).toBe(true);
        owed = null;
      }
    }
    sentKinds.add(state.at);
  };
  const deliver = (outcome: Outcome): void => {
    const { sent } = flight as { sent: Sent };
    flight = null;
    // An address this person entered themselves is one they saw.
    if (outcome.kind === 'stored') seen.set(outcome.version, sent.values);
    act({ type: 'answer', sent, outcome, now: clock });
  };
  const type = (): void => {
    const field = (Object.keys(WORDS) as AddressField[])[rnd(5)] as AddressField;
    act(key(field, WORDS[field][rnd(WORDS[field].length)] as string));
  };
  for (let i = 0; i < length; i += 1) {
    const older = state;
    switch (rnd(12)) {
      case 0: case 1: case 2: type(); break;
      case 3: case 4: act(rnd(6) === 0 ? { type: 'left' } : finish); break;
      case 5: put({ ...A, street: ['Weg', 'Gasse', 'Platz'][rnd(3)] as string, buildingNo: String(1 + rnd(2)) }); break;
      case 6: reads.push({ began: clock, held: null }); clock += 1; break;
      case 7: {
        const r = reads[rnd(Math.max(1, reads.length))];
        if (r === undefined) break;
        // The engine reads at some moment between the start and the answer.
        if (r.held === null) r.held = now();
        else { reads.splice(reads.indexOf(r), 1); act({ type: 'read', held: r.held, began: r.began }); }
        break;
      }
      case 8: case 9:
        if (flight === null) break;
        if ((flight as { outcome: Outcome | null }).outcome === null) {
          // It never arrives, or it does and is answered later.
          if (rnd(5) === 0) deliver(lost);
          else (flight as { outcome: Outcome | null }).outcome = arrive((flight as { sent: Sent }).sent);
        } else deliver(rnd(4) === 0 ? lost : ((flight as { outcome: Outcome | null }).outcome as Outcome));
        break;
      case 10: if (rnd(3) === 0) act({ type: 'back', now: clock }); break;
      default: act({ type: (['again', 'mine', 'theirs'] as const)[rnd(state.at === 'refused' ? 3 : 2)] as 'mine', of: rnd(6) === 0 ? older : state, now: clock });
    }
  }
  // Then everybody is quiet and every answer arrives: a whole address ends up in the book.
  for (let i = 0; i < 12 && state.at !== 'rest'; i += 1) {
    if (flight !== null) { const f = flight as { sent: Sent; outcome: Outcome | null }; deliver(f.outcome !== null && f.outcome.kind !== 'refused' ? f.outcome : (() => { let o = arrive(f.sent); while (o.kind === 'refused') o = arrive(f.sent); return o; })()); }
    else if (state.at === 'draft') { act(key('street', 'Weg')); act(key('buildingNo', '7')); act(key('zip', '8000')); act(key('town', 'Zürich')); act(finish); }
    else if (state.at === 'refused') { act(key('street', 'Weg')); act(key('buildingNo', '7')); act(key('zip', '8000')); act(key('town', 'Zürich')); act({ type: 'mine', of: state, now: clock }); }
    else act({ type: 'again', of: state, now: clock });
  }
  expect(state.at).toBe('rest');
  return [...sentKinds].join(' ');
}

describe('what stands on the page after an act', () => {
  const back: Rest = { at: 'rest', held: { values: A, version: 'v1' }, since: 1 };
  const mineA = { ...A, street: 'Seegasse' };
  const refused: AddressState = { at: 'refused', mine: mineA, book: { values: { ...A, street: 'Bundesgasse' }, version: 'v2', at: null, by: null }, since: 5, word: null };

  it('a stored address stands with its new version, not with the one from before', () => {
    const sent = { values: mineA, seen: 'v1' };
    const { state } = step({ at: 'sending', sent, next: null, back }, { type: 'answer', sent, outcome: { kind: 'stored', version: 'v2' }, now: 9 });
    expect(state).toEqual({ at: 'rest', held: { values: mineA, version: 'v2' }, since: 9 });
  });

  it('a read that began before the refusal does not replace what «Gespeicherte lassen» took', () => {
    const { state } = step(refused, { type: 'theirs', of: refused, now: 8 });
    expect((state as Rest).held).toMatchObject({ values: { ...A, street: 'Bundesgasse' }, version: 'v2' });
    expect(step(state, { type: 'read', held: { values: A, version: 'v1' }, began: 4 }).state).toBe(state);
    expect((step(state, { type: 'read', held: { values: A, version: 'v3' }, began: 9 }).state as Rest).held?.version).toBe('v3');
  });

  it('«Deine nehmen» goes out against the version that was shown, and a way back leads to that address', () => {
    const { state, send } = step(refused, { type: 'mine', of: refused, now: 8 });
    expect(send).toEqual({ values: mineA, seen: 'v2' });
    expect(state).toMatchObject({ at: 'sending', back: { at: 'rest', held: { version: 'v2' } } });
  });

  it('an answer to something that is not on its way changes nothing', () => {
    const state: AddressState = { at: 'sending', sent: { values: mineA, seen: 'v1' }, next: null, back };
    expect(step(state, { type: 'answer', sent: { values: A, seen: 'v0' }, outcome: { kind: 'stored', version: 'v9' }, now: 9 }).state).toBe(state);
  });
});

describe('two people on one address', () => {
  it('in every order of slow, lost, busy and refused answers nobody is overwritten unseen and nothing typed is lost', () => {
    // LOADING-PROOF-EXEMPT: the word busy in the title is an answer of the engine in a pure walk over the draft; nothing is rendered or read.
    const met = new Set<string>();
    for (let seed = 1; seed <= 4000; seed += 1) for (const s of walk(seed * 7919, 60).split(' ')) met.add(s);
    expect([...met].sort()).toEqual(['draft', 'refused', 'rest', 'sending', 'unanswered']);
  });
});
