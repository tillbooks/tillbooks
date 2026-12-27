/**
 * G05 §10: every document kind the send log carries, with the verb that reads that document on its own.
 *
 * TWO READERS, ONE LIST. `list_dispatches` answers a document's number only to a caller who may run this verb
 * (A24 holds the verb's right, so no second policy lives here), and `recordDispatch` takes only these kinds, so a
 * new kind cannot reach the log before its reader is named. The Studio's words are tested against the same list.
 *
 * A LEAF ON PURPOSE, like `dispatchDefaults.ts`: it imports nothing, so the browser can load it.
 */
export const DISPATCH_READ_VERB = Object.freeze({
  invoice: 'get_document',
  quote: 'quotes_get',
  dunning_run: 'get_dunning_run',
  // An order confirmation and a delivery note have no reader of their own: the order's page carries both.
  order_confirmation: 'sales_order_get',
  delivery_note: 'sales_order_get',
  purchase_order: 'po_get',
} as const);

export type DispatchLogKind = keyof typeof DISPATCH_READ_VERB;
