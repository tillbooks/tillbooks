/**
 * What a list says on paper where the book holds a code: «Kunde», not `customer`. The same words as the page the column
 * comes from (`test/reportbuilder/list-pdf.test.mjs` compares them with the Studio's). The CSV keeps the codes.
 */
export const CODE_WORDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'contacts.partyRole': { customer: 'Kunde', vendor: 'Lieferant', both: 'Kunde und Lieferant' },
  'contacts.kind': { company: 'Firma', person: 'Person' },
  'vendor_bills.status': { draft: 'Entwurf', posted: 'Gebucht', partly_paid: 'Teilweise bezahlt', paid: 'Bezahlt', void: 'Storniert' },
  'recurring_schedules.interval': { monthly: 'Monatlich', quarterly: 'Vierteljährlich', yearly: 'Jährlich', custom: 'Eigener Rhythmus', weekly: 'Wöchentlich' },
  'recurring_schedules.status': { active: 'Aktiv', paused: 'Pausiert', ended: 'Beendet' },
  'retainers.period': { monthly: 'Monatlich', quarterly: 'Vierteljährlich', half_yearly: 'Halbjährlich', yearly: 'Jährlich' },
  'retainers.status': { draft: 'Entwurf', active: 'Aktiv', ended: 'Beendet' },
  'sales_orders.status': { draft: 'Entwurf', confirmed: 'Bestätigt', partially_delivered: 'Teilweise geliefert', delivered: 'Geliefert', invoiced: 'Fakturiert', cancelled: 'Storniert' },
  'draft_runs.status': { ok: 'Geschrieben', needs_local_runtime: 'Kein lokales Modell', needs_mailstore: 'Mail-Speicher nicht erreichbar', failed: 'Fehlgeschlagen' },
  'sales_orders.paymentStatus': { open: 'Offen', partly_paid: 'Teilweise bezahlt', paid: 'Bezahlt' },
};

/** A filter's comparison as the head of the list says it. */
export const OPERATOR_WORDS: Readonly<Record<string, string>> = {
  eq: 'ist',
  neq: 'ist nicht',
  contains: 'enthält',
  in: 'ist eines von',
  gt: 'über',
  lt: 'unter',
  gte: 'ab',
  lte: 'bis',
  before: 'vor',
  after: 'nach',
  on_or_after: 'ab',
  on_or_before: 'bis',
};
