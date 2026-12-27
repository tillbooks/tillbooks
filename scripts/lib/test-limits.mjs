// The node test run's limits (`scripts/run-node-tests.mjs`), one set for every way a gate starts (D279).
//
// WHY. Until D279 the runner killed a whole run after a fixed time (15 minutes by default, 40 in the background
// gate), however much it was still doing. With the full suite at 36 to 40 minutes on two workers, any extra load
// from a parallel session turned a healthy run into "WALL-CLOCK TIMEOUT ... a test is hanging": three pushes of a
// one-line description change failed that way on 17.12.2026, one of them started on an idle machine. A slow run is
// not a hung run. Now:
//  - a run is stopped as HUNG only when it prints nothing for `idleMs` (default: the per-test timeout plus two
//    minutes, so Node's own per-test timeout always fires and names the test first);
//  - a last-resort cap (`capMs`, default three hours) still guarantees that every run ends;
//  - the per-test timeout is the patient one (ten minutes) for a hand-run `npm run gate` too, so the gate a
//    session runs by hand is the gate the push and the background run;
//  - the number of test files at a time follows the machine: four when it is quiet, three under moderate load,
//    two when it is busy (an 8-core 8 GB Mac measured load 36 at eight; D245 chose two for the background).
//
// Pure: the environment, the CPU count and the load average are passed in, so `test/scripts/test-limits.test.mjs`
// tests the rules without a machine.

export const PER_TEST_MS = 600_000;
export const IDLE_MARGIN_MS = 120_000;
export const CAP_MS = 3 * 60 * 60 * 1000;

/** @param {string | undefined} value @returns {number | null} a positive whole number, else null */
function positive(value) {
  if (value === undefined || !/^[1-9]\d*$/.test(value.trim())) return null;
  return Number(value.trim());
}

/**
 * Test files at a time from the machine's state: four when the one-minute load is under half the cores, three
 * under the core count, two above it.
 * @param {number} cpus
 * @param {number} load1
 */
export function concurrencyFor(cpus, load1) {
  if (!(cpus > 0) || !Number.isFinite(load1)) return 2;
  if (load1 < cpus / 2) return Math.min(4, Math.max(2, cpus - 1));
  if (load1 < cpus) return Math.min(3, Math.max(2, cpus - 1));
  return 2;
}

/**
 * The limits of one run. Every value can be set: `TILL_TEST_CONCURRENCY`, `TILL_TEST_TIMEOUT_MS` (per test),
 * `TILL_TEST_IDLE_MS` (no output for this long = hung), `TILL_TEST_WALL_MS` (the last-resort cap).
 * @param {Record<string, string | undefined>} env
 * @param {{ cpus: number, load1: number }} machine
 * @returns {{ concurrency: number, perTestMs: number, idleMs: number, capMs: number, concurrencyFrom: 'env' | 'load' }}
 */
export function testLimits(env, machine) {
  const setConcurrency = positive(env.TILL_TEST_CONCURRENCY);
  const perTestMs = positive(env.TILL_TEST_TIMEOUT_MS) ?? PER_TEST_MS;
  const idleMs = positive(env.TILL_TEST_IDLE_MS) ?? perTestMs + IDLE_MARGIN_MS;
  const capMs = positive(env.TILL_TEST_WALL_MS) ?? CAP_MS;
  return {
    concurrency: setConcurrency ?? concurrencyFor(machine.cpus, machine.load1),
    perTestMs,
    idleMs,
    capMs,
    concurrencyFrom: setConcurrency === null ? 'load' : 'env',
  };
}

/**
 * The longest test files, measured 17.12.2026 (a full run on three workers, each file's wall time). The runner starts
 * them FIRST: in alphabetical order they started late (`search`, `settlement`, ...) and ran alone at the end, so the
 * run took 3'062 s against 2'708 s of evenly spread work. Longest first is the classic fix for that tail. A file not
 * in this list keeps its place; a listed file that no longer exists is skipped, so the list can go stale without
 * breaking anything. Re-measure and refresh it when the order of the slowest files changes.
 */
export const LONGEST_FIRST = [
  'test/api/idempotency-args-sweep.test.mjs', // 416 s
  'test/search/catalog-search.test.mjs', // 400 s
  'test/agent/vorschlag-pin.test.mjs', // 242 s
  'test/landscape/copy.test.mjs', // 198 s
  'test/api/explain-permission-sweep.test.mjs', // 170 s
  'test/agent/dial-undraftable-sweep.test.mjs', // 166 s
  'test/api/conformance-b.test.mjs', // 163 s
  'test/api/conformance-d.test.mjs', // 160 s
  'test/vat/critic-composer-a1.test.mjs', // 146 s
  'test/api/book-adopt.test.mjs', // 137 s
  'test/core/store-write-chokepoint.test.mjs', // 135 s
  'test/core/store-generation-refusal.test.mjs', // 124 s
  'test/data/restore-chokepoint.test.mjs', // 114 s
  'test/ops/till-server.test.mjs', // 96 s
  'test/style/studio-sees-payloads.test.mjs', // 86 s
  'test/landscape/masked-copy-gate.test.mjs', // 80 s
  'test/style/result-payload-is-declared.test.mjs', // 80 s
  'test/critic/backup-tool-tables-critic.test.mjs', // 79 s
  'test/landscape/swap-durability.test.mjs', // 74 s
  'test/api/idempotency-reserved-keys.test.mjs', // 72 s
  'test/landscape/d253-policy.test.mjs', // 67 s
  'test/api/conformance-c.test.mjs', // 65 s
  'test/landscape/copy-immutability.test.mjs', // 62 s
  'test/core/store-durability.test.mjs', // 58 s
  'test/banking/bank-sync-offload.test.mjs', // 58 s
  'test/api/conformance.test.mjs', // 54 s
  'test/style/studio-call-is-overloaded.test.mjs', // 52 s
  'test/upgrade/pre-upgrade-backup.test.mjs', // 49 s
];

/**
 * `files` with the `LONGEST_FIRST` ones at the front (in that order), the rest in their given order.
 * @param {string[]} files
 */
export function orderForRun(files) {
  const given = new Set(files);
  const first = LONGEST_FIRST.filter((f) => given.has(f));
  const front = new Set(first);
  return [...first, ...files.filter((f) => !front.has(f))];
}
