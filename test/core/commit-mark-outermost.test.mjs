// @ts-nocheck
/**
 * A commit mark is told whether it runs in the outermost transaction of the marked act, so what is costly to read is
 * read once. The outermost one always marks last, also when the act itself runs inside a transaction somebody opened.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';

function marks(act, around = (fn) => fn()) {
  const store = new SqliteStore();
  store.db.exec('CREATE TABLE probe (n INTEGER)');
  const write = (n) => store.db.prepare('INSERT INTO probe VALUES (?)').run(n);
  const seen = [];
  around(() => store.withCommitMark((ran, outermost) => (write(-1), seen.push([ran, outermost])), () => act(store, write)), store);
  store.close?.();
  return seen;
}

/** Three nested writes in one transaction, each in its own. */
const nested = (store, write) => store.tx(() => [1, 2, 3].forEach((n) => store.tx(() => write(n))));

test('only the outermost transaction of an act is told so, and it marks last', () => {
  const seen = marks(nested);
  assert.deepEqual(seen.at(-1), [true, true]);
  assert.equal(seen.filter(([, outermost]) => outermost).length, 1);
});

test('an act inside a transaction that was open already has an outermost one of its own', () => {
  const seen = marks(nested, (fn, store) => store.tx(fn));
  assert.deepEqual(seen.at(-1), [true, true]);
  assert.equal(seen.filter(([, outermost]) => outermost).length, 1);
});

test('an act that commits step by step has one outermost mark per step', () => {
  const seen = marks((store, write) => [1, 2].forEach((n) => store.tx(() => store.tx(() => write(n)))));
  assert.equal(seen.filter(([, outermost]) => outermost).length, 2);
  assert.deepEqual(seen.at(-1), [true, true]);
});

test("a refusal's own bookkeeping is marked by the outermost transaction too, as not run", () => {
  const seen = marks((store, write) => store.tx(() => store.withoutCommitMark(() => store.tx(() => write(1)))));
  assert.deepEqual(seen.at(-1), [false, true]);
  assert.ok(seen.every(([ran]) => ran === false));
});

/** A dry run whose every write is rolled back, as the callers of `discardingChanges` do it. */
const dryRun = (store, fn) => {
  const back = new Error('back');
  try {
    store.discardingChanges(() =>
      store.tx(() => {
        fn();
        throw back;
      }),
    );
  } catch (e) {
    if (e !== back) throw e;
  }
};

test('a dry run inside a dry run is taken off the count once, so a real write beside it still marks', () => {
  const seen = marks((store, write) =>
    store.tx(() => {
      dryRun(store, () => dryRun(store, () => [1, 2].forEach(write)));
      write(3);
    }),
  );
  assert.deepEqual(seen, [[true, true]]);
});

test("a refusal's bookkeeping that a dry run rolled back hides no later write", () => {
  const seen = marks((store, write) =>
    store.tx(() => {
      dryRun(store, () => store.withoutCommitMark(() => [1, 2].forEach(write)));
      [3, 4].forEach(write);
    }),
  );
  assert.deepEqual(seen, [[true, true]]);
});

test('a dry run alone marks nothing', () => {
  assert.deepEqual(marks((store, write) => store.tx(() => dryRun(store, () => dryRun(store, () => write(1))))), []);
});
