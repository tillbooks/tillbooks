// @ts-nocheck
/**
 * A25 §11 (D311): `approve_entries` approves exactly the entries that were in front of the reviewer, and `unflag_entry`
 * takes a mark away. Asserted on ROWS: how many review events exist after each call, and that the journal never moves.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace, manualPost } from '../api/support.mjs';

function book(seed = 'ae') {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId, accId } = mintWorkspace(deps, 'Mandat AG', `${seed}-ws`);
  const call = (name, input = {}, ws = workspaceId) => getAction(name).run(deps, { workspaceId: ws, ...input });
  let k = 0;
  const post = (amount = 5000) => call('post_entry', manualPost(accId, `${seed}-p${(k += 1)}`, amount)).entryId;
  const list = () => call('review_checks', { period: '2026-03' }).entries;
  const shown = (ids) => list().filter((e) => ids.includes(e.entryId)).map((e) => ({ entryId: e.entryId, seen: e.seen }));
  const events = () => deps.store.db.prepare('SELECT COUNT(*) AS n FROM entry_review').get().n;
  const journal = () => JSON.stringify([deps.store.db.prepare('SELECT * FROM journal_entry ORDER BY id').all(), deps.store.db.prepare('SELECT * FROM journal_line ORDER BY id').all()]);
  const status = (id) => list().find((e) => e.entryId === id).status;
  return { deps, workspaceId, accId, call, post, list, shown, events, journal, status };
}

test('approves exactly the entries named: one that arrives in between stays open, and the journal does not move', () => {
  const b = book();
  const ids = [b.post(), b.post(7000)];
  const entries = b.shown(ids);
  const late = b.post(9000);
  const before = b.journal();
  const res = b.call('approve_entries', { entries, idempotencyKey: 'k1' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual([res.approvedCount, res.skipped, b.events()], [2, [], 2]);
  assert.deepEqual([...ids, late].map(b.status), ['approved', 'approved', 'open']);
  assert.equal(b.journal(), before);
});

test('an entry that was marked, commented, reversed or got another reason since is left alone and named', () => {
  const b = book();
  const ids = [b.post(1100), b.post(1200), b.post(1300), b.post(1400), b.post(1500)];
  const entries = b.shown(ids);
  b.call('flag_entry', { entryId: ids[0], idempotencyKey: 'f' });
  b.call('comment_entry', { entryId: ids[1], text: 'Bitte zuerst fragen', idempotencyKey: 'c' });
  b.call('reverse_entry', { entryId: ids[2], idempotencyKey: 'r' });
  b.call('approve_entry', { entryId: ids[3], idempotencyKey: 'a' });
  const events = b.events();
  const res = b.call('approve_entries', { entries, idempotencyKey: 'k1' });
  assert.deepEqual(res.approved.map((e) => e.entryId), [ids[4]]);
  assert.deepEqual(res.skipped, [
    { entryId: ids[0], reason: 'changed' },
    { entryId: ids[1], reason: 'changed' },
    { entryId: ids[2], reason: 'changed' },
    { entryId: ids[3], reason: 'already_approved' },
  ]);
  assert.equal(b.events(), events + 1, 'nothing is written about what was left out');
  assert.equal(b.status(ids[0]), 'flagged');
  // A reason that appears without any review event counts too: here the round amount, once the setting names it.
  const [one] = b.shown([ids[1]]);
  b.call('settings_set', { key: 'review.round_from_minor', value: 10000, idempotencyKey: 's' });
  const round = b.post(20000);
  const seenRound = b.shown([round]);
  b.call('settings_set', { key: 'review.check_round', value: false, idempotencyKey: 's2' });
  assert.equal(b.call('approve_entries', { entries: [one, ...seenRound], idempotencyKey: 'k2' }).skipped.length, 1);
});

test('idempotent on rows: the same key replays, another list under it is refused, a second act finds them approved', () => {
  const b = book();
  const ids = [b.post(), b.post(7000)];
  const entries = b.shown(ids);
  const first = b.call('approve_entries', { entries, idempotencyKey: 'k1' });
  assert.deepEqual(b.call('approve_entries', { entries, idempotencyKey: 'k1' }), first);
  assert.equal(b.events(), 2);
  assert.equal(b.call('approve_entries', { entries: entries.slice(0, 1), idempotencyKey: 'k1' }).error, 'idempotency_key_conflict');
  const again = b.call('approve_entries', { entries, idempotencyKey: 'k2' });
  assert.deepEqual([again.approvedCount, again.skipped.map((s) => s.reason), b.events()], [0, ['already_approved', 'already_approved'], 2]);
});

test('refused as a whole, nothing written: an unknown id, another workspace, no token, a double, too many', () => {
  const b = book();
  const mine = b.shown([b.post()]);
  const other = b.call('create_workspace', { name: 'Fremd AG', idempotencyKey: 'other' });
  const theirAccounts = b.call('list_accounts', {}, other.workspaceId).accounts;
  const theirs = b.call('post_entry', manualPost((num) => theirAccounts.find((a) => a.number === num).id, 'foreign'), other.workspaceId).entryId;
  const refuse = (entries, error) => assert.equal(b.call('approve_entries', { entries, idempotencyKey: `x-${error}-${entries.length}` }).error, error);
  refuse([...mine, { entryId: 'entry_nope', seen: 'open|||' }], 'not_found');
  refuse([...mine, { entryId: theirs, seen: 'open||receipt|' }], 'not_found');
  refuse([{ entryId: mine[0].entryId, seen: '' }], 'invalid_input');
  refuse([...mine, ...mine], 'invalid_input');
  refuse([], 'invalid_input');
  refuse(Array.from({ length: 501 }, (_, i) => ({ entryId: `e${i}`, seen: 'x' })), 'invalid_input');
  assert.equal(b.events(), 0);
});

test('unflag: open again, the mark stays on record; an approval is never undone by it', () => {
  const b = book();
  const id = b.post();
  assert.deepEqual([b.call('unflag_entry', { entryId: id, idempotencyKey: 'u0' }).changed, b.events()], [false, 0]);
  b.call('flag_entry', { entryId: id, reason: 'Privat?', idempotencyKey: 'f' });
  const res = b.call('unflag_entry', { entryId: id, idempotencyKey: 'u1' });
  assert.deepEqual([res.status, res.changed, b.status(id), b.events()], ['open', true, 'open', 2]);
  assert.deepEqual(b.call('unflag_entry', { entryId: id, idempotencyKey: 'u1' }), res);
  b.call('approve_entry', { entryId: id, idempotencyKey: 'a' });
  assert.deepEqual([b.call('unflag_entry', { entryId: id, idempotencyKey: 'u2' }).status, b.status(id)], ['approved', 'approved']);
});

test('no right, no act: a bookkeeper and the agent role read the checks and approve or unmark nothing', () => {
  for (const role of ['bookkeeper', 'agent']) {
    const b = book(role);
    const id = b.post();
    b.call('flag_entry', { entryId: id, idempotencyKey: 'f' });
    const entries = b.shown([id]);
    b.call('invite_member', { email: `${role}@muster.ch`, role: 'bookkeeper', idempotencyKey: 'i' });
    const seat = b.call('list_members').members.find((m) => m.actorId === 'agent');
    b.call('set_role', { memberId: seat.memberId, role });
    b.deps.actor = 'agent';
    assert.equal(b.call('review_checks', { period: '2026-03' }).ok, true);
    for (const [verb, input] of [['approve_entries', { entries, idempotencyKey: 'k' }], ['unflag_entry', { entryId: id, idempotencyKey: 'u' }]]) {
      const res = b.call(verb, input);
      assert.equal(res.ok, false, `${role} ${verb}`);
      assert.equal(res.error, 'permission_denied');
    }
    assert.equal(b.events(), 1);
  }
});

test('withdraw_note takes a note back and puts it back: only its author, nothing else moves, one row per change', () => {
  const b = book('wn');
  const id = b.post();
  const { reviewId } = b.call('flag_entry', { entryId: id, reason: 'Ist das privat?', idempotencyKey: 'f' });
  const rows = () => b.deps.store.db.prepare('SELECT COUNT(*) AS n FROM entry_review_note_state').get().n;
  const notes = () => { const e = b.call('get_entry', { entryId: id }); return [e.notes.length, e.withdrawnNotes.length]; };
  const shown = () => b.list().find((e) => e.entryId === id);
  const [before, events] = [b.journal(), b.events()];
  assert.deepEqual([notes(), shown().note.text], [[1, 0], 'Ist das privat?']);

  b.deps.actor = 'someone-else';
  assert.equal(b.call('withdraw_note', { reviewId, idempotencyKey: 'w0' }).error, 'not_own_note');
  b.deps.actor = 'studio';
  const other = mintWorkspace(b.deps, 'Fremd AG', 'wn-other').workspaceId;
  assert.equal(b.call('withdraw_note', { reviewId, idempotencyKey: 'w0' }, other).error, 'not_found');
  assert.equal(rows(), 0);

  const { seen } = shown();
  const res = b.call('withdraw_note', { reviewId, idempotencyKey: 'w1' });
  assert.notEqual(shown().seen, seen, 'a note gone is a change to what was seen');
  assert.deepEqual([res.ok, res.changed, b.call('withdraw_note', { reviewId, idempotencyKey: 'w1' })], [true, true, res]);
  assert.equal(b.call('withdraw_note', { reviewId, idempotencyKey: 'w2' }).changed, false);
  assert.deepEqual([rows(), notes(), shown().note, shown().status], [1, [0, 1], null, 'flagged']);
  assert.equal(b.call('withdraw_note', { reviewId, withdrawn: false, idempotencyKey: 'w3' }).changed, true);
  assert.deepEqual([rows(), notes(), shown().note.text, b.events(), b.journal()], [2, [1, 0], 'Ist das privat?', events, before]);
});

test('the token holds the facts, not only the kind of reason: another twin or a second receipt is a change', () => {
  const b = book('tk');
  const id = b.post(200000);
  const before = b.shown([id])[0].seen;
  b.call('settings_set', { key: 'review.round_from_minor', value: 200000, idempotencyKey: 's' });
  assert.equal(b.shown([id])[0].seen, before, 'nothing about the entry changed');
  const up = b.call('files_upload', { title: 'Quittung', filename: 'q.txt', contentBase64: 'cQ==', mime: 'text/plain', idempotencyKey: 'u' });
  b.call('files_link', { fileId: up.file.id, entityKind: 'journal_entry', entityId: id, idempotencyKey: 'l' });
  const one = b.shown([id])[0].seen;
  const up2 = b.call('files_upload', { title: 'Quittung 2', filename: 'q2.txt', contentBase64: 'cTI=', mime: 'text/plain', idempotencyKey: 'u2' });
  b.call('files_link', { fileId: up2.file.id, entityKind: 'journal_entry', entityId: id, idempotencyKey: 'l2' });
  assert.equal(b.call('approve_entries', { entries: [{ entryId: id, seen: one }], idempotencyKey: 'k' }).skipped[0].reason, 'changed');
});

test('a rule on review.entry_approved runs once for every entry approved together, and never for a skipped one', () => {
  const b = book('au');
  const ids = [b.post(1100), b.post(1200), b.post(1300)];
  const rule = b.call('create_automation_rule', { name: 'Nach der Freigabe', trigger: { event: 'review.entry_approved' }, action: { tool: 'comment_entry', inputTemplate: { entryId: '{{result.entryId}}', text: 'geprüft' } }, enabled: true, idempotencyKey: 'r' });
  assert.equal(rule.ok, true, JSON.stringify(rule));
  const entries = b.shown(ids);
  b.call('flag_entry', { entryId: ids[2], idempotencyKey: 'f' });
  const res = b.call('approve_entries', { entries, idempotencyKey: 'k' });
  assert.equal(res.approvedCount, 2);
  const runs = () => b.deps.store.db.prepare('SELECT status, event_ref FROM automation_run').all();
  assert.deepEqual([runs().map((r) => r.status), new Set(runs().map((r) => r.event_ref)).size], [['ok', 'ok'], 2], JSON.stringify(runs()));
  b.call('approve_entries', { entries, idempotencyKey: 'k' });
  assert.equal(runs().length, 2, 'a repeated call is no second occurrence');
});

test('withdraw_note: the words of a check that ran are nobody\'s own, and a refusal is not remembered for the next', () => {
  const b = book('wm');
  const id = b.post(200000);
  b.post(200000); // twice the same: the preparation flags it
  b.call('prepare_period', { period: '2026-03', idempotencyKey: 'p' });
  const machine = b.deps.store.db.prepare("SELECT id FROM entry_review WHERE source <> 'manual' AND comment IS NOT NULL").get();
  assert.ok(machine, 'the preparation flags this entry');
  assert.equal(b.call('withdraw_note', { reviewId: machine.id, idempotencyKey: 'm' }).error, 'not_own_note');
  const { reviewId } = b.call('comment_entry', { entryId: id, text: 'meins', idempotencyKey: 'c' });
  const counted = () => b.call('review_status', { period: '2026-03' }).entries.find((e) => (e.entryId ?? e.id) === id).commentCount;
  assert.equal(counted(), 1);
  b.deps.actor = 'someone-else';
  assert.equal(b.call('withdraw_note', { reviewId, idempotencyKey: 'same' }).error, 'not_own_note');
  b.deps.actor = 'studio';
  assert.equal(b.call('withdraw_note', { reviewId, idempotencyKey: 'same' }).changed, true);
  assert.equal(counted(), 0, 'a note taken back is not counted');
});

test('the attention hub gives a mark the words of who marked it: with it, or stored right before it, never another\'s', () => {
  const b = book('hub');
  const id = b.post();
  let k = 0;
  const act = (name, input = {}) => assert.equal(b.call(name, { entryId: id, idempotencyKey: `h${(k += 1)}`, ...input }).ok, true);
  const reason = () => b.call('attention_list').items.find((i) => JSON.stringify(i).includes(id))?.subtitleParams.reason;
  act('comment_entry', { text: 'Ist das privat?' });
  act('flag_entry');
  assert.equal(reason(), 'Ist das privat?');
  act('approve_entry', { note: 'geklärt, passt so' });
  act('flag_entry');
  assert.equal(reason(), '', 'the words of the approval are no reason for the mark');
  act('unflag_entry');
  act('comment_entry', { text: 'meine Worte' });
  b.deps.actor = 'someone-else';
  act('flag_entry');
  assert.equal(reason(), '', 'nobody marks with the words of another');
  act('unflag_entry');
  act('flag_entry', { reason: 'Beleg fehlt' });
  assert.equal(reason(), 'Beleg fehlt');
  const later = b.call('comment_entry', { entryId: id, text: 'Nachtrag', idempotencyKey: 'later' });
  assert.equal(reason(), 'Beleg fehlt', 'a later note does not stand in for the mark');
  assert.equal(b.call('withdraw_note', { reviewId: later.reviewId, idempotencyKey: 'back' }).ok, true);
  assert.equal(reason(), 'Beleg fehlt', 'nor does taking it back empty it');
  act('unflag_entry');
  act('flag_entry');
  act('comment_entry', { text: 'erst markiert, dann gesagt warum' });
  b.deps.actor = 'studio';
  act('comment_entry', { text: 'Antwort' });
  assert.equal(reason(), 'erst markiert, dann gesagt warum');
});
