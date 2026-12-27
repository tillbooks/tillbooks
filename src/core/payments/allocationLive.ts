/**
 * US-A14.28 (D344): which allocations STAND.
 *
 * Taking a payment off an invoice appends a row with the negated amounts, linked to the row it takes back
 * (`payment_allocation.releases_allocation_id`). A reader that SUMS needs nothing: the pair is zero in every amount. A reader that
 * asks which rows there are (does this payment settle that invoice, on which day was it last paid, what does the
 * receipt name) must leave BOTH halves out, and says so with this one condition, never with one of its own.
 *
 * A leaf: it imports nothing, so every module can use it.
 */

/** SQL: the allocation row `alias` stands: it takes nothing back and nothing took it back. */
export function liveAllocation(alias: string): string {
  return `(${alias}.releases_allocation_id IS NULL AND NOT EXISTS (SELECT 1 FROM payment_allocation rel WHERE rel.releases_allocation_id = ${alias}.id AND rel.workspace_id = ${alias}.workspace_id))`;
}
