// A46 US-A46.18: one search over the companies of a group. Every company, person, paper and file is invented.
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, grant, seatPerson, auditRows, journalCounts } from './fixture.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';
import { STUDIO, k2World, hideFrom, groupKey, setDepth } from './k2-fixture.mjs';

let n = 0;
const key = (p) => `${p}-${(n += 1)}`;
const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r).slice(0, 600)), r);
const must = (w, company, verb, input) => ok(call(STUDIO(w.deps), verb, { workspaceId: company, ...input }));
const contact = (w, company, name) => must(w, company, 'create_contact', { partyRole: 'both', name, idempotencyKey: key('c') }).contact.id;
const file = (w, company, title) => must(w, company, 'files_upload', { filename: `${title}.txt`, title, mime: 'text/plain', contentBase64: Buffer.from(`${company} ${title}`).toString('base64'), idempotencyKey: key('f') });
const find = (w, input, actor = 'studio') => call({ ...w.deps, actor }, 'group_search', { groupId: w.g, ...input });
const hits = (r) => Object.fromEntries(ok(r).companies.map((c) => [c.company, c.results.map((x) => x.title)]));

function world({ on = true } = {}) {
  const w = k2World({ n: 3, depth: 'view' });
  if (on) groupKey(w.deps, w.g, 'group.search', 'on', key('s'));
  contact(w, w.P, 'Beispiel Garten GmbH');
  contact(w, w.S, 'Garten Muster AG');
  contact(w, w.S, 'Beispiel Velo AG');
  return w;
}

test('one search finds the contacts of every company, each under its own, and names the companies that hold none', () => {
  const w = world();
  const before = journalCounts(w.deps, w.companies);
  const audit = w.companies.map((c) => auditRows(w.deps, c).length);
  const r = ok(find(w, { q: 'garten' }));
  assert.deepEqual(hits(r), { [w.P]: ['Beispiel Garten GmbH'], [w.H]: [], [w.S]: ['Garten Muster AG'] });
  assert.deepEqual([r.total, r.hidden, r.companiesRead, r.in, r.typos], [2, 0, 3, 'records', undefined]);
  assert.deepEqual(find(w, { q: 'garten' }), r, 'the same call, the same answer');
  assert.deepEqual(journalCounts(w.deps, w.companies), before);
  const rows = w.companies.map((c, i) => auditRows(w.deps, c).slice(audit[i]));
  assert.deepEqual(rows.map((x) => x.length), [2, 2, 2], 'one audit row per company and call');
  assert.equal(JSON.stringify(rows).toLowerCase().includes('garten'), false, 'the words searched are not kept');
  // Each company says of itself what its own search says.
  for (const c of r.companies) assert.deepEqual(c.results, must(w, c.company, 'search_global', { q: 'garten' }).results);
});

test('a wrong letter is forgiven only when no company holds the word as typed', () => {
  const w = world();
  contact(w, w.H, 'Gartes Holz AG');
  assert.deepEqual(hits(find(w, { q: 'garten' }))[w.H], [], 'a near miss does not stand beside a real hit');
  const near = ok(find(w, { q: 'gartem' }));
  assert.equal(near.typos, true);
  assert.equal(near.companies.find((c) => c.company === w.S).total, 1);
  assert.equal(ok(find(w, { q: 'gartem', typos: 'off' })).total, 0);
});

test('files: title, file name and tags of every company, and records stay out', () => {
  const w = world();
  file(w, w.P, 'Mietvertrag Lager');
  file(w, w.S, 'Mietvertrag Büro');
  assert.deepEqual(hits(find(w, { q: 'mietvertrag', in: 'files' })), { [w.P]: ['Mietvertrag Lager'], [w.H]: [], [w.S]: ['Mietvertrag Büro'] });
  assert.equal(ok(find(w, { q: 'garten', in: 'files' })).total, 0);
});

test('at most the asked number per company, and the answer says there is more', () => {
  const w = world();
  for (let i = 0; i < 4; i += 1) contact(w, w.S, `Garten Nummer ${i}`);
  const s = ok(find(w, { q: 'garten', limit: 2 })).companies.find((c) => c.company === w.S);
  assert.deepEqual([s.results.length, s.total, s.hasMore], [2, 5, true]);
  for (let i = 0; i < 3; i += 1) file(w, w.S, `Plan ${i}`);
  const f = ok(find(w, { q: 'plan', in: 'files', limit: 2 })).companies.find((c) => c.company === w.S);
  assert.deepEqual([f.results.length, f.total, f.hasMore], [2, 3, true]);
  assert.equal(find(w, { q: 'garten', limit: 0 }).error, 'invalid_limit');
});

test('separation: a company the person may not read is neither searched nor named, and a kind closed there is absent', () => {
  const w = world();
  assert.equal(find(w, { q: 'garten' }, 'p-anna').error, 'permission_denied', 'no grant, no search');
  for (const c of [w.P, w.H]) seatPerson(w.deps, c, 'p-anna', 'anna@muster.example', 'bookkeeper', 'active', key('seat'));
  hideFrom(w.deps, w.S, 'p-anna', 'anna@muster.example');
  grant(w.deps, w.g, 'p-anna');
  file(w, w.S, 'Garten Plan');
  for (const where of ['records', 'files']) {
    const r = ok(find(w, { q: 'garten', in: where }, 'p-anna'));
    assert.deepEqual([r.companies.map((c) => c.company).sort(), r.hidden], [[w.P, w.H].sort(), 1], where);
    assert.equal(JSON.stringify(r).includes(w.S), false, `${where}: the hidden company is not named`);
  }
  // Per kind the company's own search decides, so the group finds for this person what the company finds for them.
  const own = call({ ...w.deps, actor: 'p-anna' }, 'search_global', { workspaceId: w.P, q: 'garten' });
  assert.deepEqual(ok(find(w, { q: 'garten' }, 'p-anna')).companies.find((c) => c.company === w.P).results, own.results);
});

test('per kind the rights of the person in that company decide, as in the company itself', () => {
  const w = world();
  // One record of a kind each of three roles may not read, all named alike; the invoice carries an amount.
  must(w, w.P, 'hr_employee_upsert', { employee: { firstName: 'Rahel', lastName: 'Zebrula', startsOn: '2026-01-01', employmentPct: 100 }, idempotencyKey: key('e') });
  const customer = contact(w, w.P, 'Zebrula Garten AG');
  must(w, w.P, 'deals_create', { contactId: customer, title: 'Zebrula Übernahme', valueMinor: 500000, idempotencyKey: key('d') });
  must(w, w.P, 'create_document', { type: 'invoice', contactId: customer, currency: 'CHF', lines: [{ description: 'Zebrula Hecke', unitPriceMinor: 123400 }], idempotencyKey: key('i') });
  const books = must(w, w.P, 'define_role', { name: 'Nur Bücher', capabilities: ['read_books'], idempotencyKey: key('r') }).roleId;
  const kinds = {};
  for (const [actor, role] of [['p-view', 'viewer'], ['p-treu', 'treuhaender'], ['p-book', 'bookkeeper'], ['p-only', books]]) {
    seatPerson(w.deps, w.P, actor, `${actor}@muster.example`, role, 'active', key('seat'));
    grant(w.deps, w.g, actor);
    for (const identitySource of [undefined, 'served_subject']) {
      const deps = { ...w.deps, actor, ...(identitySource === undefined ? {} : { identitySource }) };
      const own = ok(call(deps, 'search_global', { workspaceId: w.P, q: 'zebrula', limit: 50, typos: 'off' }));
      const group = ok(call(deps, 'group_search', { groupId: w.g, q: 'zebrula', limit: 50, typos: 'off' })).companies.find((c) => c.company === w.P);
      const { ok: _ok, q: _q, ...same } = own;
      assert.deepEqual({ results: group.results, total: group.total, hasMore: group.hasMore, failedKinds: group.failedKinds, truncatedKinds: group.truncatedKinds }, same, `${actor} ${identitySource}`);
      kinds[actor] = [...new Set(group.results.map((r) => r.entityKind))].sort();
    }
  }
  const all = [...new Set(ok(find(w, { q: 'zebrula', limit: 50 })).companies.find((c) => c.company === w.P).results.map((r) => r.entityKind))].sort();
  assert.deepEqual(all, ['contact', 'deal', 'document', 'employee'], 'the owner finds all four');
  assert.equal(kinds['p-view'].includes('employee'), false);
  assert.equal(kinds['p-treu'].includes('deal'), false);
  assert.deepEqual(kinds['p-only'], [], 'who reads the books only finds neither the customer nor the invoice');
});

test('the group log keeps no digest of the words, and an unknown kind is refused before any company is read', () => {
  const w = world();
  const [, digests] = [ok(find(w, { q: 'garten' })), fixtureDb(w.deps.store).prepare("SELECT DISTINCT args_digest AS d FROM group_audit WHERE verb = 'group_search'").all()];
  ok(find(w, { q: 'velo' }));
  assert.deepEqual(fixtureDb(w.deps.store).prepare("SELECT DISTINCT args_digest AS d FROM group_audit WHERE verb = 'group_search'").all(), digests, 'the group log keeps no trace of the words, not even a digest');
  const audit = auditRows(w.deps, w.P).length;
  assert.equal(find(w, { q: 'garten', entityKinds: ['mond'] }).error, 'unknown_entity_kind');
  assert.equal(auditRows(w.deps, w.P).length, audit, 'refused before any company is read');
});

test('off until a person turns it on, closed below the depth view, and every wrong word is named', () => {
  const w = world({ on: false });
  assert.equal(find(w, { q: 'garten' }).reason, 'group_search_off');
  assert.notEqual(call({ ...w.deps, actor: 'agent' }, 'group_setting_set', { groupId: w.g, key: 'group.search', value: 'on', idempotencyKey: key('a') }).ok, true, 'an agent does not turn it on');
  groupKey(w.deps, w.g, 'group.search', 'on', key('s'));
  assert.equal(find(w, { q: 'g' }).error, 'query_too_short');
  assert.equal(find(w, { q: 'garten', entityKinds: ['mond'] }).error, 'unknown_entity_kind');
  assert.deepEqual([find(w, { q: 'garten', in: 'files', entityKinds: ['contact'] }).field, find(w, { q: 'garten', in: 'files', typos: 'one' }).field], ['entityKinds', 'typos']);
  assert.deepEqual(hits(find(w, { q: 'garten', entityKinds: ['item'] })), { [w.P]: [], [w.H]: [], [w.S]: [] });
  setDepth(w.deps, w.g, 'off', key('d'));
  assert.equal(find(w, { q: 'garten' }).reason, 'group_depth');
});
