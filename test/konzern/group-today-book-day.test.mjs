// A46 K1: a group's "today" is its parent company's book day, in that company's `time.zone`, never a UTC cut
// (test/time/book-day-guard.test.mjs). At 23:30 UTC on 31 December it is already 1 January in Zurich.
import test from 'node:test';
import assert from 'node:assert/strict';
import { call, groupFile, makeGroup } from './fixture.mjs';

const atUtc = (deps, instant) => ({ ...deps, clock: Object.create(deps.clock, { now: { value: () => instant } }) });

test('group_get without asOf reads the parent company\'s book day (Zurich by default)', () => {
  const { deps, companies } = groupFile(2);
  try {
    const groupId = makeGroup(deps, companies);
    const r = call(atUtc(deps, '2026-12-31T23:30:00.000Z'), 'group_get', { groupId });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.asOf, '2027-01-01');
  } finally {
    deps.store.close();
  }
});

test('a parent company on time.zone UTC keeps the UTC day', () => {
  const { deps, companies } = groupFile(2);
  try {
    const groupId = makeGroup(deps, companies);
    const set = call(deps, 'settings_set', { workspaceId: companies[0], key: 'time.zone', value: 'UTC', idempotencyKey: 'kz-tz-utc' });
    assert.equal(set.ok, true, JSON.stringify(set));
    const r = call(atUtc(deps, '2026-12-31T23:30:00.000Z'), 'group_get', { groupId });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.asOf, '2026-12-31');
  } finally {
    deps.store.close();
  }
});
