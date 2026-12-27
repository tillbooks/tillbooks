/**
 * K0 fix-rule-cancel (configuration benchmark M10, G24 §K0): the setting `automation.cancel_posted` and the verbs it
 * binds. A leaf module on purpose (no engine imports), so the A26 approval (`agent/draftedActions.ts`) can read the
 * predicate below without an import cycle through the judge (`cancelPostedFire.ts`).
 *
 * A stored G01 rule fires as its author, so a rule naming one of these verbs reversed a POSTED document at night,
 * unattended: an issued invoice or credit note (`transition_document { to: cancelled }`), a posted vendor bill
 * (`void_vendor_bill`), a posted vendor credit (`void_vendor_credit`) or a supplier prepayment
 * (`void_supplier_prepayment`, lane ruling R4: the same class of act gets the same setting). Each reversal is an
 * outward, statutory act that no verb takes back. Since 26.12.2026 the setting binds the other reversals too: a journal
 * entry, a supplier credit's set-off (also the one a payment run made and gives back when it is discarded), a delivery note, a stock adjustment, a booked day of a repeated movement, a shipment to a place, a depreciation run, a private share. The setting decides what such a firing does:
 *
 * - `refuse` (default, the owner's Fix row, a D278 exception): refused `posted_cancel_not_automatable`;
 * - `propose` (coordinator ruling 20.12.2026, D306): the rule drafts a Vorschlag a PERSON releases;
 * - `allow`: the rule reverses unattended, as before K0.
 */

/** The setting key. */
export const CANCEL_POSTED_SETTING = 'automation.cancel_posted';

/** Its values (§H-ENUM, the registry's `schema.values` holds the same list). */
export const CANCEL_POSTED_MODES: readonly string[] = ['refuse', 'propose', 'allow'];

/** The verbs whose reversal of a posted document the setting binds inside a rule firing. */
export const CANCEL_POSTED_VERBS: ReadonlySet<string> = new Set([
  'transition_document',
  'void_vendor_bill',
  'correct_vendor_bill',
  'void_vendor_credit',
  'void_supplier_prepayment',
  'release_supplier_prepayment_application',
  'release_supplier_prepayment_use',
  // Every other act a rule may name that takes a booking or a delivery back (26.12.2026).
  'reverse_entry',
  'release_vendor_credit_application',
  // Bound only while the run holds a set-off that stands: dropping a run that booked nothing takes nothing back.
  'discard_payment_batch',
  'remove_payment_batch_item',
  'delivery_note_reverse',
  'inventory_adjust_reverse',
  // Bound only with `takeBack`.
  'stock_repeat_book',
  'stock_request_send',
  'asset_depreciation_run_reverse',
  'asset_private_share_reverse',
]);

/**
 * The actor a rule's cancel Vorschlag is drafted as. `system`, as the Dauerbuchung schedule and the rule miner draft
 * theirs: the rule's author is a person, and a Vorschlag drafted in their name could never be released by them
 * (`cannot_self_approve`), which in a one-person book would mean by nobody. `system` also keeps the owner's standing
 * decision grant off it (`decisionGrant.ts`, `system_offer`).
 */
export const CANCEL_POSTED_DRAFT_ACTOR = 'system';

/**
 * Is this stored Vorschlag a rule's proposed reversal of a posted document? Such a row is released by a person only:
 * never by a governed seat, under no grant and on no owner's word (`approveDraftedAction`).
 */
export function isRuleDraftedCancelRow(row: { actor: string; action_tool: string }): boolean {
  return row.actor === CANCEL_POSTED_DRAFT_ACTOR && CANCEL_POSTED_VERBS.has(row.action_tool);
}
