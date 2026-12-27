/**
 * EVERY WRITE OF THE ITEM PAGE GOES OVER ITS DESK. Found in the code, with the engine's own list of what writes, so a write that
 * comes later is found too: one that goes round the desk says «nichts geändert» after a lost answer, or nothing at all.
 */
import { resolve } from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { deskWrites, writesIn } from '../../../../test-support/deskWrites.mjs';
import { isWrite } from '../../../../test-support/itemBook.mjs';

const src = resolve(import.meta.dirname, '../../..');
/** What does not write the item, or names no verb of its own. Each says why, and one that is no longer needed goes. */
const NOT_THE_ITEM: Record<string, string[]> = {
  // A person's own view of the page, kept with the person.
  'lib/prefs.ts': ['prefs_reset', 'prefs_set'],
  // The kept views of a table: how a list looks, never what the item is.
  'components/TableList/viewShelf.ts': ['?', 'create_saved_view', 'delete_saved_view', 'update_saved_view'],
  // «Feedback» in the help of every page.
  'components/FeedbackDialog.tsx': ['prepare_feedback'],
  // The two ways to ask; whoever uses them names the verb, and is looked at there.
  'surfaces/Items/page/useRead.ts': ['?'],
  'surfaces/Items/page/parts/useCall.ts': ['?'],
  // Books what its forms name to it, with the way to write they were handed: they are looked at.
  'surfaces/Items/page/lager/useBook.ts': ['?'],
  // The name of a right, not a call.
  'lib/capabilities.ts': ['unlock_period'],
};

// The first question loads the engine's list: seconds, on a busy machine many.
beforeAll(() => void isWrite('get_item'), 90_000);

describe('the writes of the item page', () => {
  it('all go over the desk', () => {
    const { files, over, beside } = deskWrites({ entry: resolve(src, 'surfaces/Items/page/ItemWorkspace.tsx'), root: src, door: resolve(src, 'lib/desk.ts'), write: isWrite });
    expect(files).toBeGreaterThan(100);
    expect(beside).toEqual(NOT_THE_ITEM);
    // What the page is known to do is found, so the search itself is not blind.
    expect(Object.values(over).flat()).toEqual(
      expect.arrayContaining(['update_item', 'create_item', 'archive_item', 'unarchive_item', 'delete_item', 'item_components_set', 'item_site_set', 'item_copy_to_sites', 'item_set_margin_scheme', 'inventory_adjust_reverse', 'inventory_transfer', 'lot_set_status', 'supplier_price_upsert', 'supplier_price_rank_set', 'goods_receipt_accept_lines', 'inventory_stocktake_commit']),
    );
  });
  it.each([
    ['asked of the client', `await client.call('archive_item', {})`, ['archive_item']],
    ['asked of the way to read', `const call = useCall(); call('archive_item', {})`, ['archive_item']],
    ['one of two', `call(on ? 'archive_item' : 'get_item', {})`, ['archive_item']],
    ['read as a figure', `useRead('archive_item', {}, pick)`, ['archive_item']],
    ['a way of its own by the same name', `const send = useSend(); const go = () => send('archive_item', {})`, ['archive_item']],
    ['handed to a part by its page', `const Row = ({ write }: Props) => write('archive_item', {})`, ['archive_item']],
    ['a verb that is not named', `client.call(verb, {})`, ['?']],
    ['named in a constant', `const VERB = 'archive_item'; ask(VERB, {})`, ['archive_item']],
    ['named in a table', `const VERBS = { off: 'archive_item' }`, ['archive_item']],
    ['one of a list', `for (const verb of ['archive_item', 'get_item']) go(verb)`, ['archive_item']],
    ['named to a helper of its own', `book({ client }, { verb: 'archive_item' })`, ['archive_item']],
    ['handed, but not named', `beside({ act: async ({ send }) => send(verb, {}) })`, ['?']],
    ['the client under another name', `const ask = client.call; ask(verb, {})`, ['?']],
  ])('finds one that goes round it: %s', (_, code, beside) => {
    expect(writesIn(code, 'a.tsx', isWrite)).toEqual({ over: [], beside });
  });
  it.each([
    ['handed to the act', `beside({ act: async ({ send }) => send('archive_item', {}) })`, ['archive_item']],
    ['handed on', `const close = (send: Write) => send('archive_item', {})`, ['archive_item']],
    ['stored as a value typed', `put({ store: async ({ send }) => send('archive_item', {}) })`, ['archive_item']],
    ['named to a helper that was handed the way', `run({ act: ({ write: once, send }) => book({ write: once, send }, { verb: 'archive_item' }) })`, ['archive_item']],
    ['compared', `if (action === 'archive_item') look()`, []],
    ['a question', `client.call('get_item', {})`, []],
    ['asked first', `client.call('item_copy_to_sites', { dryRun: true })`, []],
  ])('lets one be: %s', (_, code, over) => {
    expect(writesIn(code, 'a.tsx', isWrite)).toEqual({ over, beside: [] });
  });
});
