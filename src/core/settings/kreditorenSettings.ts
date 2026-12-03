/**
 * Area 07 Kreditoren und Zahlungen (D237): the settings the benchmark rows add (D172, every behaviour a
 * setting with a sensible default). Kept in their own module and spread into `SETTINGS` as ONE line, so
 * the parallel area builds do not collide over the tail of the registry. One area id for all of them, so
 * the Studio's settings screen shows them as one "Kreditoren" section (kr-set-screen); every key travels
 * in the configuration package (portable, kr-set-package).
 */

import type { SettingDef } from './registry.js';

const AREA = { id: 'A17', label: { en: 'Supplier bills and payments', 'de-CH': 'Kreditoren' } } as const;

export const KREDITOREN_SETTINGS: readonly SettingDef[] = [
  // kr-ch-s1-skonto (off by default): the QR-bill's Swico S1 /40/ conditions become the bill's Skonto term.
  {
    key: 'bills.capture_skonto',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'pay',
    dialCapability: 'pay',
    moneyPath: true,
    area: AREA,
    label: { en: 'Skonto from the QR-bill', 'de-CH': 'Skonto aus der QR-Rechnung' },
    description: {
      en: 'off (default): a captured bill carries no Skonto term. on: the Swico S1 conditions (for example 2 % in 10 days) become the bill\'s term.',
      'de-CH': 'off (Standard): Eine erfasste Rechnung trägt keine Skontobedingung. on: Die Swico-S1-Konditionen (zum Beispiel 2 % in 10 Tagen) werden die Bedingung der Rechnung.',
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
    label: { en: 'Second person above (Rappen)', 'de-CH': 'Zweite Person ab (Rappen)' },
    description: {
      en: '0 (default): no approval step. Above 0: a bill whose amount (base currency) is higher posts only when a person other than its drafter approves it.',
      'de-CH': '0 (Standard): keine Freigabe. Über 0: Eine Rechnung mit höherem Betrag wird erst gebucht, wenn eine andere Person als die erfassende sie freigibt.',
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
    label: { en: 'Release a run above (Rappen)', 'de-CH': 'Lauf freigeben ab (Rappen)' },
    description: {
      en: '0 (default): no release step. Above 0: a run whose total is higher waits for a person\'s release (release_payment_batch) before its file; a run in a foreign currency always waits.',
      'de-CH': '0 (Standard): keine Freigabe. Über 0: Ein Lauf mit höherem Total wartet auf die Freigabe einer Person, bevor die Datei entsteht; ein Lauf in Fremdwährung wartet immer.',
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
      en: 'warn (default): a bill whose number this supplier already used is recorded and names the earlier bill. refuse: it is refused until you confirm it (bookAgain). off: no check.',
      'de-CH': 'warn (Standard): Eine Rechnung mit einer Nummer, die dieser Lieferant schon verwendet hat, wird erfasst und nennt die frühere. refuse: Sie wird abgelehnt, bis du sie bestätigst (bookAgain). off: keine Prüfung.',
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
  // kr-pay-hold-vendor (off by default): the run honours a payment hold on the supplier.
  {
    key: 'creditor_payments.vendor_hold',
    schema: { type: 'enum', values: ['off', 'honor'] },
    default: 'off',
    owningCapability: 'pay',
    dialCapability: 'pay',
    moneyPath: true,
    area: AREA,
    label: { en: 'Payment hold on a supplier', 'de-CH': 'Zahlungssperre beim Lieferanten' },
    description: {
      en: 'off (default): only a hold on the bill keeps it out of a run. honor: a hold on the supplier keeps all its bills out too.',
      'de-CH': 'off (Standard): Nur eine Sperre auf der Rechnung hält sie aus dem Lauf. honor: Eine Sperre beim Lieferanten hält auch alle seine Rechnungen draussen.',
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
];
