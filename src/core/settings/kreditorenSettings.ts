/**
 * Area 07 Kreditoren und Zahlungen (D237): the settings the benchmark rows add (D172, every behaviour a
 * setting with a sensible default). Kept in their own module and spread into `SETTINGS` as ONE line, so
 * the parallel area builds do not collide over the tail of the registry. One area id for all of them, so
 * the Studio's settings screen shows them as one "Kreditoren" section (kr-set-screen); every key travels
 * in the configuration package (portable, kr-set-package).
 */

import { PAYABLES_LAYOUT_COMPANY_KEY, PAYABLES_LAYOUT_LABELS, PAYABLES_PAGE_LAYOUTS } from '../customization/prefDefs/payables.js';
import type { SettingDef } from './registry.js';

const AREA = { id: 'A17', label: { en: 'Supplier bills and payments', 'de-CH': 'Kreditoren' } } as const;

export const KREDITOREN_SETTINGS: readonly SettingDef[] = [
  // kr-ch-s1-skonto (off by default): the QR-bill's Swico S1 /40/ conditions become the bill's Skonto term.
  {
    key: 'bills.capture_skonto',
    schema: { type: 'enum', values: ['off', 'on', 'steps'] },
    default: 'off',
    owningCapability: 'pay',
    dialCapability: 'pay',
    moneyPath: true,
    area: AREA,
    label: { en: 'Skonto from the QR-bill', 'de-CH': 'Skonto aus der QR-Rechnung' },
    description: {
      en: 'off (default): a captured bill carries no Skonto term. on: the Swico S1 conditions (for example 2 % in 10 days) become the bill\'s term. steps: a second, lower rate with more days is taken too.',
      'de-CH': 'off (Standard): Eine erfasste Rechnung trägt keine Skontobedingung. on: Die Swico-S1-Konditionen (zum Beispiel 2 % in 10 Tagen) werden die Bedingung der Rechnung. steps: Ein zweiter, tieferer Satz mit längerer Frist kommt dazu.',
    },
  },
  // kr-head-received-date (off by default): the date that sets the Vorsteuer period.
  {
    key: 'bills.vat_period_date',
    schema: { type: 'enum', values: ['bill_date', 'received_date'] },
    default: 'bill_date',
    owningCapability: 'post',
    dialCapability: 'post',
    moneyPath: true,
    humanOnly: true,
    area: AREA,
    label: { en: 'Date of the Vorsteuer period', 'de-CH': 'Datum der Vorsteuer-Periode' },
    description: {
      en: 'bill_date (default): a bill posts on its invoice date. received_date: a bill with an Eingangsdatum posts on it, which sets its Vorsteuer period; the rate follows the supply date.',
      'de-CH': 'bill_date (Standard): Eine Rechnung bucht auf ihr Rechnungsdatum. received_date: Eine Rechnung mit Eingangsdatum bucht darauf, das bestimmt ihre Vorsteuer-Periode; der Satz folgt dem Leistungsdatum.',
    },
  },
  // kr-line-retention (off by default): the account a Garantierückbehalt is credited to; empty is off.
  {
    key: 'bills.retention_account',
    schema: { type: 'string', maxLength: 8 },
    default: '',
    owningCapability: 'post',
    dialCapability: 'post',
    moneyPath: true,
    humanOnly: true,
    area: AREA,
    label: { en: 'Account for a retention', 'de-CH': 'Konto für Garantierückbehalte' },
    description: {
      en: 'Empty (default): a bill withholds no retention. An account number (a liability other than 2000): a bill may withhold a Garantierückbehalt, credited there instead of 2000 until it is released as its own open item.',
      'de-CH': 'Leer (Standard): Eine Rechnung behält nichts zurück. Eine Kontonummer (eine Verbindlichkeit ausser 2000): Eine Rechnung darf einen Garantierückbehalt einbehalten, der dort statt auf 2000 steht, bis du ihn als eigenen offenen Posten freigibst.',
    },
  },
  // kr-head-required (off by default): what a bill carries before it posts.
  {
    key: 'bills.required_on_post',
    schema: { type: 'string', maxLength: 120 },
    default: '',
    owningCapability: 'post',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Required before posting', 'de-CH': 'Pflicht vor dem Buchen' },
    description: {
      en: 'Empty (default): nothing beyond today\'s checks. A comma list of receipt, vendor_reference, due_date, supply_date, title: a bill missing one is refused on post (a draft may be incomplete).',
      'de-CH': 'Leer (Standard): nichts über die heutigen Prüfungen hinaus. Eine Kommaliste aus receipt, vendor_reference, due_date, supply_date, title: Fehlt eines, wird das Buchen abgelehnt (ein Entwurf darf unvollständig sein).',
    },
  },
  // kr-ch-uid-check (off by default): the supplier's UID format and check digit.
  {
    key: 'vendors.uid_check',
    schema: { type: 'enum', values: ['off', 'warn', 'refuse'] },
    default: 'off',
    owningCapability: 'post',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Check the supplier UID', 'de-CH': 'UID des Lieferanten prüfen' },
    description: {
      en: 'off (default): no check. warn: a bill of a supplier whose UID fails its format or check digit says so. refuse: it is refused until the UID is corrected.',
      'de-CH': 'off (Standard): keine Prüfung. warn: Eine Rechnung eines Lieferanten mit fehlerhafter UID sagt es. refuse: Sie wird abgelehnt, bis die UID stimmt.',
    },
  },
  // A45 US-A45.5 (kr-line-split, off by default): a bill line spread over cost centres.
  {
    key: 'bills.line_split',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'post',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Split a bill line over cost centres', 'de-CH': 'Rechnungsposition auf Kostenstellen aufteilen' },
    description: {
      en: 'off (default): a line carries one cost centre. on: a line may be split by percent or amount; the parts sum to the line exactly.',
      'de-CH': 'off (Standard): Eine Position hat eine Kostenstelle. on: Eine Position lässt sich nach Prozent oder Betrag aufteilen; die Teile ergeben genau die Position.',
    },
  },
  // kr-rec-series: a recurring bill is drafted (default) or posted.
  {
    key: 'bills.recurring_mode',
    schema: { type: 'enum', values: ['draft', 'post'] },
    default: 'draft',
    owningCapability: 'post',
    dialCapability: 'post',
    moneyPath: true,
    humanOnly: true,
    area: AREA,
    label: { en: 'Recurring supplier bills', 'de-CH': 'Wiederkehrende Kreditorenrechnungen' },
    description: {
      en: 'draft (default): each period makes a draft you post. post: each period is recorded and posted at once.',
      'de-CH': 'draft (Standard): Jede Periode erstellt einen Entwurf, den du buchst. post: Jede Periode wird gleich erfasst und gebucht.',
    },
  },
  // kr-rec-catchup: the periods a pause skipped.
  {
    key: 'bills.recurring_catch_up',
    schema: { type: 'enum', values: ['ask', 'all', 'skip'] },
    default: 'ask',
    owningCapability: 'post',
    dialCapability: 'post',
    moneyPath: true,
    humanOnly: true,
    area: AREA,
    label: { en: 'Periods missed during a pause', 'de-CH': 'Verpasste Perioden nach einer Pause' },
    description: {
      en: 'ask (default): they wait for your decision. all: they are made on resume. skip: they are recorded skipped.',
      'de-CH': 'ask (Standard): Sie warten auf deinen Entscheid. all: Sie werden beim Fortsetzen erstellt. skip: Sie werden als übersprungen festgehalten.',
    },
  },
  // kr-rec-series (wied-5): the scheduler runs the due periods by itself. Off: they are made when somebody runs them.
  {
    key: 'bills.recurring_auto',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'post',
    dialCapability: 'post',
    moneyPath: true,
    humanOnly: true,
    area: AREA,
    label: { en: 'Make recurring supplier bills by themselves', 'de-CH': 'Wiederkehrende Kreditorenrechnungen selbst erstellen' },
    description: {
      en: 'off (default): a due period waits until somebody runs it. on: TILL makes each due period by itself, as a draft or posted, as the setting for recurring supplier bills says.',
      'de-CH': 'off (Standard): Eine fällige Periode wartet, bis jemand sie auslöst. on: TILL erstellt jede fällige Periode selbst, als Entwurf oder gebucht, wie es die Einstellung für wiederkehrende Kreditorenrechnungen sagt.',
    },
  },
  // kr-rec-catchup (wied-7): a start years back asks instead of flooding the drafts.
  {
    key: 'bills.recurring_backlog_limit',
    schema: { type: 'integer', min: 0, max: 600 },
    default: 24,
    owningCapability: 'post',
    dialCapability: 'post',
    moneyPath: true,
    humanOnly: true,
    area: AREA,
    label: { en: 'Past periods made without asking', 'de-CH': 'Vergangene Perioden ohne Nachfrage' },
    description: {
      en: '24 (default): when more periods of one recurring bill are due at once, the newest is made and the older ones wait for your decision. 0: no limit, all are made.',
      'de-CH': '24 (Standard): Sind mehr Perioden einer wiederkehrenden Rechnung zugleich fällig, entsteht die neuste, die älteren warten auf deinen Entscheid. 0: keine Grenze, alle werden erstellt.',
    },
  },
  // kr-rec-lead (off by default): the bill appears some days before its period.
  {
    key: 'bills.recurring_lead_days',
    schema: { type: 'integer', min: 0, max: 60 },
    default: 0,
    owningCapability: 'post',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Recurring bill this many days early', 'de-CH': 'Wiederkehrende Rechnung so viele Tage früher' },
    description: {
      en: '0 (default): a period\'s bill is made on its date. Above 0: that many days before.',
      'de-CH': '0 (Standard): Die Rechnung einer Periode entsteht an ihrem Datum. Über 0: so viele Tage vorher.',
    },
  },
  // kr-rec-reference (off by default): the supplier invoice number a generated bill carries.
  {
    key: 'bills.recurring_reference',
    schema: { type: 'string', maxLength: 120 },
    default: '',
    owningCapability: 'post',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Reference of a recurring bill', 'de-CH': 'Referenz einer wiederkehrenden Rechnung' },
    description: {
      en: 'Empty (default): no reference. A pattern such as {series} {YYYY}-{MM} or {series} {YYYY}-Q{Q} names each period\'s bill; the duplicate check applies.',
      'de-CH': 'Leer (Standard): keine Referenz. Ein Muster wie {series} {YYYY}-{MM} oder {series} {YYYY}-Q{Q} benennt die Rechnung jeder Periode; die Duplikatprüfung gilt.',
    },
  },
  // kr-io-import: a row whose supplier already has that invoice number.
  {
    key: 'bills.import_duplicate',
    schema: { type: 'enum', values: ['skip', 'refuse'] },
    default: 'skip',
    owningCapability: 'post',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Imported bill already recorded', 'de-CH': 'Importierte Rechnung schon erfasst' },
    description: {
      en: 'skip (default): a row whose supplier already has that invoice number is left out and listed. refuse: the whole import is refused.',
      'de-CH': 'skip (Standard): Eine Zeile, deren Lieferant diese Rechnungsnummer schon hat, wird ausgelassen und genannt. refuse: Der ganze Import wird abgelehnt.',
    },
  },
  // kr-appr-threshold (off by default): a bill above an amount needs a second person to post.
  {
    key: 'bills.approval_threshold_minor',
    schema: { type: 'integer', min: 0, max: 100_000_000_000 },
    default: 0,
    owningCapability: 'post',
    dialCapability: 'post',
    moneyPath: true,
    humanOnly: true,
    area: AREA,
    label: { en: 'Second person from (Rappen)', 'de-CH': 'Zweite Person ab (Rappen)' },
    description: {
      en: '0 (default): no approval step. Above 0: a bill of this amount (base currency) or more posts only when a person other than its drafter approves it (approvals.threshold_rule decides whether the amount itself counts).',
      'de-CH': '0 (Standard): keine Freigabe. Über 0: Eine Rechnung ab diesem Betrag wird erst gebucht, wenn eine andere Person als die erfassende sie freigibt (approvals.threshold_rule entscheidet, ob der Betrag selbst mitzählt).',
    },
  },
  // kr-agent-coding: the supplier's last bill proposes account and VAT code for the next one.
  {
    key: 'bills.coding_suggest',
    schema: { type: 'enum', values: ['last_bill', 'off'] },
    default: 'last_bill',
    owningCapability: 'post',
    dialCapability: 'post',
    moneyPath: true,
    humanOnly: true,
    area: AREA,
    label: { en: 'Coding from the last bill', 'de-CH': 'Kontierung aus der letzten Rechnung' },
    description: {
      en: 'last_bill (default): a new bill of a known supplier is offered the account and VAT code of its last posted bill, a proposal the person sees. off: no proposal.',
      'de-CH': 'last_bill (Standard): Eine neue Rechnung eines bekannten Lieferanten bekommt Konto und MWST-Code der letzten gebuchten als Vorschlag, den du siehst. off: kein Vorschlag.',
    },
  },
  // A47 (kr-cr-prepay): an Anzahlung may stand alone, or must name its purchase order.
  {
    key: 'bills.prepayment_required_link',
    schema: { type: 'enum', values: ['off', 'order'] },
    default: 'off',
    owningCapability: 'post',
    dialCapability: 'post',
    area: AREA,
    label: { en: 'Anzahlung needs an order', 'de-CH': 'Anzahlung braucht eine Bestellung' },
    description: {
      en: 'off (default): an Anzahlung names its supplier, the order is optional. order: an Anzahlung without a purchase order is refused.',
      'de-CH': 'off (Standard): Eine Anzahlung nennt den Lieferanten, die Bestellung ist freiwillig. order: Eine Anzahlung ohne Bestellung wird abgelehnt.',
    },
  },
  // A47 (US-A47.3): when the input VAT of an Anzahlungsrechnung is claimed. Both are allowed; the call may differ, with a reason.
  {
    key: 'bills.prepayment_vat',
    schema: { type: 'enum', values: ['on_final_bill', 'on_prepayment_invoice'] },
    default: 'on_final_bill',
    owningCapability: 'manage_vat_config',
    dialCapability: 'post',
    moneyPath: true,
    humanOnly: true,
    area: AREA,
    label: { en: 'Input VAT of an Anzahlungsrechnung', 'de-CH': 'Vorsteuer einer Anzahlungsrechnung' },
    description: {
      en: 'on_final_bill (default): the VAT is claimed once, with the final bill. on_prepayment_invoice: the VAT the Anzahlungsrechnung shows is claimed when it is booked, and given back when it is set off against the final bill. One bill may differ, with a reason.',
      'de-CH': 'on_final_bill (Standard): Die Vorsteuer wird einmal geltend gemacht, mit der Schlussrechnung. on_prepayment_invoice: Die Vorsteuer der Anzahlungsrechnung wird mit ihrer Buchung geltend gemacht und bei der Verrechnung mit der Schlussrechnung zurückgenommen. Eine einzelne Rechnung darf abweichen, mit Begründung.',
    },
  },
  // A47: whether posting a bill sets off the supplier's open Anzahlungen by itself.
  {
    key: 'bills.prepayment_apply',
    schema: { type: 'enum', values: ['manual', 'auto_oldest'] },
    default: 'manual',
    owningCapability: 'pay',
    dialCapability: 'pay',
    moneyPath: true,
    area: AREA,
    label: { en: 'Set off an open Anzahlung', 'de-CH': 'Offene Anzahlung verrechnen' },
    description: {
      en: 'manual (default): posting a bill names the supplier\'s open Anzahlungen, you set them off. auto_oldest: posting a bill sets them off, the oldest first, where currency and order fit and no choice is needed.',
      'de-CH': 'manual (Standard): Beim Buchen einer Rechnung werden die offenen Anzahlungen des Lieferanten genannt, verrechnet wird von Hand. auto_oldest: Beim Buchen werden sie verrechnet, die älteste zuerst, wenn Währung und Bestellung passen und nichts zu entscheiden ist.',
    },
  },
  // A47: where the exchange difference of an Anzahlung in another currency goes when the bill arrives.
  {
    key: 'bills.prepayment_fx_difference',
    schema: { type: 'enum', values: ['result', 'cost'] },
    default: 'result',
    owningCapability: 'post',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Exchange difference of an Anzahlung', 'de-CH': 'Kursdifferenz einer Anzahlung' },
    description: {
      en: 'result (default): the difference between the rate of the Anzahlung and the rate of the bill is an exchange gain or loss. cost: it goes to the cost account of the bill, so what was paid in advance costs what it cost then.',
      'de-CH': 'result (Standard): Die Differenz zwischen dem Kurs der Anzahlung und dem Kurs der Rechnung ist ein Kursgewinn oder Kursverlust. cost: Sie geht auf das Aufwandkonto der Rechnung, so kostet das im Voraus Bezahlte, was es damals gekostet hat.',
    },
  },
  // A47: the claimed input VAT of an Anzahlung that is lost.
  {
    key: 'bills.prepayment_loss_vat',
    schema: { type: 'enum', values: ['ask', 'keep', 'give_back'] },
    default: 'ask',
    owningCapability: 'manage_vat_config',
    dialCapability: 'post',
    moneyPath: true,
    humanOnly: true,
    area: AREA,
    label: { en: 'Input VAT of a lost Anzahlung', 'de-CH': 'Vorsteuer einer verlorenen Anzahlung' },
    description: {
      en: 'ask (default): a write-off of an Anzahlung whose input VAT was claimed asks each time, with both results in francs. keep: the input VAT stays claimed. give_back: it is given back in the period of the write-off.',
      'de-CH': 'ask (Standard): Die Abschreibung einer Anzahlung mit geltend gemachter Vorsteuer fragt jedes Mal, mit beiden Ergebnissen in Franken. keep: Die Vorsteuer bleibt geltend gemacht. give_back: Sie wird in der Periode der Abschreibung zurückgegeben.',
    },
  },
  // A47 (US-A47.6): where an Anzahlung that is lost books its cost.
  {
    key: 'bills.prepayment_loss_account',
    schema: { type: 'string', maxLength: 10 },
    default: '6700',
    owningCapability: 'post',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Account for a lost Anzahlung', 'de-CH': 'Konto für eine verlorene Anzahlung' },
    description: {
      en: 'The account number an Anzahlung to a supplier is written off to when nobody delivers or pays it back. A write-off that names an account books there.',
      'de-CH': 'Die Kontonummer, auf die eine Anzahlung an einen Lieferanten abgeschrieben wird, wenn niemand liefert oder zurückzahlt. Eine Abschreibung, die ein Konto nennt, bucht dorthin.',
    },
  },
  // A47 (US-A47.4): when an Anzahlung nobody uses is named in Pendenzen.
  {
    key: 'bills.prepayment_review_days',
    schema: { type: 'integer', min: 0, max: 3650, unit: 'days' },
    default: 180,
    owningCapability: 'post',
    dialCapability: 'post',
    area: AREA,
    label: { en: 'Name an open Anzahlung after (days)', 'de-CH': 'Offene Anzahlung melden nach (Tagen)' },
    description: {
      en: 'An Anzahlung to a supplier that is still open after this many days is named in Pendenzen, with the number and the sum. It books nothing. 0 names none.',
      'de-CH': 'Eine Anzahlung an einen Lieferanten, die nach so vielen Tagen noch offen ist, steht in den Pendenzen, mit Anzahl und Summe. Gebucht wird nichts. 0 meldet keine.',
    },
  },
  // kr-appr-release (off by default): a run above an amount waits for a person's release before its file.
  {
    key: 'creditor_payments.release_threshold_minor',
    schema: { type: 'integer', min: 0, max: 100_000_000_000 },
    default: 0,
    owningCapability: 'pay',
    dialCapability: 'pay',
    moneyPath: true,
    humanOnly: true,
    area: AREA,
    label: { en: 'Release a run from (Rappen)', 'de-CH': 'Lauf freigeben ab (Rappen)' },
    description: {
      en: '0 (default): no release step. Above 0: a run whose total is this amount or more waits for a person\'s release (release_payment_batch) before its file (approvals.threshold_rule decides whether the amount itself counts); a run in a foreign currency always waits.',
      'de-CH': '0 (Standard): keine Freigabe. Über 0: Ein Lauf mit einem Total ab diesem Betrag wartet auf die Freigabe einer Person, bevor die Datei entsteht (approvals.threshold_rule entscheidet, ob der Betrag selbst mitzählt); ein Lauf in Fremdwährung wartet immer.',
    },
  },
  {
    key: 'creditor_payments.release_by_other',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'pay',
    dialCapability: 'pay',
    moneyPath: true,
    humanOnly: true,
    area: AREA,
    label: { en: 'Release by another person', 'de-CH': 'Freigabe durch eine andere Person' },
    description: {
      en: 'off (default): whoever may pay releases a run. on: the person who created the run may not release it.',
      'de-CH': 'off (Standard): Wer zahlen darf, gibt einen Lauf frei. on: Wer den Lauf erstellt hat, darf ihn nicht freigeben.',
    },
  },
  // kr-pay-batch-booking (off by default): one collective debit per run, or one debit per payment.
  // kr-pay-date-per-bill (off by default): one run, each bill on its own execution date.
  {
    key: 'creditor_payments.date_per_bill',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'pay',
    dialCapability: 'pay',
    moneyPath: true,
    humanOnly: true,
    area: AREA,
    label: { en: 'An execution date per bill', 'de-CH': 'Ausführungsdatum pro Rechnung' },
    description: {
      en: 'off (default): a run executes on one date. on: each bill keeps its own date (the one named, else its due date when later), and the file carries one payment group per date.',
      'de-CH': 'off (Standard): Ein Lauf wird an einem Datum ausgeführt. on: Jede Rechnung behält ihr eigenes Datum (das genannte, sonst ihr späteres Fälligkeitsdatum), und die Datei trägt eine Zahlungsgruppe pro Datum.',
    },
  },
  {
    key: 'creditor_payments.batch_booking',
    schema: { type: 'enum', values: ['collective', 'per_payment'] },
    default: 'collective',
    owningCapability: 'pay',
    dialCapability: 'pay',
    moneyPath: true,
    humanOnly: true,
    area: AREA,
    label: { en: 'Debit per run or per payment', 'de-CH': 'Belastung pro Lauf oder pro Zahlung' },
    description: {
      en: 'collective (default): the bank books one debit for the whole run (BtchBookg true). per_payment: one debit per transfer, easier to match without a camt.054.',
      'de-CH': 'collective (Standard): Die Bank bucht eine Sammelbelastung für den ganzen Lauf. per_payment: eine Belastung pro Zahlung, leichter abzugleichen ohne camt.054.',
    },
  },
  // kr-pay-charges (off by default): who bears the bank charges.
  {
    key: 'creditor_payments.charge_bearer',
    schema: { type: 'enum', values: ['SLEV', 'SHAR', 'DEBT'] },
    default: 'SLEV',
    owningCapability: 'pay',
    dialCapability: 'pay',
    moneyPath: true,
    humanOnly: true,
    area: AREA,
    label: { en: 'Who bears the bank charges', 'de-CH': 'Wer die Bankspesen trägt' },
    description: {
      en: 'SLEV (default): the service level\'s rule, each side pays its own bank. SHAR: shared. DEBT: you bear all charges (not allowed for a EUR SEPA run).',
      'de-CH': 'SLEV (Standard): nach Service Level, jede Seite zahlt ihre Bank. SHAR: geteilt. DEBT: Du trägst alle Spesen (nicht für einen EUR-SEPA-Lauf).',
    },
  },
  // A49 (kr-cr-credit): where a supplier credit reduces the cost when it names its bill.
  {
    key: 'bills.credit_account',
    schema: { type: 'enum', values: ['original_account', '4900'] },
    default: 'original_account',
    owningCapability: 'pay',
    dialCapability: 'post',
    moneyPath: true,
    humanOnly: true,
    area: AREA,
    label: { en: 'Account for a supplier credit', 'de-CH': 'Konto für Lieferantengutschriften' },
    description: {
      en: 'original_account (default): a credit that names its bill reduces the cost on that bill\'s account. 4900: it books to 4900 Einkaufspreisminderungen.',
      'de-CH': 'original_account (Standard): Eine Gutschrift zu einer Rechnung mindert den Aufwand auf deren Konto. 4900: Sie bucht auf 4900 Einkaufspreisminderungen.',
    },
  },
  // A48 (kr-pay-skonto, kr-acct-skonto-vat): where a purchase Skonto reduces the cost.
  {
    key: 'bills.skonto_account',
    schema: { type: 'enum', values: ['expense_account', '4900'] },
    default: 'expense_account',
    owningCapability: 'pay',
    dialCapability: 'pay',
    moneyPath: true,
    humanOnly: true,
    area: AREA,
    label: { en: 'Account for a purchase Skonto', 'de-CH': 'Konto für Einkaufsskonto' },
    description: {
      en: 'expense_account (default): the discount reduces the cost on the bill\'s own expense account. 4900: it books to 4900 Einkaufspreisminderungen. The Vorsteuer part always corrects the bill\'s own Vorsteuer account.',
      'de-CH': 'expense_account (Standard): Der Abzug mindert den Aufwand auf dem Konto der Rechnung. 4900: Er bucht auf 4900 Einkaufspreisminderungen. Der Vorsteueranteil korrigiert immer das Vorsteuerkonto der Rechnung.',
    },
  },
  // A48: a Skonto closes the bill unless a part payment may take it pro rata.
  {
    key: 'bills.skonto_part_payment',
    schema: { type: 'enum', values: ['off', 'pro_rata'] },
    default: 'off',
    owningCapability: 'pay',
    dialCapability: 'pay',
    moneyPath: true,
    area: AREA,
    label: { en: 'Skonto on a part payment', 'de-CH': 'Skonto bei Teilzahlung' },
    description: {
      en: 'off (default): a Skonto is taken only by the payment that closes the bill. pro_rata: a part payment may take its share.',
      'de-CH': 'off (Standard): Skonto zieht nur die Zahlung ab, die die Rechnung schliesst. pro_rata: Auch eine Teilzahlung darf ihren Anteil abziehen.',
    },
  },
  // kr-use-capture-date (Fehler): a capture without an invoice date asks, it never books today's date.
  {
    key: 'bills.capture_missing_date',
    schema: { type: 'enum', values: ['ask', 'today'] },
    default: 'ask',
    owningCapability: 'post',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Capture without an invoice date', 'de-CH': 'Erfassung ohne Rechnungsdatum' },
    description: {
      en: 'ask (default): a document without an invoice date is refused until you name the date. today: the draft takes today as its invoice date.',
      'de-CH': 'ask (Standard): Ein Beleg ohne Rechnungsdatum wird abgelehnt, bis du das Datum nennst. today: Der Entwurf nimmt das heutige Datum als Rechnungsdatum.',
    },
  },
  // kr-dup-bill: a second bill with the same number from the same supplier.
  {
    key: 'bills.duplicate_check',
    schema: { type: 'enum', values: ['warn', 'refuse', 'off'] },
    default: 'warn',
    owningCapability: 'post',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Same invoice number twice', 'de-CH': 'Gleiche Rechnungsnummer zweimal' },
    description: {
      en: 'warn (default): a bill that may already be there is recorded and names the earlier bill: same number, a similar number, or same amount and day. refuse: the same number, written the same way, is refused until you confirm it (confirmDuplicate); everything else only warns. off: no check.',
      'de-CH': 'warn (Standard): Eine Rechnung, die vielleicht schon da ist, wird erfasst und nennt die frühere: gleiche Nummer, ähnliche Nummer oder gleicher Betrag am gleichen Tag. refuse: Die gleiche Nummer in gleicher Schreibweise wird abgelehnt, bis du sie bestätigst (confirmDuplicate); alles andere wird nur gemeldet. off: keine Prüfung.',
    },
  },
  // D340 (bills-typo): a date or a rate that looks mistyped is named, never changed or refused.
  {
    key: 'bills.typo_check',
    schema: { type: 'enum', values: ['off', 'warn'] },
    default: 'off',
    owningCapability: 'post',
    dialCapability: 'post',
    area: AREA,
    label: { en: 'Dates and rates that look mistyped', 'de-CH': 'Datum oder Kurs wie vertippt' },
    description: {
      en: 'off (default): no check. warn: a bill dated in the future or long ago, a due date before the bill, and an exchange rate far from the rate on file are named on the draft. Nothing is changed or refused.',
      'de-CH': 'off (Standard): keine Prüfung. warn: Eine Rechnung mit einem künftigen oder lange vergangenen Datum, eine Fälligkeit vor der Rechnung und ein Kurs weit weg vom hinterlegten Kurs werden auf dem Entwurf genannt. Nichts wird geändert oder abgelehnt.',
    },
  },
  {
    key: 'bills.typo_days',
    schema: { type: 'integer', min: 1, max: 3650 },
    default: 365,
    owningCapability: 'post',
    dialCapability: 'post',
    area: AREA,
    label: { en: 'Days before a date looks mistyped', 'de-CH': 'Tage, bis ein Datum vertippt wirkt' },
    description: {
      en: 'How far back a bill date may lie, and how far from it the due date and the supply date, before bills.typo_check names it. 365 (default).',
      'de-CH': 'So weit darf ein Rechnungsdatum zurückliegen, und so weit dürfen Fälligkeit und Leistungsdatum davon weg sein, bevor bills.typo_check sie nennt. 365 (Standard).',
    },
  },
  {
    key: 'bills.typo_rate_percent',
    schema: { type: 'integer', min: 1, max: 100 },
    default: 10,
    owningCapability: 'post',
    dialCapability: 'post',
    area: AREA,
    label: { en: 'Difference before a rate looks mistyped (%)', 'de-CH': 'Abweichung, bis ein Kurs vertippt wirkt (%)' },
    description: {
      en: 'How far the rate of a bill may be from the rate on file for its date, in per cent, before bills.typo_check names it. 10 (default).',
      'de-CH': 'So viele Prozent darf der Kurs einer Rechnung vom hinterlegten Kurs ihres Datums abweichen, bevor bills.typo_check ihn nennt. 10 (Standard).',
    },
  },
  // D340 (bills-fix): a booked bill taken back and opened again in one act.
  {
    key: 'bills.correct_booked',
    schema: { type: 'enum', values: ['off', 'booking_day', 'today'] },
    default: 'off',
    owningCapability: 'post',
    dialCapability: 'post',
    area: AREA,
    label: { en: 'Correct a booked bill', 'de-CH': 'Gebuchte Rechnung korrigieren' },
    description: {
      en: 'off (default): void the bill, then type it again. booking_day: one step takes it back on the day it was booked and opens a copy as a draft, so both cancel in the same VAT period; a locked day falls back to today. today: the same step, taken back today.',
      'de-CH': 'off (Standard): stornieren und neu erfassen. booking_day: Ein Schritt nimmt sie am Tag ihrer Buchung zurück und öffnet eine Kopie als Entwurf; beides hebt sich in derselben MWST-Periode auf. Ist der Tag gesperrt, gilt heute. today: derselbe Schritt, zurückgenommen heute.',
    },
  },
  // V12 of the VAT benchmark (26.12.2026): a bill moved to an account of the other Vorsteuer Ziffer (`core/purchase/billCorrections.ts`).
  {
    key: 'bills.reclass_vat_box',
    schema: { type: 'enum', values: ['follow', 'name'] },
    default: 'follow',
    owningCapability: 'post',
    dialCapability: 'post',
    moneyPath: true,
    humanOnly: true,
    area: AREA,
    label: { en: 'Bill moved to an account of the other input tax box', 'de-CH': 'Rechnung umgebucht auf ein Konto der anderen Vorsteuer-Ziffer' },
    description: {
      en: 'A bill with input tax on Ziffer 405 (investments, other operating expense) that moves to an account of Ziffer 400 (material, goods, services), or the other way. follow (default): the same step also corrects the VAT code, at the same rate, in the open period. The total deduction does not change, only its Ziffer. Between two accounts of the same Ziffer the code stays as it was chosen. name: the VAT code stays and the answer names the code of the other Ziffer. One move can go the other way (vatBox).',
      'de-CH': 'Eine Rechnung mit Vorsteuer auf Ziffer 405 (Investitionen, übriger Betriebsaufwand), die auf ein Konto der Ziffer 400 (Material, Waren, Dienstleistungen) umgebucht wird, oder umgekehrt. follow (Standard): Derselbe Schritt korrigiert auch den Steuercode, zum selben Satz, in der offenen Periode. Der Abzug bleibt gleich hoch, nur die Ziffer ändert. Zwischen zwei Konten derselben Ziffer bleibt der Code, wie er gewählt war. name: Der Steuercode bleibt, die Antwort nennt den Code der anderen Ziffer. Eine einzelne Umbuchung kann es anders machen (vatBox).',
    },
  },
  // D340 point 3 (bills-vat): the Vorsteuer as the paper prints it.
  {
    key: 'bills.vat_change_max_rappen',
    schema: { type: 'integer', min: 0, max: 100 },
    default: 0,
    owningCapability: 'post',
    dialCapability: 'post',
    area: AREA,
    label: { en: 'Change the VAT of a bill by at most (centimes)', 'de-CH': 'MWST einer Rechnung ändern, höchstens (Rappen)' },
    description: {
      en: "The VAT printed on a supplier's bill is sometimes a few centimes off the VAT TILL computes. Up to this many centimes the printed figure can be taken over; the total stays as entered. 0 never. Default 0.",
      'de-CH': 'Die gedruckte MWST einer Rechnung weicht manchmal um ein paar Rappen von der berechneten ab. Bis zu so vielen Rappen kannst du die gedruckte übernehmen, der Betrag bleibt. 0 nie. Standard 0.',
    },
  },
  // D341 (bills-credit): the rate of a foreign supplier credit that names its bill.
  {
    key: 'bills.credit_rate',
    schema: { type: 'enum', values: ['bill', 'credit_day'] },
    default: 'bill',
    owningCapability: 'post',
    dialCapability: 'post',
    area: AREA,
    label: { en: 'Rate of a supplier credit in another currency', 'de-CH': 'Kurs einer Gutschrift in Fremdwährung' },
    description: {
      en: 'The rate a credit note in another currency books at when it names the bill it corrects and no rate of its own. bill: the rate of that bill, so the credit takes back what the bill booked. credit_day: the rate of the day of the credit note. Without a bill it is always the day of the credit note.',
      'de-CH': 'Zu welchem Kurs eine Gutschrift in Fremdwährung bucht, wenn sie ihre Rechnung nennt und keinen eigenen Kurs. bill: zum Kurs der Rechnung, also nimmt sie zurück, was die Rechnung gebucht hat. credit_day: zum Kurs am Tag der Gutschrift. Ohne Rechnung gilt immer der Tag der Gutschrift.',
    },
  },
  // D342 (buy-proof): papers a supplier owes before it is paid.
  {
    key: 'creditor_payments.vendor_papers',
    schema: { type: 'enum', values: ['off', 'warn', 'hold'] },
    default: 'off',
    owningCapability: 'pay',
    dialCapability: 'pay',
    area: AREA,
    label: { en: 'Papers a supplier owes before it is paid', 'de-CH': 'Unterlagen, die ein Lieferant vor der Zahlung schuldet' },
    description: {
      en: 'off (default): papers hold nothing. warn: an open bill says which papers of its supplier are missing or have run out. hold: such a bill also stays out of every payment run until the paper is there or somebody lets the bill through with a reason.',
      'de-CH': 'off (Standard): Unterlagen halten nichts auf. warn: Eine offene Rechnung sagt, welche Unterlagen ihres Lieferanten fehlen oder abgelaufen sind. hold: Eine solche Rechnung bleibt auch aus jedem Zahlungslauf, bis die Unterlage da ist oder jemand die Rechnung mit Begründung durchlässt.',
    },
  },
  // D342 point 6 (bills-nobill): pay a tax or a deposit in the run without a bill.
  {
    key: 'creditor_payments.without_bill',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'post',
    dialCapability: 'post',
    area: AREA,
    label: { en: 'Pay something without a bill in the payment run', 'de-CH': 'Etwas ohne Rechnung im Zahlungslauf zahlen' },
    description: {
      en: 'off (default): the payment run pays bills only. on: a tax, a deposit or a private draw can be entered with an account, an amount and a purpose; it is owed on 2000 without VAT and the next run pays it like a bill.',
      'de-CH': 'off (Standard): Der Zahlungslauf zahlt nur Rechnungen. on: Eine Steuer, ein Depot oder ein Privatbezug lässt sich mit Konto, Betrag und Zweck erfassen; der Betrag steht ohne MWST auf 2000, und der nächste Lauf zahlt ihn wie eine Rechnung.',
    },
  },
  // D342 point 8 (ERP error 17): the supplier is paid abroad.
  {
    key: 'creditor_payments.foreign_account_note',
    schema: { type: 'enum', values: ['off', 'show'] },
    default: 'off',
    owningCapability: 'pay',
    dialCapability: 'pay',
    area: AREA,
    label: { en: 'Say when a supplier is paid abroad', 'de-CH': 'Sagen, wenn ein Lieferant im Ausland bezahlt wird' },
    description: {
      en: "off (default): nothing is said. show: an open bill says that its supplier's account is not in Switzerland or Liechtenstein. The payment file then names no bank, and your bank may charge a fee. The payment stays possible.",
      'de-CH': 'off (Standard): Es wird nichts gesagt. show: Eine offene Rechnung sagt, dass das Konto ihres Lieferanten nicht in der Schweiz oder in Liechtenstein liegt. Die Zahlungsdatei nennt dann keine Bank, und deine Bank verrechnet vielleicht Spesen. Die Zahlung bleibt möglich.',
    },
  },
  // D342 (bills-parts): a booked bill due in parts.
  {
    key: 'bills.parts',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'post',
    dialCapability: 'pay',
    area: AREA,
    label: { en: 'Let a booked bill fall due in parts', 'de-CH': 'Eine gebuchte Rechnung in Teilbeträgen fällig werden lassen' },
    description: {
      en: 'off (default): a bill is due in one sum. on: the opened bill offers parts, each with its day and amount. The booking stays one, and the overdue list, the plan and the run follow the parts.',
      'de-CH': 'off (Standard): Eine Rechnung ist in einem Betrag fällig. on: Die geöffnete Rechnung bietet Teilbeträge an, jeder mit Tag und Betrag. Die Buchung bleibt eine, und Fälligkeiten, Planung und Zahlungslauf richten sich nach den Teilbeträgen.',
    },
  },
  // D172 (26.12.2026): what a hold on a bill stops. A payment by hand always; a set-off by this choice.
  {
    key: 'bills.hold_stops',
    schema: { type: 'enum', values: ['payment_and_set_off', 'payment'] },
    default: 'payment_and_set_off',
    owningCapability: 'manage_settings',
    dialCapability: 'pay',
    moneyPath: true,
    area: AREA,
    label: { en: 'What a hold on a bill stops', 'de-CH': 'Was eine Sperre auf einer Rechnung aufhält' },
    description: {
      en: 'payment_and_set_off (default): a held bill takes no payment and no credit note or advance set off against it, until the hold is released. payment: only money going out is stopped, a set-off stays possible.',
      'de-CH': 'payment_and_set_off (Standard): Eine gesperrte Rechnung nimmt weder eine Zahlung noch eine Verrechnung mit einer Gutschrift oder Anzahlung an, bis die Sperre aufgehoben ist. payment: Nur der Geldabfluss ist gesperrt, eine Verrechnung bleibt möglich.',
    },
  },
  // Owner 26.12.2026: nobody types a reason (S25). His pick holds in every book, so no U3 pin: it asks less and keeps as much.
  {
    key: 'bills.hold_reason',
    schema: { type: 'enum', values: ['none', 'typed'] },
    default: 'none',
    owningCapability: 'manage_settings',
    dialCapability: 'pay',
    moneyPath: true,
    area: AREA,
    label: { en: 'Reason for a hold and for paying despite it', 'de-CH': 'Grund bei Sperre und bei Zahlung trotz Sperre' },
    description: {
      en: 'none (default): holding a bill, paying it despite the hold and letting it through without the supplier\'s papers ask for no reason; who did it and when stays with the bill. typed: each of the three needs a typed reason.',
      'de-CH': 'none (Standard): Eine Rechnung sperren, sie trotz Sperre bezahlen und sie ohne die Unterlagen des Lieferanten freigeben verlangt keinen Grund; wer es wann getan hat, bleibt bei der Rechnung. typed: Jedes der drei braucht einen getippten Grund.',
    },
  },
  // D341 (bills-due): the due date of a booked bill, changed without a storno.
  {
    key: 'bills.due_change',
    schema: { type: 'enum', values: ['off', 'reason', 'free'] },
    default: 'off',
    owningCapability: 'post',
    dialCapability: 'pay',
    area: AREA,
    label: { en: 'Due date of a booked bill', 'de-CH': 'Fälligkeit einer gebuchten Rechnung' },
    description: {
      en: 'off (default): fixed once the bill is booked. reason: it can change with a reason. free: it can change without one. Every change stays in the history of the bill; the posting never moves.',
      'de-CH': 'off (Standard): fest, sobald die Rechnung gebucht ist. reason: änderbar mit einem Grund. free: änderbar ohne Grund. Jede Änderung bleibt im Verlauf der Rechnung; die Buchung bleibt, wie sie ist.',
    },
  },
  // kr-ven-iban-approve: a changed IBAN pays only once a person confirms it. U3 pin at generation 30.
  {
    key: 'vendors.iban_change_confirm',
    schema: { type: 'enum', values: ['confirm', 'direct'] },
    default: 'confirm',
    owningCapability: 'pay',
    dialCapability: 'pay',
    humanOnly: true,
    area: AREA,
    label: { en: 'Changed supplier IBAN', 'de-CH': 'Geänderte IBAN eines Lieferanten' },
    description: {
      en: 'confirm (default): a new IBAN for a supplier that already has one waits until you confirm it; until then runs pay the old one or refuse. direct: the change pays at once. An agent or a QR-bill always proposes.',
      'de-CH': 'confirm (Standard): Eine neue IBAN für einen Lieferanten, der schon eine hat, wartet auf deine Bestätigung; bis dahin zahlt ein Lauf nicht an sie. direct: Die Änderung gilt sofort. Ein Agent oder eine QR-Rechnung schlägt immer nur vor.',
    },
  },
  // kr-ven-new-confirm (off by default): a new supplier's first IBAN is payable only after a confirmation.
  {
    key: 'vendors.new_iban_confirm',
    schema: { type: 'enum', values: ['off', 'confirm'] },
    default: 'off',
    owningCapability: 'pay',
    dialCapability: 'pay',
    humanOnly: true,
    area: AREA,
    label: { en: 'First IBAN of a new supplier', 'de-CH': 'Erste IBAN eines neuen Lieferanten' },
    description: {
      en: 'off (default): the first IBAN you enter pays at once. confirm: it waits for a second confirmation before a run may pay it.',
      'de-CH': 'off (Standard): Die erste IBAN, die du erfasst, gilt sofort. confirm: Sie wartet auf eine Bestätigung, bevor ein Lauf an sie zahlt.',
    },
  },
  // kr-use-capture-iban: the IBAN on a QR-bill reaches the supplier as a proposal.
  {
    key: 'vendors.capture_iban',
    schema: { type: 'enum', values: ['propose', 'off'] },
    default: 'propose',
    owningCapability: 'pay',
    dialCapability: 'pay',
    area: AREA,
    label: { en: 'IBAN from a QR-bill', 'de-CH': 'IBAN aus der QR-Rechnung' },
    description: {
      en: 'propose (default): a supplier without an IBAN gets the QR-bill\'s, and a different IBAN than the known one is kept as a proposal for you to confirm. off: the QR-bill\'s IBAN is not stored on the supplier.',
      'de-CH': 'propose (Standard): Ein Lieferant ohne IBAN erhält die der QR-Rechnung, eine andere als die bekannte wartet als Vorschlag auf dich. off: Die IBAN der QR-Rechnung wird nicht beim Lieferanten gespeichert.',
    },
  },
  // kr-pay-exec-date (Fehler): never in the past; a weekend or holiday moves to the next banking day.
  {
    key: 'creditor_payments.non_banking_day',
    schema: { type: 'enum', values: ['next_banking_day', 'refuse'] },
    default: 'next_banking_day',
    owningCapability: 'pay',
    dialCapability: 'pay',
    moneyPath: true,
    area: AREA,
    label: { en: 'Execution date on a weekend or holiday', 'de-CH': 'Ausführungsdatum am Wochenende oder Feiertag' },
    description: {
      en: 'next_banking_day (default): the run moves to the next banking day and says so. refuse: the run is refused until you pick a banking day. A date in the past is always refused.',
      'de-CH': 'next_banking_day (Standard): Der Lauf rückt auf den nächsten Bankwerktag und sagt es dir. refuse: Der Lauf wird abgelehnt, bis du einen Bankwerktag wählst. Ein Datum in der Vergangenheit wird immer abgelehnt.',
    },
  },
  // kr-pay-debit-ccy (Fehler): a EUR run comes from a EUR account, otherwise TILL asks.
  {
    key: 'creditor_payments.debit_currency',
    schema: { type: 'enum', values: ['ask', 'refuse'] },
    default: 'ask',
    owningCapability: 'pay',
    dialCapability: 'pay',
    moneyPath: true,
    area: AREA,
    label: { en: 'Run in another currency than the account', 'de-CH': 'Lauf in anderer Währung als das Konto' },
    description: {
      en: 'ask (default): a run whose currency differs from the debit account is refused until you confirm that the bank converts (confirmConversion). refuse: always refused; pick an account in the run\'s currency.',
      'de-CH': 'ask (Standard): Ein Lauf in einer anderen Währung als das Belastungskonto wird abgelehnt, bis du bestätigst, dass die Bank umrechnet (confirmConversion). refuse: immer abgelehnt; wähle ein Konto in der Währung des Laufs.',
    },
  },
  // kr-ch-text-rules (Fehler): names and messages keep the bank's character set; umlauts stay.
  {
    key: 'creditor_payments.text_outside_charset',
    schema: { type: 'enum', values: ['replace', 'refuse'] },
    default: 'replace',
    owningCapability: 'pay',
    dialCapability: 'pay',
    area: AREA,
    label: { en: 'Characters the bank does not accept', 'de-CH': 'Zeichen, die die Bank nicht annimmt' },
    description: {
      en: 'replace (default): a character outside the Swiss payment character set becomes a full stop; umlauts and accents stay as they are. refuse: the run is refused and names the text.',
      'de-CH': 'replace (Standard): Ein Zeichen ausserhalb des Schweizer Zahlungszeichensatzes wird zum Punkt; Umlaute und Akzente bleiben. refuse: Der Lauf wird abgelehnt und nennt den Text.',
    },
  },
  // kr-pay-hold-vendor (owner 23.12.2026: on in a new book, a book from before keeps `off`): the run and its file honour
  // a payment hold on the supplier. Whoever may change settings decides it, not whoever may pay.
  {
    key: 'creditor_payments.vendor_hold',
    schema: { type: 'enum', values: ['off', 'honor'] },
    default: 'honor',
    owningCapability: 'manage_settings',
    dialCapability: 'pay',
    moneyPath: true,
    area: AREA,
    label: { en: 'Payment hold on a supplier', 'de-CH': 'Zahlungssperre beim Lieferanten' },
    description: {
      en: 'honor (default): a hold on the supplier keeps all its bills out of a run and out of its payment file. off: only a hold on the bill keeps it out.',
      'de-CH': 'honor (Standard): Eine Sperre beim Lieferanten hält alle seine Rechnungen aus dem Zahlungslauf und aus der Zahlungsdatei. off: Nur eine Sperre auf der Rechnung hält sie draussen.',
    },
  },
  // US-A18.22: what the payment proposal offers to pay. Whatever it leaves out is named with its cause.
  {
    key: 'creditor_payments.due_currencies',
    schema: { type: 'enum', values: ['all', 'base'] },
    default: 'all',
    owningCapability: 'pay',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Currencies in the payment proposal', 'de-CH': 'Währungen im Zahlungsvorschlag' },
    description: {
      en: 'all (default): the proposal offers the due bills of every currency a payment file carries, each currency with its own sum and its own run. base: only the book currency; the other bills are named as left out.',
      'de-CH': 'all (Standard): Der Vorschlag nimmt die fälligen Rechnungen jeder Währung, die eine Zahlungsdatei trägt, jede Währung mit eigener Summe und eigenem Lauf. base: nur die Buchwährung; die anderen Rechnungen werden als nicht dabei genannt.',
    },
  },
  {
    key: 'creditor_payments.due_drafts',
    schema: { type: 'enum', values: ['name', 'hide'] },
    default: 'name',
    owningCapability: 'pay',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Due drafts in the payment proposal', 'de-CH': 'Fällige Entwürfe im Zahlungsvorschlag' },
    description: {
      en: 'name (default): a due bill that is not booked or waits for approval is named beside the proposal, never in its sum. hide: only booked bills are named.',
      'de-CH': 'name (Standard): Eine fällige Rechnung, die noch nicht gebucht ist oder auf Freigabe wartet, wird neben dem Vorschlag genannt, nie in seiner Summe. hide: Nur gebuchte Rechnungen werden genannt.',
    },
  },
  // US-A18.23, US-A18.24 (owner 23.12.2026: a new book sets them off, an existing one keeps what it had): the open credit
  // notes of the suppliers a run pays. `apply` changes what the run transfers; `name` and `off` pay in full.
  {
    key: 'creditor_payments.open_credits',
    schema: { type: 'enum', values: ['apply', 'name', 'off'] },
    default: 'apply',
    owningCapability: 'pay',
    dialCapability: 'pay',
    moneyPath: true,
    area: AREA,
    label: { en: 'Open credit notes in a payment run', 'de-CH': 'Offene Gutschriften im Zahlungslauf' },
    description: {
      en: 'apply (default): a run sets the open credit notes of its suppliers off against their bills and transfers the rest; a bill whose amount was typed is left alone. name: it pays every bill in full and names each open credit note, with date and open amount. off: it says nothing about them. A single run can choose otherwise.',
      'de-CH': 'apply (Standard): Ein Lauf verrechnet die offenen Gutschriften seiner Lieferanten mit deren Rechnungen und überweist den Rest; eine Rechnung mit eingegebenem Betrag bleibt unberührt. name: Er zahlt jede Rechnung voll und nennt jede offene Gutschrift mit Datum und offenem Betrag. off: Er sagt nichts dazu. Ein einzelner Lauf kann es anders halten.',
    },
  },
  // US-A18.26 (owner 25.12.2026, «A step of the run»): how TILL reminds that a supplier must be told of a set-off (OR 124).
  // It changes what the page shows, never what a run does; the engine keeps the fact either way (`advice`).
  {
    key: 'creditor_payments.advice_reminder',
    schema: { type: 'enum', values: ['step', 'off'] },
    default: 'step',
    owningCapability: 'pay',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Reminder to tell the supplier', 'de-CH': 'Erinnerung an das Avis' },
    description: {
      en: 'step (default): an opened payment run shows its steps, file, advice and paid, and a run whose suppliers still have to be told of a credit note set off carries a mark. off: no reminder; the text for the supplier stays in the opened run.',
      'de-CH': 'step (Standard): Ein geöffneter Zahlungslauf zeigt seine Schritte Datei, Avis und Bezahlt, und ein Lauf, dessen Lieferanten noch nichts von einer verrechneten Gutschrift wissen, trägt ein Zeichen. off: keine Erinnerung; der Text für den Lieferanten bleibt im geöffneten Lauf.',
    },
  },
  // kr-dup-new-iban: the first payment to a new or changed IBAN is flagged in the run.
  {
    key: 'creditor_payments.flag_new_iban_days',
    schema: { type: 'integer', min: 0, max: 365 },
    default: 30,
    owningCapability: 'pay',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Flag a new IBAN for this many days', 'de-CH': 'Neue IBAN so viele Tage markieren' },
    description: {
      en: 'A run flags every item whose IBAN was set or changed within this many days, or was never paid before. 30 (default). 0: no flag.',
      'de-CH': 'Ein Lauf markiert jede Zahlung an eine IBAN, die in so vielen Tagen erfasst oder geändert wurde oder noch nie bezahlt wurde. 30 (Standard). 0: keine Markierung.',
    },
  },
  {
    key: PAYABLES_LAYOUT_COMPANY_KEY,
    schema: { type: 'enum', values: [...PAYABLES_PAGE_LAYOUTS] },
    default: PAYABLES_PAGE_LAYOUTS[0],
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Supplier bills shown as: start for everybody', 'de-CH': 'Kreditoren zeigen als: Start für alle' },
    description: {
      en: `The view of the supplier bills everybody starts with: ${PAYABLES_LAYOUT_LABELS.jobs.en.toLowerCase()} (default), list or side by side. A person who chose for themselves keeps their choice.`,
      'de-CH': `Mit welcher Ansicht der Kreditoren alle beginnen: ${PAYABLES_LAYOUT_LABELS.jobs['de-CH']} (Standard), Liste oder Nebeneinander. Wer selbst gewählt hat, behält seine Wahl.`,
    },
  },
];
