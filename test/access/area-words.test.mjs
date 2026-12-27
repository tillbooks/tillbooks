/**
 * A24 US-A24.29 (the owner's pick of 23.12.2026): the table area -> word -> rights, asserted to BITE.
 *
 *  - every right of the registry stands in exactly one place, and every place names a right of the registry;
 *  - a word is true: a right below «freigeben» opens no approving verb unless the exception is named here with its reason;
 *  - a role whose rights fit no word reads «teilweise»; over EVERY set of rights of every area, a word is read only where the
 *    rights are exactly the word's;
 *  - over every pair of words of every area, a change moves exactly the rights of the difference and nothing else, whatever
 *    else the role holds;
 *  - a word is offered only where it is true afterwards.
 *
 * Pure: no book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AREA_TABLE,
  BUILTIN_ROLE_DEFAULTS,
  CAPABILITY_FOR_ACTION,
  CAPABILITY_IDS,
  ROLE_AREAS,
  ROLE_TEMPLATE_IDS,
  VIEWER_CAPABILITIES,
  areaState,
  placeOfRight,
  readAreas,
  rightsOfWord,
  templateRights,
  withTick,
  withWord,
  wordOf,
} from '../../dist/core/access/index.js';
import { actionPlaceOf } from '../../dist/core/access/areaMap.js';
import { ACTIONS } from '../../dist/api/registry.js';

const LADDER = ['lesen', 'bearbeiten', 'freigeben'];
const sorted = (xs) => [...xs].sort();
const minus = (a, b) => sorted([...a].filter((x) => !b.has(x)));

/** Every subset of the rights that decide an area's reading: its own and the one it borrows. */
function* subsets(items) {
  for (let mask = 0; mask < 2 ** items.length; mask++) yield new Set(items.filter((_, i) => mask & (1 << i)));
}
const decides = (e) => [...e.rights.map((r) => r.id), ...(e.readWith ? [e.readWith] : [])];

test('every right has exactly one place, and the table holds no right the registry does not know', () => {
  const placed = AREA_TABLE.flatMap((e) => e.rights.map((r) => r.id));
  assert.deepEqual(sorted(placed), sorted(CAPABILITY_IDS), 'a new right needs a place in areaWords.ts');
  assert.equal(new Set(placed).size, placed.length, 'no right twice');
  assert.deepEqual(AREA_TABLE.map((e) => e.id), [...ROLE_AREAS]);
  for (const e of AREA_TABLE) {
    assert.ok(e.rights.length > 0, `${e.id} holds a right`);
    for (const r of e.rights) assert.deepEqual(placeOfRight(r.id), { area: e.id, step: r.step });
    if (e.readWith) {
      const at = placeOfRight(e.readWith);
      assert.notEqual(at.area, e.id, `${e.id}: a borrowed right lives elsewhere`);
      assert.equal(at.step, 'lesen', `${e.id}: only a reading right is borrowed`);
    }
  }
});

test('the ladder has four words, and Export and verwalten are never one of them (A1)', () => {
  for (const e of AREA_TABLE) {
    assert.deepEqual(e.words, ['kein', 'lesen', 'bearbeiten', 'freigeben'].filter((w) => e.words.includes(w)), e.id);
    for (const w of e.words.filter((x) => x !== 'kein')) {
      const own = e.rights.filter((r) => r.step === w);
      assert.ok(own.length > 0 || (w === 'lesen' && e.readWith), `${e.id}: ${w} says something of its own`);
    }
    for (const r of e.rights.filter((x) => LADDER.includes(x.step))) assert.ok(e.words.includes(r.step), `${e.id}: ${r.id} is reachable by a word`);
  }
});

test('one right that enters and approves offers no «bearbeiten» (A10)', () => {
  const words = (id) => AREA_TABLE.find((e) => e.id === id).words;
  for (const [right, area] of [['post', 'buchhaltung'], ['issue', 'verkauf'], ['pay', 'zahlungen'], ['manage_master_data', 'stammdaten']]) {
    assert.deepEqual(placeOfRight(right), { area, step: 'freigeben' });
    assert.ok(!words(area).includes('bearbeiten'), area);
  }
});

/** Verbs the verb map calls «freigeben» whose right stands lower, each with the reason the word is still true. */
const NOT_AN_APPROVAL = {
  billing_release_time: 'gives billed hours back to the unbilled pile; it approves nothing and posts nothing',
  billing_release_credited_time: 'the same for the hours of a credited invoice',
  ic_document_reject: 'sends a partner company\'s document back unbooked; it approves, posts and pays nothing',
  inventory_writedown_release: 'says a lower value of an item ends, for the next valuation run; it posts nothing, and the run needs its own right',
  wage_file_upload: 'files the provider\'s wage file; it posts and pays nothing (wageFile.ts)',
};

test('a right below «freigeben» opens no approving verb', () => {
  const kind = new Map(ACTIONS.map((a) => [a.name, a.kind]));
  const found = [];
  for (const [verb, rule] of Object.entries(CAPABILITY_FOR_ACTION)) {
    const rights = typeof rule === 'string' ? [rule] : Array.isArray(rule) ? rule : null;
    if (rights === null || !kind.has(verb) || kind.get(verb) === 'read') continue;
    if (actionPlaceOf(verb, kind.get(verb), rights).rung !== 'freigeben') continue;
    if (!rights.some((r) => placeOfRight(r).step === 'freigeben')) found.push(verb);
  }
  assert.deepEqual(sorted(found), sorted(Object.keys(NOT_AN_APPROVAL)));
});

test('over every set of rights of every area: a word is read exactly where the rights are the word\'s, else «teilweise»', () => {
  let partial = 0;
  for (const e of AREA_TABLE) {
    const ladder = e.rights.filter((r) => LADDER.includes(r.step)).map((r) => r.id);
    for (const held of subsets(decides(e))) {
      const reading = wordOf(e.id, held);
      const relevant = new Set([...held].filter((c) => ladder.includes(c) || c === e.readWith));
      const fits = e.words.filter((w) => {
        const want = new Set(rightsOfWord(e.id, w));
        return want.size === relevant.size && [...want].every((c) => relevant.has(c));
      });
      assert.ok(fits.length <= 1, `${e.id}: two words for one set`);
      assert.equal(reading, fits[0] ?? 'teilweise', `${e.id} {${[...held]}}`);
      if (reading === 'teilweise') partial += 1;
    }
  }
  assert.ok(partial > 0, 'the case exists');
});

test('over every pair of words of every area: exactly the rights of the difference move, and nothing else', () => {
  let pairs = 0;
  for (const e of AREA_TABLE) {
    const own = new Set(decides(e));
    const elsewhere = CAPABILITY_IDS.filter((c) => !own.has(c));
    const ladder = new Set(e.rights.filter((r) => LADDER.includes(r.step)).map((r) => r.id));
    const ticks = e.rights.filter((r) => !LADDER.includes(r.step)).map((r) => r.id);
    // Beside nothing, beside everything, and with and without the ticks: what stands outside the ladder never moves.
    for (const other of [[], elsewhere]) {
      for (const tick of [[], ticks]) {
        for (const from of e.words) {
          for (const to of e.words) {
            const before = new Set([...other, ...tick, ...rightsOfWord(e.id, from)]);
            const after = withWord(e.id, to, before);
            const want = new Set(rightsOfWord(e.id, to));
            const given = minus(after, before);
            const taken = minus(before, after);
            assert.deepEqual(given, sorted([...want].filter((c) => !before.has(c))), `${e.id} ${from} -> ${to}: given`);
            const drop = [...before].filter((c) => (ladder.has(c) && !want.has(c)) || (to === 'kein' && ticks.includes(c)));
            assert.deepEqual(taken, sorted(drop), `${e.id} ${from} -> ${to}: taken`);
            for (const c of other) assert.ok(after.has(c), `${e.id}: ${c} of another area stays`);
            if (from === to && !(to === 'kein' && tick.length)) assert.equal(given.length + taken.length, 0, `${e.id}: the same word moves nothing`);
            // And back: the difference swapped is the way back.
            const back = new Set([...after].filter((c) => !given.includes(c)));
            for (const c of taken) back.add(c);
            assert.deepEqual(sorted(back), sorted(before), `${e.id} ${from} -> ${to}: and back`);
            pairs += 1;
          }
        }
      }
    }
  }
  assert.ok(pairs > 800, `${pairs} pairs`);
});

test('a word is offered only where it is true afterwards; from «teilweise» every offered word is reachable', () => {
  for (const e of AREA_TABLE) {
    for (const held of subsets(decides(e))) {
      const state = areaState(e.id, held);
      for (const w of e.words) {
        const true_ = wordOf(e.id, withWord(e.id, w, held)) === w;
        assert.equal(state.choices.includes(w), true_, `${e.id} {${[...held]}} ${w}`);
      }
      assert.ok(state.choices.length >= 1, e.id);
      if (state.word !== 'teilweise') assert.ok(state.choices.includes(state.word), `${e.id}: the present word is offered`);
      // «kein» is missing exactly where another area's right still reads this one.
      assert.equal(state.choices.includes('kein'), !(e.readWith && held.has(e.readWith)), e.id);
    }
  }
});

test('a tick moves its own rights; on an area without a word it brings the reading with it', () => {
  for (const e of AREA_TABLE) {
    for (const tick of e.ticks) {
      const rights = e.rights.filter((r) => r.step === tick).map((r) => r.id);
      for (const word of e.words) {
        const before = new Set(rightsOfWord(e.id, word));
        const on = withTick(e.id, tick, true, before);
        const expected = new Set([...before, ...rights, ...(word === 'kein' && e.words.includes('lesen') ? rightsOfWord(e.id, 'lesen') : [])]);
        assert.deepEqual(sorted(on), sorted(expected), `${e.id} ${word} + ${tick}`);
        assert.equal(areaState(e.id, on)[tick], 'all');
        const off = withTick(e.id, tick, false, on);
        assert.deepEqual(minus(on, off), sorted(rights), `${e.id}: ${tick} off takes only its own`);
        assert.equal(areaState(e.id, off)[tick], 'none');
      }
    }
  }
});

test('the shipped roles and the templates read as decided', () => {
  const reads = (rights) => Object.fromEntries(readAreas(rights).map((s) => [s.area, s.word]));
  const treuhand = reads(BUILTIN_ROLE_DEFAULTS.get('treuhaender'));
  assert.equal(treuhand.buchhaltung, 'freigeben');
  assert.equal(treuhand.mwst, 'freigeben');
  assert.equal(treuhand.verkauf, 'lesen');
  const agent = reads(BUILTIN_ROLE_DEFAULTS.get('agent'));
  assert.equal(agent.verkauf, 'teilweise', 'it issues and does not send: never rounded up');
  assert.equal(agent.kasse, 'teilweise');
  const viewer = reads(VIEWER_CAPABILITIES);
  for (const [area, word] of Object.entries(viewer)) assert.ok(['kein', 'lesen', 'teilweise'].includes(word), `${area}: ${word}`);
  for (const id of ROLE_TEMPLATE_IDS) {
    for (const s of readAreas(templateRights(id))) assert.notEqual(s.word, 'teilweise', `${id}: a template speaks in words (${s.area})`);
  }
  assert.deepEqual(templateRights('leer'), []);
  const money = ['post', 'pay', 'issue', 'unlock_period', 'vat_file', 'review', 'manage_agent_dial'];
  assert.deepEqual(templateRights('revision').filter((c) => money.includes(c)), [], 'the auditor approves nothing');
});
