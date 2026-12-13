// @ts-nocheck
/**
 * A dispatch that starts inside an open act (D269, decided 13.12.2026). A nested dispatch through the registry JOINS
 * the open act by design: every nested dispatch of the engine (`call_tool`, the batch verbs and `compose_entry` items,
 * a G01 firing through the invoker, the agent gate's approve replay) is a part of one person's act, and its day is the
 * act's day even when the clock passed midnight in between. A SECOND request that arrives while an act waits on a
 * synchronous port (a letter posted while its email is on the wire) is its own act: a test models it with
 * `asSeparateRequest`, which no engine path calls.
 *
 * SYNTHETIC BY CONSTRUCTION: invented names; no book data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { asSeparateRequest, dayInZone, inBookAct, observeBookActs } from '../../dist/core/time/day.js';

const ZURICH = 'Europe/Zurich';
const BEFORE = '2026-12-31T22:30:00.000Z'; // 23:30 on 31.12 in Zurich
const AFTER = '2026-12-31T23:30:00.000Z'; // 00:30 on 01.01 in Zurich

function movingClock(start) {
  let now = start;
  return { now: () => now, set: (v) => (now = v) };
}

test('a nested act with a moved clock shares the open act; a separate request cuts its own day and restores the open act', () => {
  let opened = 0;
  observeBookActs(() => opened++);
  try {
    const clock = movingClock(BEFORE);
    const out = inBookAct(clock, (c) => {
      const outer = dayInZone(ZURICH, c.now());
      clock.set(AFTER);
      const nested = inBookAct(clock, (ic) => dayInZone(ZURICH, ic.now()));
      const separate = asSeparateRequest(() => inBookAct(clock, (sc) => dayInZone(ZURICH, sc.now())));
      // Back in the outer act: its reads are still cut as its deciding instant.
      const after = dayInZone(ZURICH, c.now());
      return { outer, nested, separate, after };
    });
    assert.deepEqual(out, { outer: '2026-12-31', nested: '2026-12-31', separate: '2027-01-01', after: '2026-12-31' });
    assert.equal(opened, 2, 'the outer act and the separate request each open one act; the nested dispatch opens none');
  } finally {
    observeBookActs(undefined);
  }
});

test('a separate request that throws restores the open act', () => {
  const clock = movingClock(BEFORE);
  const day = inBookAct(clock, (c) => {
    dayInZone(ZURICH, c.now());
    clock.set(AFTER);
    assert.throws(() => asSeparateRequest(() => inBookAct(clock, () => { throw new Error('boom'); })));
    return dayInZone(ZURICH, c.now());
  });
  assert.equal(day, '2026-12-31');
});

test('through the registry: a verb dispatched inside an act with the clock past midnight answers the act\'s year; as a separate request, its own', () => {
  const clock = movingClock(BEFORE);
  const deps = { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen(), actor: 'studio' };
  const { workspaceId } = getAction('create_workspace').run(deps, { name: 'Jahreswechsel AG', idempotencyKey: 'nested-ws' });
  const cfg = getAction('vat_configure').run(deps, { workspaceId, method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'cfg' });
  assert.equal(cfg.ok, true, JSON.stringify(cfg));
  const yearOf = () => {
    const r = getAction('vat_periods').run(deps, { workspaceId });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.year;
  };
  const out = inBookAct(clock, (c) => {
    dayInZone(ZURICH, c.now()); // the outer act decides on 31.12 (Zurich is the default zone)
    clock.set(AFTER);
    return { nested: yearOf(), separate: asSeparateRequest(yearOf) };
  });
  assert.deepEqual(out, { nested: '2026', separate: '2027' });
});

test('no engine path calls asSeparateRequest: a nested dispatch of the engine is part of the outer act', () => {
  // The bare name, not the call text: an import under another name (`asSeparateRequest as x`) is caught too.
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(p)) files.push(p);
    }
  };
  walk(join(root, 'src'));
  const callers = files
    .map((p) => relative(root, p).split('\\').join('/'))
    .filter((f) => f !== 'src/core/time/day.ts' && readFileSync(join(root, f), 'utf8').includes('asSeparateRequest'));
  assert.deepEqual(callers, []);
});
