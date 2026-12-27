/**
 * D343 (C00 §2d): the two inputs that answer a question about the customer, stated once for every verb that takes them.
 * The refusal itself names what it wants in `overrideWith`, so a caller never has to know the rule beforehand.
 */

/** On a verb that makes a document or gives it another customer. */
export const CUSTOMER_REASON = {
  type: 'string',
  description:
    'D343: why a customer who is blocked, paused, no longer active, late or over the credit limit gets this document all the same (at most 500 characters). Asked for by customer_blocked, customer_inactive, customer_paused, customer_late and customer_over_limit, whose reasons names every one that holds; recorded with who and when. It answers contact_archived as well. Where contacts.override_standing says never (or person, for an agent) no reason helps with a block, an end day or a pause.',
} as const;

/** On a verb that issues a draft or confirms an order, where `overrideReason` alone may answer another question. */
export const OVERRIDE_CUSTOMER = {
  type: 'boolean',
  description: 'D343: true goes past customer_blocked or customer_over_limit on this act, with overrideReason saying why (audited). Not needed again when the same document was let through with a reason already.',
} as const;
