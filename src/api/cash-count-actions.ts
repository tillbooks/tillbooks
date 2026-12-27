/**
 * D243, cluster R (Kasse), R02 Kassensturz und Tagesabschluss: the slice's verbs, spread into `ACTIONS` as ONE line.
 * The engine is `src/core/cash/count/`; the spec is `docs/specs/specs/R02-kassensturz-tagesabschluss.md`.
 */
import type { ActionDef } from './registry.js';
import type { CashActionHelpers } from './cash-actions.js';
import {
  cashCountExpected,
  cashCountProtocol,
  cashDifferences,
  cashYearDossier,
  cashZReport,
  closeCashDay,
  confirmCashCount,
  listCashCounts,
  listCashDays,
  recordCashCount,
  reopenCashDay,
  reverseCashCount,
} from '../core/cash/index.js';
import { SURPLUS_AS_SALE } from './nested-schemas.js';

export function cashCountActions(h: CashActionHelpers): ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT } = h;
  const OBJ = { type: 'object' } as const;
  const countFields = {
    denominations: OBJ,
    countedMinor: INT,
    reason: STR,
    surplusAsSale: SURPLUS_AS_SALE,
    overrideReason: STR,
  };
  return [
    ctxAction(
      'cash_count_expected',
      'read',
      "The expected cash (Sollbestand) of a Kasse for the count form: the posted balance of its ledger account up to the business day (registerId, default the default Kasse; day YYYY-MM-DD, default today's business day under cash.day_ends_at). Under cash.blind_count it answers expectedMinor null until a count of that day is stored. A Kasse in a foreign currency is expected in its OWN currency (currency), the euros of a day's takings included; unstated names entries on its account in another currency that do not say how much of it moved. Also answers countForm, dayClosed and the number of counts that day. Reads only.",
      ctxSchema({ registerId: STR, day: STR }),
      (ctx, input) => cashCountExpected(ctx, input),
    ),
    ctxAction(
      'record_cash_count',
      'write:correctable:books',
      "Kassensturz: store a count of a Kasse and book the difference. Give denominations (Rappen face value to pieces, Swiss notes 100000 to 1000 and coins 500 to 5) or countedMinor, or both when they agree. TILL compares it with the posted balance of the Kasse's account on the business day and books a difference as its own entry WITHOUT VAT: a shortfall Aufwand on cash.difference_account (6700) an Kasse, a surplus Kasse an the same account (or cash.surplus_account under split_in_out). surplusAsSale: { reason } taxes a surplus that clearly is an unrecorded sale on cash.surplus_sale_account with cash.surplus_sale_tax_code; a shortfall never carries VAT. A stored count is never changed: correct it with a new count (correctsCountId) or reverse it with reverse_cash_count; its difference entry is owned by that verb, so reverse_entry refuses it (owned_by). Refused on a closed day. A Kasse in a foreign currency is counted and booked in its own currency at the stored rate of the day (needs_fx_rate without one); a difference while its account holds entries in another currency that do not say how much of it moved is refused cash_currency_unstated (entryIds, netBaseMinor): reverse them and book them in the Kasse's currency, or give overrideReason (audited) when the difference is real. A count dated before a later count of the same Kasse that still stands (not reversed, whatever its difference) is refused with later_count_exists, laterCountId (the first to reverse), laterCountIds (in the order to reverse them) and reopenDays (cash.backdated_count refuse, the default): reopen any closed day named, reverse the later counts with reverse_cash_count, then count again. Under allow_with_reason it needs overrideReason (audited) and books no difference, because the later count already stated that money; across a fiscal year end or a closed period it is refused with later_count_other_period even then. Under cash.day_reopen never, a count with a difference behind a later count on a closed day is refused later_day_sealed (it could never be closed), and later_count_exists carries reopenBlocked: change cash.day_reopen first. Every refusal names the next act the engine accepts (act: reverse_cash_count of a countId, or reopen_cash_day of a day, each with its registerId: run it exactly as given), or, when none is possible, what must change first (actBlocked: cash.day_reopen, period_locked, vat_return_ready (vat.ready_period_booking is refuse), or rights with actCapability). A person's act: an agent's call becomes a Vorschlag (cash.agent_counts).",
      ctxSchema({ registerId: STR, day: STR, ...countFields, correctsCountId: STR, idempotencyKey: STR }, ['idempotencyKey']),
      (ctx, input) => recordCashCount(ctx, input),
    ),
    ctxAction(
      'reverse_cash_count',
      'write:final:books',
      "Reverse one stored Kassensturz (countId, reason required). The counts of a Kasse are ordered by business day, then by write; a count stands until it is reversed. Its difference entry is reversed ON THE COUNT'S OWN DAY (a storno booked raw on another day before this verb owned the entry is cancelled on its own date first), so the books stand as the previous count left them, and the count is marked reversed: it no longer blocks an earlier count (cash.backdated_count). A zero difference posts nothing. Refused with later_count_exists while a later count of the Kasse stands, a later count on the same day included (laterCountIds, reverse them first); with dependent_counts_stand while a count stored before it under allow_with_reason without booking its difference rests on it (dependentCountIds, dependentDays: reverse those first, they move no money, then count those days again); such a count itself is reversed whatever stands after it. Also refused with cash_day_closed when that day or a later one is closed (reopen it first), period_locked in a locked period, and already_reversed a second time. The entries it posts are owned: reverse_entry refuses them (owned_by). Every refusal names the next act the engine accepts (act: reverse_cash_count of a countId, or reopen_cash_day of a day, each with its registerId: run it exactly as given), or, when none is possible, what must change first (actBlocked: cash.day_reopen, period_locked, vat_return_ready (vat.ready_period_booking is refuse), or rights with actCapability). A person's act: an agent's call becomes a Vorschlag (cash.agent_counts).",
      ctxSchema({ countId: STR, reason: STR, idempotencyKey: STR }, ['countId', 'reason', 'idempotencyKey']),
      (ctx, input) => reverseCashCount(ctx, input),
    ),
    ctxAction(
      'confirm_cash_count',
      'write:final:internal',
      'A second person confirms a stored Kassensturz (cash.count_second_person). The person who counted cannot confirm their own count; a count is confirmed once. Books nothing. A person\'s act.',
      ctxSchema({ countId: STR, idempotencyKey: STR }, ['countId', 'idempotencyKey']),
      (ctx, input) => confirmCashCount(ctx, input),
    ),
    ctxAction(
      'list_cash_counts',
      'read',
      'List the stored Kassenstürze, newest first: per count the Kasse, business day, denominations, counted, expected, difference, reason, the difference entry, the protocol Beleg, the count it corrects, who counted and who confirmed. Optional registerId, from and to (YYYY-MM-DD). Reads only.',
      ctxSchema({ registerId: STR, from: STR, to: STR }),
      (ctx, input) => listCashCounts(ctx, input),
    ),
    ctxAction(
      'close_cash_day',
      'write:reversible:books',
      "Tagesabschluss: close one business day of a Kasse (registerId, day, default today). Afterwards no posting lands on that Kasse's account for that day (a correction is dated today, or the day is reopened with a reason). Needs a count of the day: under cash.close_steps one the close takes the count inline (denominations or countedMinor, as record_cash_count), under two it needs a stored count. Issues a frozen Z report with a gapless number per Kasse (cash.z_series). The inline count follows cash.backdated_count as record_cash_count does (later_count_exists, overrideReason). The Z report carries the day's last standing count; one that booked no difference of its own is refused count_required with unbookedCountIds and the count carrying its money (carrierCountId, carrierDay). The Z report's expected, counted and difference are the count's own (counted - expected = difference); a movement on the day after the count is afterCountMinor. A foreign Kasse's figures are in its own currency (currency), the two takings lists in takingsCurrency. Refused under cash.day_close off. Every refusal names the next act the engine accepts (act: reverse_cash_count of a countId, or reopen_cash_day of a day, each with its registerId: run it exactly as given), or, when none is possible, what must change first (actBlocked: cash.day_reopen, period_locked, vat_return_ready (vat.ready_period_booking is refuse), or rights with actCapability). A person's act: an agent's call becomes a Vorschlag.",
      ctxSchema({ registerId: STR, day: STR, ...countFields, idempotencyKey: STR }, ['idempotencyKey']),
      (ctx, input) => closeCashDay(ctx, input),
    ),
    ctxAction(
      'reopen_cash_day',
      'write:reversible:books',
      'Reopen a closed business day of a Kasse, only with a reason (recorded, shown on the day; the next close of the day issues a new Z number that names the reopening). Refused under cash.day_reopen never. Books nothing. A person\'s act.',
      ctxSchema({ registerId: STR, day: STR, reason: STR, idempotencyKey: STR }, ['day', 'idempotencyKey']),
      (ctx, input) => reopenCashDay(ctx, input),
    ),
    ctxAction(
      'list_cash_days',
      'read',
      'The closed and reopened business days of a Kasse, newest first: per day closed or open, its Z numbers and every reopening with its reason. Closed days are read-only. Optional from and to. Reads only.',
      ctxSchema({ registerId: STR, from: STR, to: STR }),
      (ctx, input) => listCashDays(ctx, input),
    ),
    ctxAction(
      'cash_z_report',
      'read',
      'One frozen Z report of a Kasse, by zNumber (and zSeries under cash.z_series per_year) or by day (the latest close of that day): day, opening, cash in and out, expected, counted, difference, takings by tender and by VAT code as booked on the Kasse, voids, the reopening it follows. format json (default), pdf or csv (contentBase64 or content). Reads only.',
      ctxSchema({ registerId: STR, zNumber: INT, zSeries: STR, day: STR, format: STR }),
      (ctx, input) => cashZReport(ctx, input),
    ),
    ctxAction(
      'cash_count_protocol',
      'read',
      'The Kassensturzprotokoll of one stored count as a PDF (contentBase64): Kasse, day, denominations, counted, expected, difference, reason, entry. A count on the fiscal year end has it filed as a Beleg (protocolFileId). Reads only.',
      ctxSchema({ countId: STR }, ['countId']),
      (ctx, input) => cashCountProtocol(ctx, input),
    ),
    ctxAction(
      'cash_differences',
      'read',
      'Every Kassendifferenz of a calendar year (default this year) with its reason, whether a surplus was taxed as a sale, its entry and who counted, plus the year\'s total booked shortfall and surplus. overlaps is the damage check: every pair of counts of one Kasse where the earlier-dated count was written after a later count that still stands and its own difference is still booked, so one shortage or surplus was booked twice or the later count no longer matches the books (the Kasse, both count ids, days, amounts and entries; the later count may have no difference, its statement of the day stands; fix it with reverse_cash_count, newest first). Each row names its currency and bookedBaseMinor; the totals are in totalsCurrency (the base currency). wrongCurrency names counts of a foreign Kasse from before the repair that compared its money with the francs of the account and booked a difference that does not exist (countId, entryId, bookedBaseMinor). Nothing is reversed by itself: each count stays named until a person reverses it with reverse_cash_count (act names the next step, the later counts and closed days it needs first), then the day is counted again. actBlocked says why it cannot be reversed: a count whose day is locked stays named. Optional registerId. Reads only.',
      ctxSchema({ year: STR, registerId: STR }),
      (ctx, input) => cashDifferences(ctx, input),
    ),
    ctxAction(
      'cash_year_dossier',
      'read',
      'The year dossier of one Kasse as a PDF for the archive (contentBase64): the cash book balance by month, every count, every difference and the list of Z reports. Needs cash.year_dossier on. Reads only.',
      ctxSchema({ year: STR, registerId: STR }, ['year']),
      (ctx, input) => cashYearDossier(ctx, input),
    ),
  ];
}
