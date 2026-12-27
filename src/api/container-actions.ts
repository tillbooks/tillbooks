/**
 * J02 US-J02.10 (row stock-dep): the eight verbs of containers with a deposit, spread into `ACTIONS` as one line (the
 * `movementActions` precedent). The helpers arrive as a parameter, so this file never imports `registry.ts` back.
 */
import type { ActionDef, ActionInput } from './registry.js';
import type { MovementActionHelpers } from './movement-actions.js';
import { containerBalance, fillContainers, followLine, missingOnDraft, keepContainers, listContainers, returnContainers, setContainer } from '../core/sales/containers.js';

const as = <T>(input: ActionInput): T => input as unknown as T;

export function containerActions({ ctxAction, ctxSchema, STR, INT, BOOL }: MovementActionHelpers): readonly ActionDef[] {
  const LINES = { type: 'array', items: { type: 'object', properties: { itemId: STR, qty: INT }, required: ['itemId', 'qty'] } } as const;
  return [
    ctxAction(
      'container_set',
      'write:reversible:internal',
      'Say that an item is a container with a deposit (setting containers.deposits = on, else setting_off): a crate, a cylinder, a pallet. The sale price of the item is the deposit, and its sales VAT code must be none (container_has_tax), because a deposit is a debt and never turnover. keptTaxCode is the VAT code that counts if you ever keep a deposit. holds is [{ itemId, qty }]: what travels in it and how many stock units one container takes; another container may travel in it, never itself. Fields you leave out stay, holds replaces the list. isContainer: false ends it, refused while customers still have some (containers_still_out).',
      ctxSchema({ itemId: STR, isContainer: BOOL, keptTaxCode: { type: ['string', 'null'] }, holds: LINES, idempotencyKey: STR }, ['itemId', 'idempotencyKey']),
      (ctx, input) => setContainer(ctx, as(input)),
    ),
    ctxAction('container_list', 'read', 'The items that are containers, each with its deposit, what travels in it and the VAT code of a kept deposit.', ctxSchema({}), (ctx) => listContainers(ctx)),
    ctxAction(
      'container_fill',
      'write:reversible:internal',
      'Put the containers of the goods on a draft invoice: how many are needed by what each holds, a started one counts whole, and those already standing on it count. itemIds adds only those of them. A container that the order of this invoice has as a line of its own is taken from the order, at its price and as billed by it, so the next invoice of the order does not charge it again; what other invoices of the order charge for these goods already is not missing. What the order cannot bill here (not delivered yet, on hold, with a discount, in another unit, or an order with charges) is refused containers_on_order: bill it with sales_order_invoice. added is what it put there; empty when nothing was missing. It is one edit of the draft, and document_undo takes it back.',
      ctxSchema({ documentId: STR, itemIds: { type: 'array', items: STR }, idempotencyKey: STR }, ['documentId', 'idempotencyKey']),
      (ctx, input) => fillContainers(ctx, as(input)),
    ),
    ctxAction(
      'container_follow',
      'write:reversible:internal',
      'Let a container line of a draft invoice follow the goods again (setting containers.follow = on, else setting_off): its number becomes what the goods need, and changes with them. get_document names each container line follows or hand (somebody changed or typed the number), and deposit while the setting is off. A number changed by hand and a line taken away stay as they are until this act, or container_fill for a line that is gone. It is one edit of the draft, and document_undo takes it back.',
      ctxSchema({ documentId: STR, lineId: STR, idempotencyKey: STR }, ['documentId', 'lineId', 'idempotencyKey']),
      (ctx, input) => followLine(ctx, as(input)),
    ),
    ctxAction(
      'container_missing',
      'read',
      'Which containers of its goods a draft invoice lacks, before you add them: containers names each with qty, unitMinor and amountMinor, count is how many pieces, amountMinor what container_fill would add in the currency of the draft. missing is what the company wants (containers.missing: warn, refuse stops the issue, off names nothing here). unitMinor alone is null where some come from the order at another price. A price that cannot be worked out, or an order that cannot bill them here, leaves the amounts null and is named in problem. Stores nothing.',
      ctxSchema({ documentId: STR }, ['documentId']),
      (ctx, input) => missingOnDraft(ctx, as(input)),
    ),
    ctxAction(
      'container_return',
      'write:correctable:books',
      'A customer (contactId) brings containers back: lines is [{ itemId, qty }]. The deposit goes back as credit notes against the invoices that charged it, the oldest first, one per invoice, at the price each charged. They wait as drafts, or are issued at once with containers.return_note = issue. More than the customer still has is refused with what is out and what waits in drafts (containers_not_out). A deposit the customer never paid, because the invoice was written off, is not paid back (deposit_written_off names the amount that still works and the payments that hold the loss); when newer invoices charged enough of the same container, it goes back on those instead. The order is not touched: the goods stay delivered.',
      ctxSchema({ contactId: STR, lines: LINES, reason: STR, idempotencyKey: STR }, ['contactId', 'lines', 'idempotencyKey']),
      (ctx, input) => returnContainers(ctx, as(input)),
    ),
    ctxAction(
      'container_keep',
      'write:correctable:books',
      'Keep the deposit of containers that will not come back (contactId, lines [{ itemId, qty }], onDay default today): one entry from the deposit account to containers.kept_account, the oldest invoice first. A kept deposit is no debt any more, so a VAT registered company says how it is taxed: taxCode, or keptTaxCode of the container, and none is a code too (needs_tax_code). The tax is taken out of the amount. Dated back, the containers must have been out on that day and on every day since (containers_not_out_then, with firstDay). beside is what the same slip counts as coming back and has not booked yet, [{ itemId, qty }]: those containers are passed over, so both acts take what container_balance planned, in either order. takeBack: true with keepId reverses the entry on onDay, and the containers are out again. To correct a wrong taxCode: take back with onDay = the day it was kept, then keep again on that day; the wrong entry stands and is reversed.',
      ctxSchema({ contactId: STR, lines: LINES, onDay: STR, taxCode: { type: ['string', 'null'] }, beside: LINES, reason: STR, keepId: STR, takeBack: BOOL, idempotencyKey: STR }, ['idempotencyKey']),
      (ctx, input) => keepContainers(ctx, as(input)),
    ),
    ctxAction(
      'container_balance',
      'read',
      'Which containers customers still have: per customer and container how many went out, came back and were kept, what is still out, the deposit owed for it (depositMinor), how many wait in draft credit notes, and since when the oldest is out. Filter by contactId or itemId; asOf is a past day and counts what was booked by then. With contactId also the invoices they went out with, the credit notes that brought some back (notes) and the kept deposits (keeps, whose id container_keep takes back). With contactId and a slip, back and kept as [{ itemId, qty }] (with onDay and taxCode of the kept ones), plan says what container_return and container_keep would book: the credit notes, the amounts and the tax, or the refusal. It writes nothing.',
      ctxSchema({ contactId: STR, itemId: STR, asOf: STR, back: LINES, kept: LINES, onDay: STR, taxCode: { type: ['string', 'null'] } }),
      (ctx, input) => containerBalance(ctx, as(input)),
    ),
  ];
}
