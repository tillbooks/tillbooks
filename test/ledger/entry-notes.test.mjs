// @ts-check
/**
 * journal-2: `get_entry` hands over the notes on an entry (A25 comments, and a flag with its reason), oldest first,
 * and only this workspace's. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getEntry, postEntry } from '../../dist/core/ledger/index.js';
import { approveEntry, commentEntry, flagEntry } from '../../dist/core/review/index.js';
import { setup } from './support.mjs';
import { obj, objs, okOf } from '../support/narrow.mjs';

test('get_entry lists the notes in the order they were left; an act without words is none; another workspace sees none', () => {
  const { ctx, accounts } = setup();
  const posted = obj(okOf(postEntry(ctx, { date: '2026-03-02', description: 'Papier', source: 'manual', idempotencyKey: 'a', lines: [{ account: accounts['6500'], debit: 4200 }, { account: accounts['1000'], credit: 4200 }] })));
  const entryId = String(posted.entryId ?? obj(posted.entry ?? {}).id);
  const notes = () => objs(obj(okOf(getEntry(ctx, { entryId }))).notes, 'notes');
  assert.deepEqual(notes(), []);
  okOf(commentEntry(ctx, { entryId, text: 'Quittung folgt per Post', idempotencyKey: 'c1' }));
  okOf(approveEntry(ctx, { entryId, idempotencyKey: 'ap' }));
  okOf(flagEntry(ctx, { entryId, reason: 'Privatanteil?', idempotencyKey: 'f1' }));
  assert.deepEqual(notes().map((n) => [n.kind, n.text, n.by, n.source]), [
    ['comment', 'Quittung folgt per Post', ctx.actor, 'manual'],
    ['flag', 'Privatanteil?', ctx.actor, 'manual'],
  ]);
  // The rows carry the workspace themselves: a note filed under another one never answers here.
  ctx.store.db.exec('PRAGMA foreign_keys = OFF');
  ctx.store.db.prepare("UPDATE entry_review SET workspace_id = 'ws_other' WHERE comment = 'Privatanteil?'").run();
  assert.equal(notes().length, 1);
});
