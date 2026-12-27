// @ts-nocheck
/**
 * D278 (no prison), G1 re-cut v4.3 build commit 1: with `items.units` OFF, every line verb answers and stores what
 * the accepted golden says, byte for byte (design `docs/planning/critics/g1-recut-design-v4-2012.md`, section 7).
 *
 * The golden (`g1-golden/units-off.golden.json`) was recorded BEFORE the refactor by `g1-golden/record.mjs`: its
 * develop-shaped half on `origin/develop` and on the merge of develop into the G1 head, the two diffed and every
 * difference ruled before acceptance (round 2 m-c); its G1-only half on the merge. Recorded 20.12.2026: the develop
 * half on `origin/develop` at `8dd29e777` and on the merge `205b1f98b`, 0 differences (a quote's random accept token
 * masked); every G1-only column NULL. NEVER regenerate it to make this
 * test pass: a difference is a finding (r8 checkpoint). SYNTHETIC BY CONSTRUCTION.
 *
 * Re-recorded 20.12.2026 for the r8 checkpoint (F1, F2), `origin/develop` still at `8dd29e777`:
 *  - develop half: five more develop line paths (order charges split and the remainder, the draft hint, an
 *    open-items import, a Serie pending change applied by a run, a confirmed index clause). The golden IS the
 *    `origin/develop` recording. The G1 head differs in 6 places, all the draft hint's `version` token (G1 hashes
 *    the null stamp into it, `draftHint.ts` versionOf): reported to the orchestrator, not masked, so this half is
 *    red on the G1 head until that is ruled.
 *  - g1order half (F1): the order label step's answer and rows are the `origin/develop` recording (`ok:true`, no
 *    unit); the factor step expects `unit_factor_invalid` as documents answer it (A4) and writes nothing. Red on the
 *    r7 head (`setting_off` from `lineUnitFor`) until the wiring routes orders through the decider.
 *
 * Re-recorded 20.12.2026 after merging `origin/develop` at `9fe829f38` (K2 added `account.ic_account`,
 * `account.ic_partner_company` and `journal_line.ic_partner_company`): the develop half recorded on that develop
 * and on the merge, 0 differences; against the previous golden the only change is those three develop columns (0,
 * null, null on every row), 0 other differences in any half.
 *
 * v4.8 rule 3 (20.12.2026): the `currency` half added (every path that changes a record's currency or copies lines
 * into another one, units off). Its golden IS the `origin/develop` recording at `01b66ee76`; the other three halves are
 * unchanged (0 differences on that develop and on the head). On the head the currency half answers and stores every
 * develop column byte for byte (0 step differences, 0 row differences) and differs ONLY in two G1-only columns, which
 * are not NULL with units off: `price_list_item.created_by` (the price-row store records the author of a list price)
 * and `so_line.price_row_id` (the order duplicate priced from a list row links it). Reported to the coordinator, not
 * masked: this half's row test is red on the head until that is ruled.
 *
 * v4.9 (coordinator ruling 20.12.2026, design section 7): the two columns are split by what they do.
 * `price_list_item.created_by` is an audit column no later switch reads: accepted non-NULL with units off, recorded
 * into the golden's currency `g1OnlyNonNull` (the ONE named exception, held by the test below). `so_line.price_row_id`
 * is a link a later units-on switch reads: gated behind units (NULL with units off). Two steps added at the end of the
 * currency half (a document and an order the EUR list prices) showed `document_line.price_row_id` written the same
 * way, so it takes the same gate. The half re-recorded on `origin/develop`; the golden IS that recording plus the one
 * exception, and the head matches it with 0 differences.
 *
 * Re-recorded 21.12.2026 on `claude/train-2112` (the landing train that merges KR1/KR2 and K1 beside G1) with this
 * recorder, the way the K2 columns were taken in: the train adds develop-side schema, not G1 behaviour. Against the
 * previous golden the change is additive only, in every half, proved cell by cell: (a) four nullable KR columns,
 * NULL on every row (`account.cost_center_rule`, `account.cost_center_fixed_id`: 74 rows in each half;
 * `journal_line.project_id`, `journal_line.axis_exempt`: 17 rows, develop half); (b) the K1 configuration ledger
 * table `config_change`, whose rows (develop 4, currency 2, g1 and g1order 0) are one to one the copies of the
 * `workspace_setting_change` rows the golden already held (area `settings`, `area_row_id` = that row's id, the same
 * key and value). With those removed, every step answer, every other table and column, and `g1OnlyNonNull` are
 * byte for byte the previous golden: 0 differences in any G1 line, item or price-row table.
 *
 * Re-recorded 22.12.2026 on `claude/fix-purchase-units-c` (D02 section 7b): two additive columns, `item.cost_exact_minor`
 * and `item.cost_exact_milli`, NULL on both item rows of every half. With them removed every step and every row is the
 * previous golden: 0 differences, compared cell by cell before writing.
 *
 * Re-recorded 22.12.2026 for D315 (the owner's rule that every entry is stored at once): a document line sent with its
 * id now keeps it, where every save minted a new one, for every caller and with units on or off. This is the ONE wanted
 * difference from develop. Proved against the previous golden by folding every `docline_n` into one token: 0
 * differences in any answer, amount, stamp or row of any half; what else moved are digests over those ids (the draft
 * hint's `version`, `idempotency_args.args_hash` and `field_hashes_json`).
 *
 * Re-recorded 22.12.2026 a second time (the line link critic's repair): an unchanged line sent WITHOUT its id keeps its
 * stored id too (`draftLineMatch.ts`), so what hangs on it follows one id. The same proof, cell by cell with every
 * `docline_n` folded into one token: 200 cells of the develop half moved, 192 of them ids, 8 digests over ids (the draft
 * hint's `version`, `args_hash`, `field_hashes_json`); 0 differences in any amount, stamp or answer, 0 in the other halves.
 *
 * Re-recorded 22.12.2026 once more for D311 and D315 (A10 US-A10.26 to US-A10.29), additive only, proved cell by cell:
 * four nullable columns (`document.title`, `document.customer_reference`, `document_line.price_open` NULL on every
 * row; `document_line.price_origin` calculated, typed or source), the table `document_revision` (the drafts an update
 * changed), and in the answer that reads ONE document its texts, `rows`, `parts` and per line `priceOpen`,
 * `priceOrigin` and `source` (null everywhere here). With those removed, every step answer, stored answer, price,
 * amount, stamp and row of every half is the previous golden: 0 differences.
 *
 * Edited by hand 22.12.2026 (not re-recorded): `document_item_changes_apply` now names each applied line by `lineId`, as
 * its read already did, so the Studio matches by id. One key added to one develop answer (`docline_63`, the id the read
 * answers one step earlier), and the same key to the replay copy of that answer in the `idempotency` table (key
 * `g-dh-a`). Every other answer, every other stored row and both version tokens are untouched.
 *
 * Re-recorded on `claude/build-invoice-1-engine-c`, which merged the two above (after that merge: 0 differences, ids included).
 * It is for A10 US-A10.31 (a draft's version is a stored counter, a save writes the difference). Proved
 * against the previous golden, develop half: one audit row for the one item change taken; one line sent without an id
 * (`Versand`) keeps the id of the line it is, so the draft's history no longer says removed and added; the digests that
 * hash an id or a version. In every half, additive: `document.draft_version`, `draftVersion` in a document answer. The
 * hint's `version` is the counter with a mark, no longer a hash of the lines. With those removed every price, amount,
 * stamp, answer and row of every half is the previous golden: 0 differences in the g1, g1order and currency halves.
 *
 * Edited 22.12.2026 in five cells (not re-recorded): `document_revision.state_json` holds the difference to the state
 * before it instead of the whole state again. Proved before the edit: the 12 states read back (`statesOf`) are equal in
 * both, and every answer and every other cell of every half is the golden's.
 *
 * Re-recorded 22.12.2026 on `claude/build-invoice-1-sheet-c` for unit 1b (A11, the printed sheet), the critic's finding 2 of round 2. Compared with
 * the previous golden field by field, JSON columns opened: 18 paths differ, all on the ONE issued invoice of the develop half. Its frozen
 * snapshot is version 2 (per line `id`, `itemNumber`, `unit`, `vatKind`; per rate `kind`, `reason`; the block `sheet`); its stored PDF is a
 * drawn page (size, hash, reference, content); its issue answers `warnings` for what the paper lacks, and so does the stored replay. No
 * amount, number, price, stamp, ledger row or other answer differs: 0 differences in the g1, g1order and currency halves.
 *
 * Re-recorded 22.12.2026 for A10 US-A10.32 (a line keeps what it was agreed at), additive only, compared field by field with
 * JSON columns opened: five nullable columns of `document_line` (`agreed_price_minor`, `agreed_unit`, `agreed_unit_num`,
 * `agreed_unit_den`, `agreed_deviation_reason`) and the same five in the lines of a `document_revision`. The price and the
 * unit's name are set on the 12 converted lines of the develop half and NULL everywhere else; the factors and the reason are
 * NULL on every row. Nothing was removed, no other value differs, and no verb answers differently.
 *
 * One cell added 23.12.2026 (landing train, from `claude/sec-insights-names-c`): the develop-side column
 * `stored_file_blob.names_payers` (the mark that a filed statement names payers), 0 on the one row. The recorder's
 * answer compared with the golden cell by cell: that cell is the only difference in all four halves.
 *
 * Extended 22.12.2026 for D00 US-D00.14a (an item's own expense account and input VAT code), the way the K2 and KR
 * columns were taken in, but NOT re-recorded: the two new nullable columns (`item.expense_account_id`,
 * `item.purchase_tax_code`) were written into the previous golden as NULL on every `item` row (two rows in each half),
 * and no other cell was touched. So this test proves the change is additive only.
 *
 * 22.12.2026, D00 US-D00.25 (item history): the golden is UNCHANGED. One table was added that a units-off book fills too,
 * `item_history` (who changed which item field; its ids are random, so it cannot stand in a golden). It is named in
 * LATER_TABLES and left out of the comparison, and only it: every other table, column and answer is compared as before.
 *
 * Re-recorded 23.12.2026 for D04.2 (a line keeps how its price was made), additive only, compared field by field with JSON columns
 * opened: the nullable column `price_trace_id` of `document_line` (110 rows), of `so_line` (23) and in the lines of a
 * `document_revision` (8), and the table `price_trace` in the develop and the currency half. Nothing was removed, no other value
 * differs, and no verb answers differently.
 *
 * Three rows added 23.12.2026 for C02 US-C02.7 (a quote keeps its paper from the day it is sent): `document_snapshot`
 * holds one frozen paper for each of the three quotes the develop half sends. The recorder's answer compared with the
 * golden cell by cell before writing: these rows are the only difference in all four halves, no other cell was touched.
 *
 * Extended 23.12.2026 for D04.3a (a discount typed on one line), but NOT re-recorded: the new nullable columns `discount_kind`,
 * `discount_value` and `discount_qty` of `document_line` (110 rows) and `so_line` (23) and `net_minor` of `so_line_invoice` (14)
 * were written into the previous golden as NULL, and no other cell was touched. The lines of a `document_revision` do not name
 * a discount they do not have. So this test proves the change is additive only.
 *
 * Three cells added 23.12.2026 (landing train of `claude/build-invoice-1-ledger-c`, A10 US-A10.32): the answer that reads ONE
 * invoice names the lines that depart from what was agreed (`agreedPriceDiffers`), an empty list in the three answers here
 * (develop steps 6 and 63, g1 step 7). The recorder's answer compared field by field, JSON columns opened: nothing else differs.
 *
 * Three cells edited by hand 23.12.2026 (A13, `create_credit_note` refuses a field it does not know; allowed by the money
 * critic, `docs/critics/invoice-line-points-r1.md`): the recorder's step «E1 credit partial positions» sent `positions: [1]`,
 * which the verb never read, so it credited the whole invoice. The step loses that field and keeps its tag. Moved: the step's
 * own input, and `args_hash` and `field_hashes_json` of that input. No answer, amount or row.
 *
 * Re-recorded 24.12.2026 (train 13): two additive columns, `journal_entry.reversed_day` (A07 §3.1b, 2 rows) and
 * `tax_code.paper_text` (A05 US-A05.6, 56 rows), NULL on every row. Without them every step and every row of the four
 * halves is the previous golden: 0 differences, compared before writing.
 *
 * Extended 23.12.2026 for D346 (A11 US-A11.32, .33), NOT re-recorded: three nullable columns written into the previous golden as
 * NULL on every row (`contact.requires_reference`, `document.cost_center_id`, `document_line.cost_center_id`), and the last two as
 * null in the lines and the document of six `document_revision` states, which hold nothing else new (compared with the key left
 * out). No answer of any verb differs in any half.
 *
 * 24.12.2026 (train 15a, D330): `account.fx_revaluation`, whether an account's foreign balance is revalued at the year
 * end, was written into the previous golden as NULL on every `account` row (296 rows). Nothing else in it was touched.
 *
 * 24.12.2026 (C02, the offer on the document page): the answer that reads one offer names the version it replaced, the one that
 * replaced it and what it was turned into (`replaces`, `replacedBy`, `targets`), 27 answers with their stored replays. The
 * recorder's answer compared cell by cell, JSON columns opened: those three keys are the only difference, no amount and no row.
 *
 * 24.12.2026 (train C, G01 §2e): `automation_rule.written_by`, who wrote a rule's inputs, was written into the previous
 * golden as NULL on every `automation_rule` row (8 rows). Compared before writing: 0 other differences in any half.
 *
 * Extended 24.12.2026 for A00 §12, NOT re-recorded: how the days of a Zahlungsfrist are counted, NULL on every row
 * (`contact`, `document` and `sales_order`.`payment_terms_rule`, `workspace.default_payment_terms_rule`, 78 rows). No answer of
 * any verb differs in any half, compared before writing.
 *
 * Re-recorded 24.12.2026 for D03 (orders: dates, title, what a credit note means for its order), additive only, compared field by
 * field with JSON columns opened, before writing: 0 fields removed, 0 values changed in all four halves. Added columns:
 * `document.order_effect`, `sales_order.title`, `sales_order.wanted_on`, `so_line.wanted_on`, `so_line.promised_on`,
 * `so_line.agreement_line_id` (NULL on every row), `sales_order.quote_texts` (1 on orders made from a quote, else 0) and
 * `so_line_invoice.deliveries` (an empty list on every row). Added in answers, and in their stored replays: `orderEffect` and
 * the order's `title` (null), a line's `returnedQty` (0), the order's `version` (a digest).
 * 24.12.2026 (landing of the Serie that lost its discount): `update_recurring_schedule` now remembers its idempotency key, so a
 * repeat is answered from the memo. Six rows of the table `idempotency` were added in the develop half and six in the currency
 * half, all of that verb. Compared row by row before writing: nothing removed, no step, answer or other row differs in any half.
 *
 * 24.12.2026 (D00 US-D00.37 «gilt ab»): `so_line.price_origin` and `so_line.from_offer`, where an order line's price and the line itself
 * came from, were written into the previous golden as NULL on every `so_line` row (23 rows). They are written with units on only. Nothing else was touched.
 *
 * 24.12.2026 (US-A12.10, a one-off line names the draft it went with): additions around a Serie only, compared cell by cell before
 * writing: the ids of one-off lines, the read keys `nextOnlyInDraft`, `nextOnlyBilled` and `nextOnlyOpen`, `one_off_draft`, the ids
 * on a run row, and a billed line that stays on `next_only` with its draft. No document, line, journal or VAT row differs.
 *
 * 25.12.2026 (G01 US-G01.6, rules by time): `automation_rule.trigger_at`, `trigger_since` and `last_served` were written into the previous
 * golden as NULL on every `automation_rule` row (8 rows). Every step and every row of the four halves compared before writing: nothing else differs.
 * Joined 24.12.2026 (train E with landing 3: order, cost centre and reference columns on one side, one-off line ids and
 * `one_off_draft` on the other). The two goldens merged cell by cell without a cell both changed; the recorder's answer differs
 * from that merge only in the `version` of an order's answer, a digest over the stored columns that both sides added to.
 *
 * Joined 25.12.2026 (A00 §12 with train E): added only the terms rule named above (NULL on every row) and, from develop itself,
 * `expense_category.cap_per` (`line` on every row), whose own landing had not extended this file). Compared
 * cell by cell before writing: nothing removed, and the only values that changed are the `version` digests of order answers.
 * 25.12.2026 (A22 US-A22.8, book generation 53): `document.migrated_fx_rate`, the rate an open item was taken over at, was written into
 * the previous golden as NULL on every `document` row (57 rows). The recorder's answer compared cell by cell: nothing else of it differs.
 * 25.12.2026 (D03 US-D03.23, the history of an order names every change): one `audit_log` row more in the develop half (`changes: lines`)
 * and two in the currency half (`changes: currency ...`), so the hashes after them and `audit_head` differ too. Every step and every
 * other row of the four halves compared before writing: nothing else differs.
 * 26.12.2026 (A11 US-A11.38, the account a line was written with): `document_line.written_account_id` (110 rows), `so_line.written_account_id`
 * (23 rows) and the same key in the lines of `document_revision` states (8). The recorder's answer compared cell by cell, JSON columns opened,
 * before writing: that key is the only difference in all four halves. No verb answers differently.
 * 26.12.2026 (A13 US-A13.10): `document_line.skonto_minor`, NULL on every row, and the same key in `document_revision` states. Compared the same way:
 * nothing else differs.
 * 26.12.2026 (US-A12.15, US-A12.38, book generation 68): added a Serie's `customerReference` and `customer_reference` (NULL everywhere),
 * and the table `recurring_draft_period` in the develop and the currency half, which periods stand on a draft of a Serie. The
 * recorder's answer compared cell by cell, JSON columns opened: nothing removed, no value changed.
 * 26.12.2026 (G04 item 18): added `content_by` on `automation_rule` (`rule`: the two seeded rules) and on `recurring_schedule` (NULL: written
 * by no caller that is known). Compared cell by cell before writing: nothing removed, no value changed.
 * 26.12.2026 (US-A12.40, book generation 73): `recurring_schedule.due_days_rule`, NULL on every row (9 rows). Compared the same way: nothing else.
 * 26.12.2026 (US-A12.29, book generation 78): `recurring_schedule.auto_send` and `auto_send_by`, NULL on every row, and `autoSend: false` on every answer with a Serie. Compared the same way: nothing else.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { record, HALVES } from './g1-golden/record.mjs';

const golden = JSON.parse(fs.readFileSync(new URL('./g1-golden/units-off.golden.json', import.meta.url), 'utf8'));
const now = record();
/** Tables added after the golden that are no units behaviour, each held by its own test (`item-history.test.mjs`). */
const LATER_TABLES = ['item_history'];

for (const half of HALVES) {
  test(`[INVARIANT D278] units off, the ${half} half: every verb answer equals the golden`, () => {
    assert.equal(now[half].steps.length, golden[half].steps.length, 'the same script');
    for (let i = 0; i < golden[half].steps.length; i += 1) {
      assert.deepEqual(now[half].steps[i], golden[half].steps[i], `step ${i} ${golden[half].steps[i].tag}`);
    }
  });

  test(`[INVARIANT D278] units off, the ${half} half: every stored row equals the golden, the G1-only columns NULL`, () => {
    assert.deepEqual(Object.keys(now[half].rows).filter((t) => !LATER_TABLES.includes(t)), Object.keys(golden[half].rows), 'the same tables hold rows');
    for (const t of Object.keys(golden[half].rows)) assert.deepEqual(now[half].rows[t], golden[half].rows[t], `table ${t}`);
    assert.deepEqual(now[half].g1OnlyNonNull, golden[half].g1OnlyNonNull, 'the G1-only columns');
  });
}

test('[INVARIANT D278] units off, the draft hint version is the draft\'s stored counter with a mark of what it shows', () => {
  // US-A10.31 (22.12.2026) replaced develop's hash of the lines: a token read before that upgrade refuses draft_changed
  // once and is read again. No stamp enters it with units off or on.
  const tokens = (h) => h.steps.filter((s) => s.verb === 'document_item_changes' || s.verb === 'document_item_changes_apply').map((s) => [s.tag, s.response.version]);
  const want = tokens(golden.develop);
  assert.ok(want.length >= 2 && want.every(([, v]) => /^\d+(\.[0-9a-f]{12})?$/.test(v)), 'the golden records the hint and its apply');
  assert.deepEqual(tokens(now.develop), want);
});

test('[INVARIANT D278] units off, the one named G1-only exception: price_list_item.created_by, nothing else, in any half', () => {
  // v4.9 (design section 7): every other G1-only column is NULL with units off; `so_line.price_row_id` is gated.
  const named = Object.entries(golden).flatMap(([half, h]) => Object.entries(h.g1OnlyNonNull).flatMap(([t, cells]) => cells.map((c) => `${half}:${t}.${c.column}`)));
  assert.ok(named.length > 0, 'the golden records the exception');
  assert.deepEqual([...new Set(named)], ['currency:price_list_item.created_by']);
});
