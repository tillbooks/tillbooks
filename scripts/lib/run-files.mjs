// The node test run itself, started by `scripts/run-node-tests.mjs` (D279). It is `node --test` through node's
// `run()` API, for one reason: `node --test` sorts the files alphabetically whatever order it is given, and `run()`
// keeps the order, so the longest files can start first (`orderForRun` in ./test-limits.mjs). Everything else is
// what `node --test` does: each file in its own process, the same concurrency and timeout (in node 22 it bounds each
// FILE, see ./load-retry.mjs), the tap reporter (spec for a person at a terminal), and exit code 1 when a test fails
// (a TODO test that fails does not count).
//
// `--report` (owner decision, 21.12.2026): one JSON line per event on file descriptor 3, for the runner's load retry
// and its pass cache. `{"e":"seen","file":F}` the first time a file shows any sign of running, and
// `{"e":"fail","file":F,"type":T}` for every non-TODO failure (T is node's failureType), and
// `{"e":"done","file":F,"passed":bool,"types":[...],"ms":N}` when the file ends: node's verdict on it and the
// failureTypes known so far. node can report a failure inside a file after its done line, so the reader merges every
// `fail` line into the file's record. F is the file exactly as given on the command line.
//
// Usage: node scripts/lib/run-files.mjs <concurrency> <per-file timeout ms> <tap|spec> [--report] <file...>
import { realpathSync, writeSync } from 'node:fs';
import { resolve } from 'node:path';
import { run } from 'node:test';
import { spec, tap } from 'node:test/reporters';

const [concurrency, timeout, reporter, ...rest] = process.argv.slice(2);
const report = rest[0] === '--report';
const files = report ? rest.slice(1) : rest;
/** @type {Map<string, string>} absolute path (node's name for the file) -> the file as given */
const given = new Map(files.map((f) => [resolve(f), f]));
/** @type {Map<string, string>} the same, by real path too: node reports the tests INSIDE a file under its real path
 *  (`/private/var/...` for a `/var/...` temp file on macOS), while the file-level test keeps the name it was given. */
const byAnyPath = new Map(given);
for (const [abs, f] of given) {
  try {
    byAnyPath.set(realpathSync(abs), f);
  } catch {
    /* a missing file: node reports it under the given name */
  }
}

/** @param {object} line */
function emit(line) {
  if (!report) return;
  try {
    writeSync(3, `${JSON.stringify(line)}\n`);
  } catch {
    /* no reader on fd 3: the run itself goes on */
  }
}

const stream = run({ files: [...given.keys()], concurrency: Number(concurrency), timeout: Number(timeout) });

/** @param {any} data @returns {string | undefined} */
const fileOf = (data) => (typeof data?.file === 'string' ? byAnyPath.get(data.file) : undefined);
/** @type {Set<string>} */
const seen = new Set();
/** @type {Map<string, Set<string>>} */
const failTypes = new Map();
for (const type of ['test:dequeue', 'test:start', 'test:pass', 'test:fail', 'test:stdout', 'test:stderr', 'test:diagnostic']) {
  stream.on(type, (/** @type {any} */ data) => {
    const file = fileOf(data);
    if (file === undefined || seen.has(file)) return;
    seen.add(file);
    emit({ e: 'seen', file });
  });
}

let failed = false;
stream.on('test:fail', (event) => {
  if (event.todo) return;
  failed = true;
  const file = fileOf(event);
  if (file === undefined) return;
  const type = /** @type {any} */ (event.details?.error)?.failureType ?? 'unknown';
  const types = failTypes.get(file) ?? new Set();
  types.add(type);
  failTypes.set(file, types);
  // node may report a failure inside a file AFTER the file's own complete event: the reader merges these lines.
  emit({ e: 'fail', file, type });
});
// The file-level test (its name is the absolute path) completes once per file, after everything inside it.
stream.on('test:complete', (/** @type {any} */ event) => {
  if (event.nesting !== 0 || !given.has(event.name)) return;
  const file = /** @type {string} */ (given.get(event.name));
  const types = new Set(failTypes.get(file) ?? []);
  // node emits the file-level complete BEFORE the file-level fail (a timeout, a crash): take its own failure type.
  const own = event.details?.error?.failureType;
  if (event.details?.passed !== true && !event.todo) types.add(own ?? 'unknown');
  emit({ e: 'done', file, passed: event.details?.passed === true, types: [...types], ms: Math.round(event.details?.duration_ms ?? 0) });
});

const out = stream.compose(reporter === 'spec' ? spec : tap);
out.pipe(process.stdout);
out.on('end', () => {
  process.exitCode = failed ? 1 : 0;
});
