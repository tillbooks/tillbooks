// The node test run's limits (scripts/lib/test-limits.mjs, D279): one set for a hand-run gate, the push gate and the
// background gate; concurrency from the machine's load; every value settable.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { CAP_MS, IDLE_MARGIN_MS, LONGEST_FIRST, PER_TEST_MS, concurrencyFor, orderForRun, testLimits } from '../../scripts/lib/test-limits.mjs';

test('concurrency follows the load: 4 quiet, 3 moderate, 2 busy (8 cores)', () => {
  assert.equal(concurrencyFor(8, 0.5), 4);
  assert.equal(concurrencyFor(8, 3.9), 4);
  assert.equal(concurrencyFor(8, 4), 3);
  assert.equal(concurrencyFor(8, 7.9), 3);
  assert.equal(concurrencyFor(8, 8), 2);
  assert.equal(concurrencyFor(8, 21), 2);
});

test('concurrency never goes below 2 or above the cores minus one, and an unknown machine gets 2', () => {
  assert.equal(concurrencyFor(2, 0), 2);
  assert.equal(concurrencyFor(3, 0), 2);
  assert.equal(concurrencyFor(0, 0), 2);
  assert.equal(concurrencyFor(8, Number.NaN), 2);
});

test('the defaults: patient per-test timeout, hung = per-test timeout plus a margin, a three-hour cap', () => {
  const limits = testLimits({}, { cpus: 8, load1: 1 });
  assert.equal(limits.perTestMs, PER_TEST_MS);
  assert.equal(limits.perTestMs, 600_000);
  assert.equal(limits.idleMs, PER_TEST_MS + IDLE_MARGIN_MS, 'node names a slow test before the runner calls the run hung');
  assert.equal(limits.capMs, CAP_MS);
  assert.equal(limits.concurrency, 4);
  assert.equal(limits.concurrencyFrom, 'load');
});

test('every value can be set, and the idle limit follows a set per-test timeout', () => {
  const limits = testLimits(
    { TILL_TEST_CONCURRENCY: '1', TILL_TEST_TIMEOUT_MS: '1000', TILL_TEST_WALL_MS: '5000' },
    { cpus: 8, load1: 30 },
  );
  assert.deepEqual(limits, { concurrency: 1, perTestMs: 1000, idleMs: 1000 + IDLE_MARGIN_MS, capMs: 5000, concurrencyFrom: 'env' });
  assert.equal(testLimits({ TILL_TEST_IDLE_MS: '7000' }, { cpus: 8, load1: 0 }).idleMs, 7000);
});

test('a malformed value is ignored, not turned into 0 or NaN', () => {
  const limits = testLimits({ TILL_TEST_CONCURRENCY: 'x', TILL_TEST_TIMEOUT_MS: '0', TILL_TEST_WALL_MS: '-5', TILL_TEST_IDLE_MS: '' }, { cpus: 8, load1: 9 });
  assert.equal(limits.concurrency, 2);
  assert.equal(limits.perTestMs, PER_TEST_MS);
  assert.equal(limits.capMs, CAP_MS);
  assert.equal(limits.idleMs, PER_TEST_MS + IDLE_MARGIN_MS);
});

test('the runner takes its limits from this module, not from its own constants', () => {
  const runner = readFileSync(new URL('../../scripts/run-node-tests.mjs', import.meta.url), 'utf8');
  assert.match(runner, /testLimits\(process\.env, \{ cpus: availableParallelism\(\), load1: loadavg\(\)\[0\] \}\)/);
  assert.doesNotMatch(runner, /TILL_TEST_WALL_MS \?\?/);
});

test('the longest files start first, the rest keep their order, and a file not given is not added', () => {
  const [a, b] = LONGEST_FIRST;
  assert.deepEqual(orderForRun(['test/x.test.mjs', b, 'test/y.test.mjs', a]), [a, b, 'test/x.test.mjs', 'test/y.test.mjs']);
  assert.deepEqual(orderForRun(['test/y.test.mjs', 'test/x.test.mjs']), ['test/y.test.mjs', 'test/x.test.mjs']);
  assert.deepEqual(orderForRun([]), []);
});

test('every LONGEST_FIRST entry is a test file that exists, listed once (a stale list would only waste the ordering)', () => {
  assert.equal(new Set(LONGEST_FIRST).size, LONGEST_FIRST.length);
  for (const f of LONGEST_FIRST) assert.ok(existsSync(new URL(`../../${f}`, import.meta.url)), f);
});

test('the runner orders every run through orderForRun', () => {
  const runner = readFileSync(new URL('../../scripts/run-node-tests.mjs', import.meta.url), 'utf8');
  assert.match(runner, /const files = orderForRun\(process\.argv\.length > 2 \? process\.argv\.slice\(2\) : collectTestFiles\(\)\);/);
});
