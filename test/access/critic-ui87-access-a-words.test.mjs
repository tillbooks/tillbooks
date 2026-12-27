/**
 * Non-author probes of «Zugriff A» (US-A24.29), the words. Through `action.run` on a real book: from EVERY set of an
 * area's own and borrowed rights (words, uneven sets, ticks whole, partial and off) beside a changing background, every
 * word and every tick of that area. The oracle below restates the spec from the published table and calls none of the
 * functions under test. Invented names only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { AREA_TABLE, CAPABILITY_IDS } from '../../dist/core/access/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const LADDER = ['lesen', 'bearbeiten', 'freigeben'];
const sorted = (xs) => [...xs].sort();

function world() {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  const run = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  const roleId = run('define_role', { name: 'Probe', capabilities: [], idempotencyKey: 'p' }).roleId;
  const put = deps.store.db.prepare('SELECT capabilities_json AS j FROM role_def WHERE workspace_id = ? AND id = ?');
  const stored = () => JSON.parse(put.get(workspaceId, roleId).j);
  let n = 0;
  const reset = (rights) => assert.equal(run('define_role', { roleId, capabilities: [...rights], idempotencyKey: `r${++n}` }).ok, true);
  return { deps, workspaceId, run, roleId, stored, reset };
}

/** The spec, restated: what the ladder of an area reads for a set of rights. */
function reads(e, held) {
  const own = e.rights.filter((r) => LADDER.includes(r.step));
  const fits = e.words.filter((w) => {
    const upto = w === 'kein' ? -1 : LADDER.indexOf(w);
    const ladder = own.every((r) => held.has(r.id) === LADDER.indexOf(r.step) <= upto);
    return ladder && (e.readWith === undefined || held.has(e.readWith) === (w !== 'kein'));
  });
  assert.ok(fits.length <= 1);
  return fits[0] ?? 'teilweise';
}

/** What the set must be after an act, or null where the word cannot be true. */
function after(e, held, act) {
  const next = new Set(held);
  if (act.word === 'kein') {
    if (e.readWith !== undefined && held.has(e.readWith)) return null;
    for (const r of e.rights) next.delete(r.id);
  } else if (act.word !== undefined) {
    for (const r of e.rights) {
      if (!LADDER.includes(r.step)) continue;
      if (LADDER.indexOf(r.step) <= LADDER.indexOf(act.word)) next.add(r.id);
      else next.delete(r.id);
    }
    if (e.readWith !== undefined) next.add(e.readWith);
  } else {
    const [tick, on] = Object.entries(act)[0];
    for (const r of e.rights) if (r.step === tick) next[on ? 'add' : 'delete'](r.id);
    if (on && reads(e, held) === 'kein' && e.words.includes('lesen')) {
      for (const r of e.rights) if (r.step === 'lesen') next.add(r.id);
      if (e.readWith !== undefined) next.add(e.readWith);
    }
  }
  return next;
}

let seed = 87;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >>> 8) / 0x800000;

function probe(entries) {
  const w = world();
  let acts = 0;
  let refused = 0;
  for (const e of entries) {
    const decides = [...e.rights.map((r) => r.id), ...(e.readWith ? [e.readWith] : [])];
    const others = CAPABILITY_IDS.filter((c) => !decides.includes(c));
    const todo = [...e.words.map((word) => ({ word })), ...e.ticks.flatMap((t) => [{ [t]: true }, { [t]: false }])];
    for (let mask = 0; mask < 2 ** decides.length; mask++) {
      const density = mask % 3 === 0 ? 0 : mask % 3 === 1 ? 0.5 : 1;
      const held = new Set([...decides.filter((_, i) => mask & (1 << i)), ...others.filter(() => rnd() < density)]);
      for (const act of todo) {
        w.reset(held);
        const said = `${e.id} {${decides.filter((c) => held.has(c))}} ${JSON.stringify(act)}`;
        const want = after(e, held, act);
        const r = w.run('set_role_area', { roleId: w.roleId, area: e.id, ...act });
        acts += 1;
        if (want === null) {
          assert.equal(r.error, 'area_read_elsewhere', said);
          assert.equal(r.capability, e.readWith);
          assert.deepEqual(sorted(w.stored()), sorted(held), `${said}: a refusal writes nothing`);
          refused += 1;
          continue;
        }
        assert.equal(r.ok, true, `${said}: ${JSON.stringify(r)}`);
        const now = new Set(w.stored());
        assert.equal(w.stored().length, now.size, 'a set');
        assert.deepEqual(sorted(now), sorted(want), said);
        assert.deepEqual(sorted(r.given), sorted([...now].filter((c) => !held.has(c))), `${said}: given`);
        assert.deepEqual(sorted(r.taken), sorted([...held].filter((c) => !now.has(c))), `${said}: taken`);
        assert.equal(r.changed, r.given.length + r.taken.length > 0);
        if (act.word) assert.equal(reads(e, now), act.word, `${said}: read back`);
        const moved = AREA_TABLE.flatMap((x) => {
          const ticks = x.ticks.filter((k) => tickOf(x, k, held) !== tickOf(x, k, now));
          if (reads(x, held) === reads(x, now) && ticks.length === 0) return [];
          return [{ area: x.id, from: reads(x, held), to: reads(x, now), ...Object.fromEntries(ticks.map((k) => [k, tickOf(x, k, now)])) }];
        });
        assert.deepEqual(r.areas, moved, `${said}: the areas that read differently`);
        if (r.changed) {
          const back = w.run('set_role_area', { roleId: w.roleId, rights: { give: r.taken, take: r.given } });
          assert.equal(back.ok, true, `${said}: ${JSON.stringify(back)}`);
          assert.deepEqual(sorted(w.stored()), sorted(held), `${said}: and back`);
          assert.deepEqual([sorted(back.given), sorted(back.taken)], [sorted(r.taken), sorted(r.given)]);
        }
      }
    }
  }
  return { acts, refused };
}

const half = Math.ceil(AREA_TABLE.length / 2);
/** A tick as the table on disk says it: all, some or none of its rights. */
function tickOf(e, tick, held) {
  const own = e.rights.filter((r) => r.step === tick).map((r) => r.id);
  const n = own.filter((c) => held.has(c)).length;
  return n === 0 ? 'none' : n === own.length ? 'all' : 'some';
}

test('every set, every word, every tick, against the table on disk (first half of the areas)', (t) => {
  const { acts } = probe(AREA_TABLE.slice(0, half));
  t.diagnostic(`${acts} acts`);
  assert.ok(acts > 1000, `${acts}`);
});
test('every set, every word, every tick, against the table on disk (second half)', (t) => {
  const { acts, refused } = probe(AREA_TABLE.slice(half));
  t.diagnostic(`${acts} acts, ${refused} refused`);
  assert.ok(acts > 1000 && refused > 0, `${acts} ${refused}`);
});

test('list_roles: the words, the ticks and the choices of every role are what the stored rights say', () => {
  const w = world();
  for (let i = 0; i < 120; i++) {
    const held = new Set(CAPABILITY_IDS.filter(() => rnd() < (i % 10) / 9));
    w.reset(held);
    const role = w.run('list_roles').roles.find((r) => r.id === w.roleId);
    for (const e of AREA_TABLE) {
      const s = role.areas.find((a) => a.area === e.id);
      assert.equal(s.word, reads(e, held), `${e.id}`);
      for (const tick of ['export', 'verwalten']) {
        const rights = e.rights.filter((r) => r.step === tick);
        const n = rights.filter((r) => held.has(r.id)).length;
        assert.equal(s[tick], rights.length === 0 ? undefined : n === 0 ? 'none' : n === rights.length ? 'all' : 'some');
      }
      assert.deepEqual([...s.choices], e.words.filter((word) => after(e, held, { word }) !== null), `${e.id}: choices`);
      // Point 6: «kein» with no tick beside it means the role holds nothing of the area.
      if (s.word === 'kein' && [s.export, s.verwalten].every((t) => t === undefined || t === 'none')) {
        assert.equal(e.rights.some((r) => held.has(r.id)), false, `${e.id} hides a right`);
      }
    }
    // Every right the role holds shows in the state of its own area.
    for (const c of held) {
      const e = AREA_TABLE.find((x) => x.rights.some((r) => r.id === c));
      const s = role.areas.find((a) => a.area === e.id);
      assert.ok(s.word !== 'kein' || ['all', 'some'].includes(s.export) || ['all', 'some'].includes(s.verwalten), `${c} is hidden`);
    }
  }
});
