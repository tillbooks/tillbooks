# Changelog

All notable changes to TILL are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and version numbers follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). A pre-release such as a beta makes no
compatibility promise yet, so back up before every upgrade.

## [Unreleased]

### Added

The screens for these follow. Until then they work through your agent and the API.

- **Take a payment off one invoice.** A customer payment assigned to the wrong invoice no longer has to be reversed. You take it
  off that invoice, the invoice is open again and the money waits as a credit of the customer. If you want a reason every time,
  set `payments.release_reason` to `required`.
  - Auf Deutsch: **Eine Zahlung von einer Rechnung lösen.** Liegt eine Kundenzahlung auf der falschen Rechnung, musst du sie nicht
    mehr stornieren. Du löst sie von dieser einen Rechnung: Die Rechnung ist wieder offen, das Geld bleibt als Guthaben des Kunden
    stehen. Mit `payments.release_reason` auf `required` verlangt TILL jedes Mal einen Grund.
- **TILL can ask about a payment that looks typed twice.** Same customer, same amount, a few days apart: TILL names the earlier
  payment, or books only once you give a reason. This is off until you switch it on (`payments.duplicate_check`). A
  Skonto above a percentage you choose can be named as well (`payments.skonto_check_percent`).
  - Auf Deutsch: **TILL kann nachfragen, wenn eine Zahlung doppelt erfasst aussieht.** Gleicher Kunde, gleicher Betrag, wenige Tage
    Abstand: TILL nennt die frühere Zahlung oder bucht erst mit einem Grund. Das ist aus, bis du es einschaltest
    (`payments.duplicate_check`). Auch ein Skonto über einem Prozentsatz, den du wählst, kann TILL melden
    (`payments.skonto_check_percent`).
- **One asset, several cost centres.** A machine that two departments use can carry both, each with its share, from a day on. A
  depreciation run then splits its cost by these shares. You find it in the opened asset; the gear lets you pick another view.
  This is off until you switch it on (`assets.cost_center_shares`).
  - Auf Deutsch: **Eine Anlage, mehrere Kostenstellen.** Eine Maschine, die zwei Abteilungen brauchen, trägt beide, jede mit ihrem
    Anteil, ab einem Tag. Der Abschreibungslauf teilt die Kosten nach diesen Anteilen auf. Du findest es in der geöffneten Anlage;
    über das Zahnrad wählst du eine andere Ansicht. Das ist aus, bis du es einschaltest (`assets.cost_center_shares`).
- **Plan a purchase before you make it.** Tell TILL that a new van comes in June for CHF 45'000. The depreciation forecast then
  shows what it will cost per month, and the liquidity forecast takes the payment out on its day. Nothing is booked. This is off
  until you switch it on (`assets.planned_purchases`).
  - Auf Deutsch: **Eine Anschaffung planen, bevor du sie machst.** Sag TILL, dass im Juni ein neuer Lieferwagen für CHF 45'000
    kommt. Der Ausblick der Abschreibungen zeigt dann, was er pro Monat kostet, und die Liquiditätsplanung rechnet die Zahlung an
    ihrem Tag ein. Gebucht wird nichts. Das ist aus, bis du es einschaltest (`assets.planned_purchases`).
- **A head office can pay for its branches.** Say on the branch which company it belongs to and that this company pays. One
  transfer then settles the invoices of several branches, and what is left over belongs to the head office.
  - Auf Deutsch: **Ein Hauptsitz kann für seine Filialen zahlen.** Halte bei der Filiale fest, zu welcher Firma sie gehört und dass
    diese zahlt. Danach begleicht eine Überweisung die Rechnungen mehrerer Filialen. Was übrig bleibt, gehört dem Hauptsitz.
- **Block or pause a customer, or give them a credit limit.** A blocked customer gets no new order or invoice unless somebody
  gives a reason, and TILL keeps that reason. TILL can also tell you that a customer is already late or over the limit. Both
  notices are off at first (`contacts.late_notice`, `contacts.limit_notice`).
  - Auf Deutsch: **Einen Kunden sperren, pausieren oder ihm eine Kreditlimite geben.** Ein gesperrter Kunde bekommt keinen neuen
    Auftrag und keine neue Rechnung, ausser jemand gibt einen Grund an, und den hält TILL fest. Auf Wunsch meldet TILL auch, dass ein
    Kunde schon im Verzug oder über der Limite ist. Beide Hinweise sind zuerst aus (`contacts.late_notice`, `contacts.limit_notice`).
- **A Kostendach on a project billed by the hour.** Give a project the most the customer pays (`ceilingMinor`, without VAT), and
  an invoice from its hours stops there: it shows all hours and takes the rest off, with a line that says so. Prefer to leave
  the extra hours open, or to bill them with a warning? Change «Stunden über dem Kostendach» (`billing.project_ceiling`). A
  Pendenz tells you when 80 percent is used. For now you and your agent set it with a command; a page for it follows.
- **Extra work agreed later stands beside the first budget** (`project_addition_add`), with its day, its words, and its amount or
  hours. The first budget stays as it was, and the budget figures compare with both together.

- **Say what is still to come on a project, and see what it costs in the end** (`project_estimate_set`). «12 hours more» is
  enough: TILL adds it to what the project cost so far and compares the sum with the budget. Hours you book afterwards go off the
  rest by themselves; want the number to stay as typed? Change «Schätzung sinkt mit der Arbeit»
  (`projects.estimate_follows_work`). For now your agent does it with a command; a page follows.
- **The private part of a bill the company card paid.** Mark a line as private, or split it off the hotel bill: it is no cost and
  carries no VAT, and it lowers what the person gets. Is it more than the claim? Then the person owes it, and the next
  reimbursement keeps it back. Prefer that they pay it back, or not to allow it? Change «Wenn eine Person der Firma schuldet»
  (`spesen.person_debt`), or choose for one claim at its approval. For now your agent does it with a command; a page follows.
- **Goods taken for a project.** Goods that leave the store or come back can name a project, and the project shows what they cost
  (`stock.on_projects`). TILL can also put them with the open hours and expenses until you bill them, at the customer's price
  (`stock.project_billing`). Both are off until you switch them on.
- **Containers with a deposit.** You say which items are containers and what travels in them. Their price on an invoice is then a deposit
  without VAT that you owe the customer, and TILL knows how many are still out, takes them back and keeps a deposit when one does not
  return (`containers.deposits`, off at first).
- For agents: requests for goods from the store (`stock_request_save`, `stock_request_send`) and movements that repeat (`stock_repeat_book`).
  Several people can count each line of a stocktake (`stock.counts_per_line`), and goods of one lot can go into another
  (`stock.lot_merge`).
- The history of an order names every change, with the old and the new value of its dates, quantities, currency and terms.
- **One cash slip with two VAT rates is entered once.** Coffee at 2.6 and paper at 8.1 percent on the same receipt: give the total
  and the two parts, and TILL books one entry with the right VAT for each. The parts have to make up the total. For now your
  agent does it with a command (`parts` on `book_cash_entry`); a page follows.
- **The cash book says who paid and which invoice.** A payment that lands in the Kasse shows the customer or supplier and the
  numbers of the invoices it settles, where it said only «Zahlung Eingang» before. You find it by that number, too.
- **Give a customer more time on an invoice.** The invoice keeps its printed due date. Reminders, the open items and the
  liquidity forecast count from the new day, and a reminder that is written but not sent yet stays here. You can limit how
  many days are allowed (`invoices.extension_max_days`).
  - Auf Deutsch: **Einem Kunden mehr Zeit für eine Rechnung geben.** Auf der Rechnung bleibt die gedruckte Fälligkeit stehen.
    Mahnungen, offene Posten und Liquiditätsplanung zählen ab dem neuen Tag, und eine fertige, noch nicht verschickte Mahnung
    bleibt liegen. Wie viele Tage höchstens erlaubt sind, legst du mit `invoices.extension_max_days` fest.
- **Note what a customer held back, and why.** Somebody pays CHF 900 of 1000 because the goods arrived damaged. TILL keeps the
  missing 100 with the reason, until you follow it up or accept it. Whether such a rest is still reminded is your choice
  (`dunning.held_back`).
  - Auf Deutsch: **Festhalten, was ein Kunde zurückbehält und warum.** Jemand zahlt 900 von 1000 Franken, weil die Ware beschädigt
    ankam. TILL merkt sich die fehlenden 100 mit dem Grund, bis du nachfasst oder sie akzeptierst. Ob ein solcher Rest noch
    gemahnt wird, entscheidest du (`dunning.held_back`).
- **Change one reminder before it goes out.** In a proposed run you set another level or a lower fee for a single invoice, and the
  rest of the run stays as it is. Skipping a level or asking for more than the usual fee works only if you allow it
  (`dunning.allow_level_skip`, `dunning.allow_higher_fee`).
  - Auf Deutsch: **Eine einzelne Mahnung ändern, bevor sie rausgeht.** Im vorgeschlagenen Lauf setzt du für eine Rechnung eine
    andere Stufe oder eine tiefere Gebühr, der Rest des Laufs bleibt gleich. Eine Stufe überspringen oder mehr als die übliche
    Gebühr verlangen geht nur, wenn du es erlaubst (`dunning.allow_level_skip`, `dunning.allow_higher_fee`).
- **TILL tells you when money has not reached the bank.** Do you book «Bareinzahlung Bank» through the transit account? Then what is
  not booked as received by the bank after five days becomes a Pendenz, with the amount. Change the days (`cash.deposit_wait_days`;
  0 turns it off), and choose how strictly TILL looks (`cash.deposit_check`): with a deposit every day, the default shows a lost bag only once the deposits pause.

- **A rule tells you when it stops.** An automation whose last run failed stands in «Pendenzen» until it works again, is
  changed or is switched off. If your company does not want that, switch off «Melden, wenn eine Regel stehen bleibt».
- **A second company starts with your views and automations.** If you set it up like the first one, saved views and
  automations now come along with the settings. Every automation arrives switched off, so you decide which ones run. A view or
  automation that names something only the first company has, such as one customer or one account, stays there.
- For programs and agents: an automation can run on chosen weekdays, on a day of the month, at an hour, or a number of days
  after an event (`weekdays`, `monthDay`, `time`, `afterDays` on the trigger).
- **Your own steps in a checklist (agent and command line).** Add a step to the closing of the month, of the year or to any other
  list: «Lagerliste ablegen», each month or only in some, with a due day and a person. Any step can carry a note, which the next
  period shows again, and papers. If you say so, the close waits for your step; that is off to begin with, and only a person can turn it on.
- **An opening position can wait half-typed (agent and command line).** The draft is kept and checked, and nothing is booked before you
  post it. Whoever starts in the middle of the year is offered the income and expense accounts too, and sees the result so far.

### Changed

- **A filed VAT return stays as you filed it.** TILL now keeps the return the moment you mark a period as filed. A later repair of
  the VAT calculation no longer changes the figures of that period, on the VAT screen, in the export or in any report. If TILL would
  calculate it differently today, your agent sees both figures and where they differ. Periods you filed before this version are
  kept with the figures TILL calculates when you first open the book.
  - Auf Deutsch: **Eine eingereichte MWST-Abrechnung bleibt, wie du sie eingereicht hast.** TILL hält die Abrechnung fest, sobald du
    die Periode als eingereicht markierst. Wird die MWST-Berechnung später korrigiert, ändern sich die Zahlen dieser Periode nicht
    mehr, weder im MWST-Bildschirm noch im Export oder in einem Bericht. Rechnet TILL heute anders, sieht dein Agent beide Zahlen
    und die Stellen, an denen sie abweichen. Perioden, die du vor dieser Version eingereicht hast, hält TILL beim ersten Öffnen
    mit den Zahlen fest, die es dann berechnet.
- **An automation now reads only what its author may read.** A rule runs with the rights of the person who wrote or last
  changed it, and until now it could still use an invoice, a bill or a bank line that person may not open. Rules written by
  such a person stop after the update: they send nothing, the page Automatisierungen names the missing right on the rule and
  on its run, and after its first refused run the rule stands in Pendenzen. To start one again, give that person the right, or archive the rule and let
  somebody who has the right write it again. Rules of the owner and rules that read nothing of their event go on as before. A few
  rules read something no page shows, or the whole answer at once: there the page names «Every right», only somebody who holds
  them all may keep such a rule, and the way on is to let the rule read a single field instead. A rule on a status that
  asks for one kind of record in `change.kind`, for example `invoice`, is not stopped by the others. For programs
  and agents: `template_withheld` with `needs`, and `missingRight` on the rule
  (`every_right` when it reads something no page shows).
  - Auf Deutsch: **Eine Automation liest nur noch, was ihre Autorin oder ihr Autor lesen darf.** Eine Regel läuft mit den Rechten
    der Person, die sie geschrieben oder zuletzt geändert hat. Bisher konnte sie trotzdem eine Rechnung, eine
    Lieferantenrechnung oder eine Bankzeile verwenden, die diese Person nicht öffnen darf. Solche Regeln halten nach dem Update
    an: Es geht nichts hinaus, die Seite Automatisierungen nennt das fehlende Recht bei der Regel und bei ihrer Ausführung, und nach der
    ersten abgelehnten Ausführung steht die Regel in den Pendenzen. Damit sie wieder läuft, gib der Person das Recht, oder archiviere die Regel und lass
    sie von jemandem mit diesem Recht neu anlegen. Regeln der Inhaberin oder des Inhabers und Regeln, die nichts aus ihrem Ereignis
    lesen, laufen weiter wie bisher. Einige wenige Regeln lesen etwas, das keine Seite zeigt, oder gleich die ganze Antwort. Dort
    steht «Alle Rechte» als fehlendes Recht: Eine solche Regel behält nur, wer alle Rechte hat. Lass die
    Regel stattdessen ein einzelnes Feld lesen. Eine Regel auf einen Status, die in `change.kind` nur eine Art von Beleg nennt, zum
    Beispiel `invoice`, wird von den anderen nicht angehalten.
- **«Umsatz letztes Jahr» now answers for last year.** The assistant (`ledger_qa`) added up every year in the books and did not
  say so. It now reads the period in your question, in business years, and names the days it covers. If a question holds
  anything it does not know («ohne Juni», a customer), it says so and shows two questions that work, instead of leaving the
  words out. Open invoices take a day: «Offene Debitoren per 31.12.2025». Turnover is now the net sales of your income
  statement, without other income such as an extraordinary gain. A closed year keeps its turnover in the answer; before, it
  read 0.00. Open invoices in several currencies are one amount in your own currency; before, euros were added to francs
  one to one.

### Fixed

- **A cancelled invoice asks for nothing any more.** Its paper is marked «Storniert» and has no payment part to scan, and it can no
  longer be mailed. A payment on it is refused because it is cancelled; TILL used to say it was already paid. A reminder fee that
  is still open on it can be paid.
  - Auf Deutsch: **Eine stornierte Rechnung verlangt nichts mehr.** Ihr Papier trägt den Vermerk «Storniert», hat keinen
    Zahlteil zum Scannen und lässt sich nicht mehr per Mail senden. Eine Zahlung darauf lehnt TILL ab, weil die Rechnung
    storniert ist. Vorher hiess es, sie sei schon bezahlt. Eine offene Mahngebühr darauf lässt sich weiterhin bezahlen.
- **A sent quote stays as you sent it.** If an address or a text changes later, the quote your customer has keeps its words. For
  quotes sent before this version TILL has only today's data, and says so.
  - Auf Deutsch: **Eine gesendete Offerte bleibt, wie du sie gesendet hast.** Ändert sich später eine Adresse oder ein Text, behält
    die Offerte ihre Worte. Von Offerten, die du vor dieser Version gesendet hast, kennt TILL nur die heutigen Daten und sagt das.
- **The mail you preview is the mail that leaves.** Invoices and reminders now go out with your own saved subject and text, in the
  customer's language.
  - Auf Deutsch: **Die Mail aus der Vorschau ist die Mail, die hinausgeht.** Rechnungen und Mahnungen verlassen TILL mit deinem
    gespeicherten Betreff und Text, in der Sprache des Kunden.
- **Your logo appears on invoices, credit notes and quotes.** A PNG or JPEG you link to a document template is now printed above your
  address. If TILL cannot draw the file, it tells you and the document goes out without it.
  - Auf Deutsch: **Dein Logo steht auf Rechnungen, Gutschriften und Offerten.** Ein PNG oder JPEG, das du mit einer Vorlage
    verbindest, wird jetzt über deiner Adresse gedruckt. Kann TILL die Datei nicht zeichnen, sagt es dir das, und das
    Dokument geht ohne Logo hinaus.
- **The depreciation forecast of a later year.** Asked for next year only, the forecast forgot the months until then and could charge
  a short-lived asset for longer than its life. It now charges them first. The forecast of a declining asset also counts money you
  got back later.
  - Auf Deutsch: **Der Ausblick der Abschreibungen für ein späteres Jahr.** Nur für das nächste Jahr gefragt, liess der Ausblick die
    Monate bis dahin weg und schrieb eine kurzlebige Anlage länger ab, als sie lebt. Jetzt rechnet er diese Monate zuerst ein. Bei degressiven Anlagen zählt
    er auch eine spätere Rückvergütung mit.
- **A revenue account sent on an invoice, quote or order line is now refused, not dropped.** A line books on the revenue
  account of its item, on the account TILL stored for billed hours, or on the default revenue account. A script or an agent
  that sent `revenueAccountId` on a line to choose another account got no word, and the field was dropped. Now the call is
  refused and names the field, and nothing is written. To book a line on another account, give it an item with that
  account. The setting `mcp.unknown_nested_fields` decides this for every unknown field inside a line: refuse (the default),
  warn, or ignore. Two things changed for books that set it to warn or ignore: changing a draft invoice or a draft quote now
  follows the setting too (before, it always refused), and so does a call made by an approved agent proposal or an
  automation rule. Mind that with warn or ignore a mistyped `id` on a line makes the line a new one. One thing changed on
  the default too: an automation rule whose action writes a field TILL does not know, in a line or in the changes to a draft,
  is now refused, and its run fails with `unknown_field`. Before, TILL dropped the field in silence. Correct the rule's
  template.
  - Auf Deutsch: **Ein Ertragskonto auf einer Rechnungs-, Offert- oder Auftragszeile wird jetzt abgelehnt und nicht mehr
    verworfen.** Eine Zeile bucht auf das Ertragskonto ihres Artikels, auf das Konto, das TILL für verrechnete Stunden
    hinterlegt hat, oder auf das Standard-Ertragskonto. Ein Skript oder ein Agent, der mit `revenueAccountId` auf einer Zeile
    ein anderes Konto wählen wollte, erhielt keinen Hinweis, und das Feld wurde verworfen. Jetzt wird der Aufruf abgelehnt,
    das Feld wird genannt, und nichts wird geschrieben. Soll eine Zeile auf ein anderes Konto buchen, erhält sie einen Artikel
    mit diesem Konto. Die Einstellung `mcp.unknown_nested_fields` entscheidet das für jedes unbekannte Feld in einer Zeile:
    ablehnen (Standard), warnen oder übergehen. Zwei Dinge sind neu für Bücher, die sie auf warnen oder übergehen gestellt
    haben: Auch das Ändern eines Rechnungs- oder Offertentwurfs folgt jetzt der Einstellung (bisher wurde immer abgelehnt),
    ebenso ein Aufruf aus einem freigegebenen Agentenvorschlag oder einer Automationsregel. Achtung: Mit warnen oder
    übergehen wird eine Zeile mit falsch geschriebener `id` als neue Zeile angelegt. Auch mit der Standardeinstellung ist
    etwas neu: Schreibt die Aktion einer Automationsregel ein Feld, das TILL nicht kennt, in eine Zeile oder in die
    Änderungen an einem Entwurf, wird sie jetzt abgelehnt, und der Lauf schlägt mit `unknown_field` fehl. Bisher liess TILL
    das Feld stillschweigend weg. Die Vorlage der Regel ist zu korrigieren.
- **An invoice no longer changes its activity when the item was moved after the draft was written.** Under Saldosteuersatz with
  activities by account, a draft written for an item on one revenue account was issued on the item's new account, at the other
  activity's rate, without a word. Each line now keeps the account it was written with, and the issue stops and names both when
  they belong to different activities. You choose: the account of the draft or the account of today (`draftAccount` on
  `issue_invoice`). A new default revenue account counts as such a change too. A copy of an invoice, a quote or an order means the
  account its source meant. An agent cannot answer for you unless you allow it. Other books issue as before. TILL does not ask about
  drafts and orders written before this version, nor where the draft's account was archived since. Settings: `invoices.draft_account_change`, `invoices.draft_account_copy`,
  `invoices.draft_account_agent_answer`, `invoices.draft_account_default_change`.
  - Auf Deutsch: **Eine Rechnung wechselt die Tätigkeit nicht mehr, wenn der Artikel nach dem Entwurf verlegt wurde.** Bei
    Saldosteuersatz mit Tätigkeiten je Konto wurde ein Entwurf für einen Artikel auf einem Ertragskonto ohne Hinweis auf dem neuen
    Konto des Artikels ausgestellt, zum Satz der anderen Tätigkeit. Jetzt behält jede Position das Konto, mit dem sie geschrieben
    wurde. Gehören die beiden Konten zu verschiedenen Tätigkeiten, hält TILL beim Ausstellen an und nennt beide. Du wählst: das
    Konto des Entwurfs oder das heutige Konto (`draftAccount` bei `issue_invoice`). Auch ein neues Standard-Ertragskonto zählt als
    solche Änderung. Eine Kopie einer Rechnung, einer Offerte oder eines Auftrags meint das Konto ihrer Vorlage. Ein Agent kann
    nicht für dich antworten, ausser du erlaubst es. Andere Bücher stellen aus wie bisher. Bei Entwürfen und Aufträgen von vor
    dieser Version fragt TILL nicht nach, ebenso wenig, wenn das Konto des Entwurfs seither archiviert wurde. Einstellungen: `invoices.draft_account_change`, `invoices.draft_account_copy`,
    `invoices.draft_account_agent_answer`, `invoices.draft_account_default_change`.
- **Under Saldosteuersatz with several activities, a customer's Skonto now lowers the activity of its sale.** Before, every
  Skonto was booked on account 3800. If 3800 belonged to no activity, the VAT return refused. If it belonged to another activity
  than the sale, the Skonto was taxed at that activity's rate and the VAT owed was wrong. Now the Skonto is booked on the revenue
  account of the sale. If you filed a period with a customer Skonto in such a book, compare the tax per activity with what TILL
  shows now. Books with the effective method, and Saldo books with no activity recorded by account, are booked as before. If
  the method, the approval or the rate changed between the sale and the payment, TILL asks instead of booking the Skonto. You
  can choose the account with `payments.skonto_account`. After a credit note, the Skonto is shared over what is left of each
  invoice line. Where TILL asks which account a Skonto belongs to, a payment can name it with `skontoAccountId` and a reason.
  - Auf Deutsch: **Bei Saldosteuersatz mit mehreren Tätigkeiten mindert ein Kundenskonto jetzt die Tätigkeit seines Verkaufs.**
    Bisher wurde jedes Skonto auf Konto 3800 gebucht. Gehörte 3800 zu keiner Tätigkeit, verweigerte TILL die MWST-Abrechnung.
    Gehörte es zu einer anderen Tätigkeit als der Verkauf, wurde das Skonto zu deren Satz versteuert und die geschuldete MWST
    stimmte nicht. Jetzt wird das Skonto auf das Ertragskonto des Verkaufs gebucht. Hast du in einem solchen Buch eine Periode
    mit Kundenskonto eingereicht, vergleiche die Steuer je Tätigkeit mit dem, was TILL jetzt zeigt. Bücher mit effektiver Methode
    und Saldo-Bücher ohne Tätigkeit je Konto buchen wie bisher. Hat zwischen Verkauf und Zahlung die Methode, die Bewilligung
    oder der Satz gewechselt, fragt TILL nach, statt das Skonto zu buchen. Das Konto wählst du mit `payments.skonto_account`.
    Nach einer Gutschrift wird das Skonto auf das verteilt, was von jeder Rechnungszeile übrig ist. Fragt TILL, auf welches Konto
    ein Skonto gehört, kann eine Zahlung es mit `skontoAccountId` und einer Begründung nennen.
- **Turnover moved to another activity without a VAT code no longer slips past the VAT return.** Under Saldosteuersatz with several activities, an entry
  from the account of one activity to the account of another without a VAT code was booked, but the VAT return went on taxing the
  old activity. TILL now refuses such an entry and shows it with the code. If you booked one before, check that period again. `vat.activity_move_without_code` set to `accept` books it as before, and `activityMove` lets a single entry through.
  - Auf Deutsch: **Umsatz, der ohne MWST-Code in eine andere Tätigkeit umgebucht wird, geht nicht mehr an der Abrechnung vorbei.** Beim Saldosteuersatz mit
    mehreren Tätigkeiten wurde eine Umbuchung vom Konto einer Tätigkeit auf das einer anderen auch ohne MWST-Code gebucht, die
    Abrechnung besteuerte aber weiter die alte Tätigkeit. Jetzt lehnt TILL sie ab und zeigt sie dir mit Code. Hast du früher eine
    solche Buchung gemacht, prüfe die Periode nochmals. Mit `vat.activity_move_without_code` auf `accept` bucht TILL wie
    bisher, und mit `activityMove` geht eine einzelne Buchung durch.
- **A Skonto on an invoice with services from before and after a VAT rate change takes back each line's own VAT.** Before, TILL
  priced the whole Skonto at the rate of the first line. Now it is shared over the lines, and each share uses the rate its line was
  taxed with. If you would rather have such a payment refused, set `payments.skonto_rate_eras` to refuse. TILL also refuses a
  Skonto larger than what credit notes left of the invoice.
  - Auf Deutsch: **Ein Skonto auf einer Rechnung mit Leistungen vor und nach einem MWST-Satzwechsel korrigiert die MWST jeder Zeile
    zu ihrem Satz.** Bisher rechnete TILL das ganze Skonto zum Satz der ersten Zeile. Jetzt wird es auf die Zeilen verteilt, und
    jeder Teil rechnet mit dem Satz seiner Zeile. Soll TILL eine solche Zahlung lieber ablehnen, stelle
    `payments.skonto_rate_eras` auf Ablehnen. Ein Skonto, das grösser ist als der Rest nach Gutschriften, lehnt TILL jetzt ebenfalls ab.
- **A credit note after a payment with Skonto gives back what the Skonto left.** Before, a full credit note credited the whole invoice,
  although the customer had already deducted the Skonto. The discount and its VAT were given back twice, and the customer had a credit
  that was too high. Now each line is credited with what is left of it, and its billed hours can be billed again. If you credited such an invoice in full, compare the
  customer's balance and the VAT of that period. For a Skonto booked before this version, TILL asks you to credit by amount and names the
  amount. If you would rather have no credit note while a Skonto stands, set `payments.credit_after_skonto` to refuse.
  - Auf Deutsch: **Eine Gutschrift nach einer Zahlung mit Skonto gibt nur zurück, was nach dem Skonto übrig ist.** Bisher schrieb eine
    volle Gutschrift die ganze Rechnung gut, obwohl der Kunde das Skonto schon abgezogen hatte. Das Skonto und seine MWST wurden
    doppelt zurückgegeben, und das Guthaben des Kunden war zu hoch. Jetzt wird jede Position mit dem Rest gutgeschrieben, und ihre Stunden kannst du neu verrechnen. Hast du eine
    solche Rechnung ganz gutgeschrieben, vergleiche den Saldo des Kunden und die MWST dieser Periode. Bei einem Skonto von vor dieser
    Version bittet dich TILL, nach Betrag gutzuschreiben, und nennt den Betrag. Soll es keine Gutschrift geben, solange ein Skonto
    steht, stelle `payments.credit_after_skonto` auf Ablehnen.
- **Older supplier bills with a discount or a split line show their right cost.** Such a bill counted too high in project costs, the
  supplier bonus and the purchase reports. The booking was right all along. When you upgrade, TILL reads the cost of these bills
  from their booking again and notes it in the bill's history. A report you already filed stays as it is. A supplier bonus you
  drafted but have not sent always shows and sends today's figures.
  - Auf Deutsch: **Ältere Lieferantenrechnungen mit Rabatt oder aufgeteilter Zeile zeigen die richtigen Kosten.** Eine solche
    Rechnung zählte in den Projektkosten, im Lieferantenbonus und in den Einkaufsberichten zu hoch. Gebucht war sie immer richtig.
    Beim Upgrade liest TILL die Kosten dieser Rechnungen neu aus der Buchung und vermerkt das in der Historie der Rechnung. Ein
    Bericht, den du schon abgelegt hast, bleibt, wie er ist. Ein Lieferantenbonus im Entwurf rechnet immer mit den
    heutigen Zahlen.
- **A booking moved to another VAT code moves on the return too.** If you corrected a booked supplier bill from one code to
  another of the same rate (for example from «Vorsteuer Material» to «Vorsteuer Investitionen»), the return kept the amount under
  Ziffer 400 instead of showing it under 405. The VAT you owe was right, only the split between the two lines was not. Look at
  the period the correction is dated in: if you filed it, compare Ziffer 400 and 405 with what TILL shows now.
  Under Saldosteuersatz the VAT you owe could be wrong: if you moved sales with the same code from one activity to another with a
  different rate, their VAT stayed with the old activity. With the same rate the tax was right and only the turnover per activity
  was not. If you filed such a period, compare the turnover of each activity and
  the tax with what TILL shows now, and correct the return with the ESTV if they differ.
  - Auf Deutsch: **Eine Buchung mit neuem MWST-Code wechselt auch in der Abrechnung die Ziffer.** Hast du eine gebuchte
    Lieferantenrechnung von einem Code auf einen anderen mit gleichem Satz korrigiert (zum Beispiel von «Vorsteuer Material» auf
    «Vorsteuer Investitionen»), blieb der Betrag unter Ziffer 400 stehen, statt unter 405 zu erscheinen. Der geschuldete Betrag
    stimmte, nur die Aufteilung nicht. Massgebend ist die Periode, in die das Datum der Korrektur fällt: Hast du sie schon
    eingereicht, vergleiche Ziffer 400 und 405 mit dem, was TILL jetzt zeigt.
    Bei Saldosteuersätzen konnte der geschuldete Betrag falsch sein: Hast du Umsatz mit gleichem Code von einer Tätigkeit zu einer
    anderen mit anderem Satz verschoben, blieb die MWST darauf bei der alten Tätigkeit. Bei gleichem Satz stimmte die Steuer, nur
    der Umsatz je Tätigkeit nicht. Hast du eine solche Periode schon
    eingereicht, vergleiche den Umsatz je Tätigkeit und die Steuer mit dem, was TILL jetzt zeigt, und berichtige die Abrechnung
    bei der ESTV, wenn sie abweichen.
- **A recurring invoice that bills several periods ahead no longer bills one twice.** If you changed the series while its draft was
  still waiting (fewer periods ahead, an end day, a new rhythm), TILL could bill a period a second time or count one as billed that was on no
  invoice. Each draft now remembers which periods it covers. A period on a waiting draft can't be skipped beside it: discard the draft
  instead. After restoring a backup, TILL no longer drafts the last period again.
  - Auf Deutsch: **Eine Serie, die mehrere Perioden im Voraus verrechnet, stellt keine mehr doppelt in Rechnung.** Wenn du die Serie
    geändert hast, während ihr Entwurf noch wartete (weniger Perioden im Voraus, ein Enddatum, ein neuer Rhythmus), konnte TILL eine Periode
    zweimal verrechnen oder eine als verrechnet zählen, die auf keiner Rechnung stand. Jeder Entwurf merkt sich jetzt seine Perioden. Eine
    Periode auf einem wartenden Entwurf lässt sich nicht daneben überspringen: Verwirf dafür den Entwurf. Nach dem Einspielen einer
    Sicherung entwirft TILL die letzte Periode nicht noch einmal.
- **More on a recurring invoice.** A series can carry your customer's order number, and every invoice it makes shows it. Each line can
  state its service period from and to (`recurring.line_service_period`), not only the first day. And TILL can tell you some days before a
  series bills a whole year (`recurring.renewal_notice_days`), with an event your own rule can use to inform the customer. The two
  settings are off at first; the order number works through your agent and the API until its field follows.
  - Auf Deutsch: **Mehr auf einer Serienrechnung.** Eine Serie kann die Bestellnummer deines Kunden tragen, und jede ihrer Rechnungen zeigt
    sie. Jede Position kann ihren Leistungszeitraum von und bis nennen (`recurring.line_service_period`), nicht nur den ersten Tag. Und
    TILL kann dir einige Tage im Voraus sagen, dass eine Serie ein ganzes Jahr verrechnet (`recurring.renewal_notice_days`), mit einem
    Ereignis, mit dem deine eigene Regel den Kunden informieren kann. Die zwei Einstellungen sind zuerst aus. Die Bestellnummer geht
    über deinen Agenten und die API, bis ihr Feld folgt.
- **A recurring invoice can fall due at the month end.** The payment days of a series can count from the end of the month, or run to the
  end of the month they reach, as on a customer and an order. It works through your agent and the API until its field follows; every
  series you have keeps plain days. The preview of the next invoice now shows the due date of a change you planned for it, and a series
  accepts at most 365 days.
  - Auf Deutsch: **Eine Serienrechnung kann auf Monatsende fällig werden.** Die Zahlungsfrist einer Serie kann ab Monatsende zählen oder
    bis zum Ende des Monats laufen, in den sie fällt, wie bei Kunden und Aufträgen. Das geht über deinen Agenten und die API, bis das Feld
    folgt; deine bestehenden Serien zählen weiter einfache Tage. Die Vorschau der nächsten Rechnung zeigt jetzt das Fälligkeitsdatum einer
    geplanten Änderung, und eine Serie nimmt höchstens 365 Tage an.
- **A recurring invoice can send itself.** Each series that issues by itself has a new choice «Versand»: by hand, or automatically by email
  to the customer. TILL sends an invoice by itself only when it equals the last one you sent from that series, apart from its number, its
  dates and its period. The first one, and each one with another price, address or text, waits in your to-dos with the reason; send it once,
  and TILL goes on from there. It is off on every series, only a person turns it on, and an agent can only propose it. TILL needs a mail
  connection for this, which is still to come: until then the form says so and the invoices wait for you.
  - Auf Deutsch: **Eine Serienrechnung kann sich selbst versenden.** Jede Serie, die automatisch ausstellt, hat neu die Wahl «Versand»: von
    Hand oder automatisch per E-Mail an den Kunden. TILL versendet eine Rechnung nur dann selbst, wenn sie der letzten entspricht, die du aus
    dieser Serie versendet hast, abgesehen von Nummer, Daten und Periode. Die erste, und jede mit anderem Preis, anderer Adresse oder anderem
    Text, wartet mit dem Grund unter «Zu erledigen»; versende sie einmal, und TILL macht von dort weiter. Bei jeder Serie ist das zuerst
    aus, nur ein Mensch schaltet es ein, dein Agent kann es nur vorschlagen. Dafür braucht TILL eine Mailverbindung, und die folgt noch:
    Bis dahin sagt es das Formular, und die Rechnungen warten auf dich.
- **A new purchase order takes the supplier's payment terms.** If you left the field empty in the form, the order had none.
  - Auf Deutsch: **Eine neue Bestellung übernimmt die Zahlungsfrist des Lieferanten.** Wenn du das Feld im Formular leer gelassen hast,
    hatte die Bestellung keine.
- **Year-end accruals of recurring invoices keep the cost centre.** If the lines of a recurring invoice belong to cost centres,
  TILL now proposes one accrual for each, so your cost centre report is right for both years. Accruals you already made stay.
  - Auf Deutsch: **Abgrenzungen von Serienrechnungen behalten die Kostenstelle.** Gehören die Zeilen einer Serienrechnung zu
    Kostenstellen, schlägt TILL jetzt für jede eine eigene Abgrenzung vor. So stimmt die Auswertung nach Kostenstelle in beiden
    Jahren. Bereits erstellte Abgrenzungen bleiben.
- **A credit note of December lowers the year-end accrual.** If you credited part of an invoice that runs into next year, TILL
  still proposed to move the whole of its share. It now moves only what is left. And a mandate you ended without billing its
  last period no longer proposes that period.
  - Auf Deutsch: **Eine Gutschrift vom Dezember senkt die Abgrenzung am Jahresende.** War ein Teil einer Rechnung, die ins nächste
    Jahr reicht, schon gutgeschrieben, schlug TILL trotzdem den ganzen Anteil vor. Jetzt wird nur abgegrenzt, was übrig bleibt.
    Und ein Mandat, das du ohne Rechnung für die letzte Periode beendet hast, schlägt diese Periode nicht mehr vor.
- **Writing off an invoice taken over from another program, or taking a discount on it, asks how its VAT was reported.** Until now TILL gave the VAT back by
  its own method: after a change from a Saldo rate to the effective method at the start with TILL, that was more than had been
  paid. An agent or script answers with `vatReported`; the setting «MWST bei Ausbuchung oder Skonto auf übernommenen Rechnungen» holds
  one answer for all, or turns the question off. Small differences up to your own limit ask nothing.
- **An invoice taken over from another program can be credited, by an agent or script.** Until now TILL refused it, because the
  invoice was never booked in TILL. `create_credit_note` now asks how its VAT was reported before (`vatReported`), checks the answer
  against what TILL's own VAT return would give back, and takes the revenue account (`revenueAccountId`). It works in Swiss francs under agreed consideration; what it cannot credit is
  refused with the reason and the way on. The question in the dialog follows.
- **The yearly depreciation run follows your business year.** If it does not begin in January, «2026» used to charge January
  to December and booked on 31 December, in the middle of your year. The year to run is now called «2026/27», covers those
  twelve months and books on the last day. Runs you already posted stay. Where one of them holds months of the year before,
  the next yearly run says which months and how much (for an asset by units it names the asset), and you decide whether to reverse it. A quarter your closing date falls
  into is run month by month. Companies whose year is the calendar year book the same amounts as before.

## [1.0.0-beta.12] - 2026-12-25

This version repairs several figures of the year end, so install it before you close 2026 or open 2027.
If you have already booked an opening, a depreciation run or a currency valuation, read those entries
below first. Automation rules hand on less now, and rules on a schedule that stood still in a shared
book wait for your yes. The database is upgraded from generation 33 to 51; TILL saves a copy of your
book first, and an older TILL cannot open the upgraded one.

### Changed

- **The balance sheet and the trial balance read differently at the turn of the year.** Income and expense accounts now open
  each business year at zero. What earlier years brought and nobody closed yet stands on one line, «Gewinnvortrag oder
  Verlustvortrag» (`reports.open_prior_year`, `run_on` brings the old view back). After you close a year, its balance
  sheet keeps the result you signed instead of showing 0.00. A bank account below zero stands among the debts
  (`reports.overdrawn_bank`). No booking changes, only where a figure stands.
  - Auf Deutsch: **Bilanz und Saldenbilanz lesen sich am Jahreswechsel anders.** Ertrags- und Aufwandkonten beginnen jedes
    Geschäftsjahr bei null. Was frühere, noch offene Jahre brachten, steht auf einer Zeile «Gewinnvortrag oder
    Verlustvortrag». Nach dem Abschluss zeigt die Bilanz des Jahres weiterhin das Ergebnis, das du unterschrieben hast, und
    nicht 0.00. Ein überzogenes Bankkonto steht bei den Schulden. An den Buchungen ändert sich nichts.
- **The currency valuation at year end can show another amount.** TILL now values only what the book proves: open invoices
  and bills, foreign money on bank accounts, loans. Paid bills, stock, machines and VAT stay out. Where the open items and the
  account do not agree, TILL names the account and leaves it out until you decide (in the step «Fremdwährungen»). Runs
  already booked stay. Look at the step before you close the year if you have foreign currency.
  - Auf Deutsch: **Die Kursbewertung am Jahresende kann einen anderen Betrag zeigen.** TILL bewertet nur noch, was das Buch
    belegt: offene Rechnungen, Fremdwährung auf Bankkonten, Darlehen. Bezahlte Rechnungen, Lager, Maschinen und MWST bleiben
    draussen. Passen offene Posten und Konto nicht zusammen, nennt TILL das Konto und lässt es weg, bis du im Schritt
    «Fremdwährungen» entscheidest. Gebuchte Bewertungen bleiben.
- After the last VAT return of a year is filed, you can still book depreciation, accruals, provisions and the currency
  valuation of 31 December. Anything that touches VAT or turnover stays locked (`periods.vat_filed_lock`).
  - Auf Deutsch: Ist die letzte MWST-Abrechnung eingereicht, gehen Abschreibungen, Abgrenzungen, Rückstellungen und die
    Kursbewertung vom 31. Dezember trotzdem noch. Was MWST oder Umsatz berührt, bleibt gesperrt.
- A year closes only when nothing waits to be booked in it. TILL names what is left, for example a supplier bill or a stock
  count, and leads you there (`closing.year_open_drafts`).
  - Auf Deutsch: Ein Jahr lässt sich erst abschliessen, wenn darin nichts mehr auf eine Buchung wartet. TILL nennt, was noch
    offen ist, etwa eine Lieferantenrechnung oder eine Zählung, und führt dich hin.
- **December work billed in January stays on the list of accruals.** If you let TILL propose year-end accruals for
  recurring invoices and mandates (`recurring.year_end_accrual`), the proposal for December disappeared as soon as the
  January invoice was issued, so December was missing that revenue. It now stays, at the amount the invoice bills. An accrual you already made is
  found again, also when the account or the amount has changed since; TILL then names it and offers no second one. It also names an accrual it no longer proposes and says why: its revenue is in the year
  already, or this recurring invoice will not bill it, or TILL cannot tell. A paused one is named and not proposed. A yearly
  invoice you issue late, in January for a year from December, is no longer proposed as billed in advance: TILL proposes
  the December share as revenue of the old year.
- **Year-end accruals of recurring invoices count by days when a period starts in the middle of a month.** A month from 15
  December counted as a full December; now 17 of its 31 days do. Changing the rhythm of a recurring invoice in January no
  longer changes the share of December, and periods after its end date are no longer proposed.
- **A change of the VAT method now asks from which day it counts.** Until now such a change also recalculated open periods of the
  year before, as long as no period was marked as filed: a Q4 return could move after a change in January. Once VAT is booked,
  the MWST settings now ask «Ab wann gilt das?», with the 1 January to choose, or whether the old entry was wrong, with a
  reason. The same holds for the timing and for «Nicht MWST-pflichtig». Did you already change the method without a day and is
  last year still open? Then put the old method back as a correction, and make the change again with its day.
  Scripts and agents state `methodChange` or `methodCorrection` on `vat_configure`; without either, the call is refused with
  `vat_method_change_needs_day`. `vat.undated_method_change` set to `accept` brings back the old way.
- **A booking follows the VAT method of its own day.** After a change for the 1 January, some places took the new method for last
  December too, even when the change was recorded in advance: buying an asset, the private share of a vehicle, the sale of an
  asset, the till, lines TILL fills in, the timing of a payment and the input VAT on fees in Umsatz. They now go by the day of the booking.
  The same holds for recurring invoices, retainers, and hours or expenses billed later: a company that joins the MWST on the 1 January
  bills December without VAT and January with it, on one invoice too, and one that leaves it bills the other way round. An invoice for a
  longer period with that day inside it, such as a year from July, is not written: TILL asks you to bill the two parts yourself. A series that bills several periods ahead waits
  too: set «Periods ahead» to 1 until that period is over. A bill made from
  a purchase order goes by the day of each delivery: with one before the change and one after, you get two drafts. On a day without MWST the
  VAT of the supplier is part of the cost, and the comparison with the order expects that amount. Recurring supplier bills follow too. The highest
  Saldosteuersatz for the whole turnover can still be chosen for last year after a change, and the check on services from abroad goes
  by the year you ask about. In a book without MWST, selling an asset without an invoice no longer warns about a missing VAT document.
- **After the VAT duty has ended, nothing books VAT any more.** When your company had left the MWST, an invoice with a VAT code you
  typed or that came with the item still showed and booked 8.1%, and a bill still deducted input VAT. Now TILL refuses such an
  invoice, bill, cash booking or journal entry and says which day it is about. Choose «Keine MWST»: on a purchase, the VAT of your
  supplier is then part of the cost. An invoice in February for work done in December keeps its VAT if you enter the date of the
  supply, and so does its credit note. Expense claims, reminder fees and prepayments go without VAT by themselves. The same holds for
  the time before a company joined. What is already booked stays as it is, and so do your past returns. Did you already issue such
  an invoice? Credit it and issue it again without VAT.
- **A bill with its PDF attached no longer reads as missing a receipt in the check before you file the MWST return.** The
  Journal already found that PDF. The MWST check, the Bank list, the review and «Vom Agenten gebucht» now look in the same places: on the booking,
  and on the bill, invoice, bank line, payment, claim or asset it was made from. Click the booking and the file opens there
  too. An invoice you issued in TILL is its own receipt. A booking reversed in the same period needs none, and neither does
  its reversal. Reverse it in another period, and one file on the first booking settles both. Expect fewer missing receipts
  after the update. If your company wants a file for all of these, change «Ohne Datei belegt» (`ledger.receipt_without_file`).
- **At the year end TILL compares every bank account with the bank.** Until now it compared the accounts in your company's
  currency that had a statement, or one figure you typed for 1020, and called the step done. A year that is still open can
  therefore ask for more: every account with a bank account, and 1000 to 1059 without one, needs a statement or a balance,
  unless it is empty and did not move. Your till is not asked for. Where the books do not say how much is on a
  foreign-currency account, you confirm the line yourself. A statement read before you last changed the bank
  account no longer counts by itself, and neither does a balance typed for other bank accounts: one press takes it over. A statement that runs past
  the year end counts where its opening and its lines prove the balance of the last day; where they do not, the line says so and you type
  it. In a book with several accounts, write
  account, currency and amount: `1025 EUR 1000.00`. An amount needs its decimals: `5000` used to mean 50.00 and is now
  refused. An automation can no longer set this step aside. Closed years stay as they are. «Leere Bankkonten per Jahresende»
  (`closing.empty_bank_accounts`) also lists empty accounts.
- An invoice made from a quote can bill another price than the quote. TILL names the lines: under the row you approve when an
  agent proposes the invoice, when it is issued, and on the invoice from then on. If your company wants a reason each
  time, set «Rechnungspreis weicht von der Offerte ab» (`documents.agreed_price_differs`) to ask for one.
- For programs and agents: a draft invoice made from a quote is changed with the ids of its lines. When a line comes back
  changed and without its id, TILL asks which line it is (`line_ids_needed`) and changes nothing. `create_credit_note`
  refuses a field it does not know (`unknown_field`); before, a misspelt quantity credited every unit of the line.
- **An agent or script that misnames a field inside a line now gets a refusal.** Until now an unknown field inside a line
  vanished: a purchase order sent with `unitPriceMinor` was stored at the list price. TILL now names the field with its
  place, suggests the right one and writes nothing. If your own script sends extra fields in lines, for example a sales
  order line it read from TILL, send only the fields the action takes, or set «Unbekannte Felder in einer Zeile»
  (`mcp.unknown_nested_fields`) to `warn`.
- **A price is `unitPriceMinor` and a quantity `quantityMilli` on every document line**, also on purchase orders,
  requisitions, receipts, returns, delivery notes, bills and the till. The older names (`unitPriceRappen`, `qty`,
  `qtyMilli`, `quantity`) still work. Two names on one line that disagree are refused. The answer tells an agent the common
  name (`mcp.old_field_names`).
- An amount given to a receipt as text (`"54.05"`) is refused at once and shows the right form. The refusals for an unknown
  contact role, an unknown receipt field and a missing amount name what is allowed.
- **«MWST fällig» on the Übersicht names the oldest ended period nobody marked as paid, filed or not.** One click on «Bezahlt?» in the
  card on the MWST page moves it on, for all older filed quarters at once if you want, with «Rückgängig» (an agent: `vat_mark_paid`).
  If the VAT method is put right afterwards, TILL asks only for the difference to what was marked.
  TILL does not check the payment. Beside the amount stands what was booked on the MWST accounts without a tax code, which the
  MWST-Abrechnung leaves out. `vat.due_from` sets the first period: useful when you imported older years, because it starts with
  the first booking otherwise.
- **«Reichweite», «Frei verfügbar» and «Tiefpunkt» on the Übersicht now start from the same money.** It is the booked
  balance of every bank account today, a foreign-currency account at its book value. Reichweite used the last bank
  statement before, and Tiefpunkt left foreign-currency accounts out, so both can show another figure after the update.
  Each card names the accounts when you hover over it, and «Frei verfügbar» says which part of the Kreditoren has no open
  bill. The setting «Verfügbares Geld» (`liquidity.money_at_hand`) can leave the foreign-currency accounts out.
- **Prices can change with this version: price lists for a segment now apply.** Until now such a list priced nobody,
  because TILL looked for the customer's segment in the wrong place. From this version a customer in the segment pays
  the list price on a new line of a quote, an order, an invoice or a deal that takes its price from the item. A line
  already on a draft or an issued document keeps its price, and a price you type always stands. Before your next
  invoice, ask your agent which customers and items get another price, and from which day (`price_lists_list` with
  `segmentEffects: true`; archived customers are in the list, marked). A customer in several segments pays the price of
  the first segment on the contact; the setting «Preis bei mehreren Segmenten» (`items.price.segment_order`) can take
  the lowest price instead. Two places differ:
  - A Serie keeps the price in its template. If you set «Preis einer Position mit Artikel» (`recurring.item_price`) to
    the current item price, the next run bills the list price, and a Serie that issues by itself does so without anyone
    looking first.
  - The till uses price lists only when «Preis eines Artikels am Tresen» (`pos.price_source`) says so and the sale names the
    customer.
- **Changing a quote keeps the customer's price.** When a call changed a quote and sent a line again without a price
  (`quotes_update`), the line took the item's own price, not the customer's, unless the call named the customer again.
  This happened while items had one unit only (`items.units` off). Now the customer on the quote decides, as when the quote is
  created. A price in the call still stands. The Studio names the customer itself, so mostly other programs and agents were
  affected. Quotes already stored keep their prices until a line is sent again without one. A new quantity or another
  customer also asks for the price of a calculated line again (`documents.reprice_lines`).
  If the customer's list is in another currency than the quote, a line that needs a new price is refused
  (`currency_mismatch`), as it is at creation. A line sent with its price is not, nor one sent with its id while items have
  several units. When only the customer changes, to one whose list is in another currency, the line keeps its price and
  the answer says so (`priceKept`).
- **An automation that copies personnel data out of an event now stops.** A rule may take a salary, a salary IBAN, an AHV
  number, an absence or an expense claim from its event only as the id of that record, and only into a personnel or
  expense action that needs it. Everything else fails with `personnel_sink_refused` and sends nothing. Look through your
  rules on absences, wages and expense claims after the update. The setting is `automation.personnel_flow` (default:
  `hr_actions`; `never` blocks the id too). Whoever changes a rule is its author from then on, and the rule runs with
  that person's rights (`automation.edit_keeps_author`, default: off).
  - Auf Deutsch: **Eine Automation, die Personaldaten aus einem Ereignis kopiert, hält jetzt an.** Einen Lohn, eine
    Lohn-IBAN, eine AHV-Nummer, eine Absenz oder eine Spesenabrechnung darf eine Regel nur noch als Kennung des Eintrags
    übernehmen, und nur in eine Personal- oder Spesenaktion, die sie braucht. Alles andere endet mit
    `personnel_sink_refused`, und es geht nichts hinaus. Schau nach dem Update deine Regeln zu Absenzen, Löhnen und
    Spesen durch. Wer eine Regel ändert, dem gehört sie ab dann, und sie läuft mit den Rechten dieser Person.
- **An automation no longer copies a file or an access link out of its event.** Such a rule fails with `personnel_sink_refused`
  or `template_withheld` and sends nothing. Ids, sums and states still work. Look through your rules after the update.
  What a run sent before the update is now shown to the owner only, and a run that got stuck before it is not sent again.
  Messages and entries from before the update stay where they are.
  - Auf Deutsch: **Eine Automation kopiert keine Datei und keinen Zugangslink mehr aus ihrem Ereignis.** Eine solche Regel endet
    mit `personnel_sink_refused` oder `template_withheld`, und es geht nichts hinaus. Kennungen, Beträge und Zustände gehen
    weiterhin. Schau nach dem Update deine Regeln durch.
    Was eine Ausführung vor dem Update gesendet hat, sieht nur noch die Inhaberin oder der Inhaber. Eine vor dem Update hängen gebliebene
    Ausführung wird nicht noch einmal gesendet.
    Meldungen und Einträge von vor dem Update bleiben, wo sie sind.
- «Perioden» and «Checklisten» are now one page, «Abschluss». It lists the months of a year with their open steps. A step
  can have a person and a date, booked bank lines without a receipt are a step of their own, and an accrual, a provision
  or an exchange rate you type is stored without a save button. Closing a year while an exchange rate is missing asks you to
  confirm it (`closing.year_missing_rates`, default: `warn`). Old links still lead to the right place.
  - Auf Deutsch: «Perioden» und «Checklisten» sind jetzt eine Seite, «Abschluss». Dort stehen die Monate eines Jahres mit
    ihren offenen Schritten. Ein Schritt kann eine Person und ein Datum haben, gebuchte Bankzeilen ohne Beleg sind ein
    eigener Schritt, und eine Abgrenzung, eine Rückstellung oder ein Kurs speichert sich beim Verlassen des Felds selbst.
    Fehlt am Jahresende ein Wechselkurs, fragt TILL vor dem Abschliessen nach.
- «Prüfung» shows what stands out first, each entry with its reason: no receipt, another account or VAT code than usual
  for the supplier, a round amount, the same amount twice within seven days. The rest is approved together. Two other
  views, a plain list and one entry at a time, are in the gear, and each check can be switched off in the settings.
  - Auf Deutsch: Die «Prüfung» zeigt zuerst, was auffällt, jede Buchung mit ihrem Grund: kein Beleg, ein anderes Konto
    oder ein anderer MWST-Code als sonst beim Lieferanten, ein runder Betrag, derselbe Betrag zweimal innert sieben
    Tagen. Den Rest gibst du zusammen frei. Eine einfache Liste und eine Ansicht Buchung für Buchung findest du im
    Zahnrad, und jede Kontrolle lässt sich in den Einstellungen ausschalten.
- You can arrange the page «Umsatz» yourself: choose the charts, what they count and where they stand. A click on a figure
  opens the bookings behind it. Your arrangement is stored per person and book.
  - Auf Deutsch: Die Seite «Umsatz» richtest du selbst ein: welche Grafiken dort stehen, was sie zählen und wo sie stehen.
    Ein Klick auf eine Zahl öffnet die Buchungen dahinter. Die Anordnung gilt für dich und dieses Buch.
- Correcting the useful life of an asset you took over from another system can now ask since when it has been in use.
  TILL used to guess that month. Without «Abschreibungsbeginn» the correction is refused (`life_start_required`).
  - Auf Deutsch: Korrigierst du die Nutzungsdauer einer Anlage, die du aus einem anderen System übernommen hast, fragt
    TILL unter Umständen, seit wann sie in Betrieb ist. Bisher hat TILL diesen Monat geraten. Ohne «Abschreibungsbeginn»
    wird die Korrektur abgelehnt.
- «Anlagen» is one page now, in the menu under Buchhaltung. «Abschreiben» turns the list of your assets into the run: you see
  the amount of each asset before anything is booked, and you can leave single assets out. Units you typed stay there
  until the run is booked. The menu place is a setting (`assets.menu_place`), and so is the booking text
  (`assets.run_text`). Old links still work.
  - Auf Deutsch: «Anlagen» ist jetzt eine Seite, im Menü unter Buchhaltung. Mit «Abschreiben» wird die Liste zum
    Abschreibungslauf: Du siehst den Betrag jeder Anlage, bevor etwas gebucht ist, und kannst einzelne weglassen.
    Eingetippte Mengen bleiben stehen, bis der Lauf gebucht ist. Den Platz im Menü und den Buchungstext stellst
    du ein. Alte Links gehen weiterhin.
- The menu, the favourites and the search leave out the pages a person may not open. If you prefer to see them with a
  padlock, set «Seiten, die jemand nicht öffnen darf» (`access.menu_by_role`, default: `hide`). Nobody gains or loses a
  right through it.
  - Auf Deutsch: Menü, Favoriten und Suche lassen Seiten weg, die jemand nicht öffnen darf. Willst du sie lieber mit einem
    Schloss sehen, stell das unter «Seiten, die jemand nicht öffnen darf» um. An den Rechten ändert sich nichts.
- An agent can restore a backup into a new book, once a person allows it (`access.agent_restore`, default: `off`). The new
  book takes roles, rights and settings from the original as they stand now. The document start numbers, the bank account per
  currency and the inventory account come from the backup, with its bookings. Nothing runs in it by itself. For any
  book you can also stop everything that runs by itself with one setting (`automation.scheduler`, default: `on`).
  - Auf Deutsch: Ein Agent kann ein Backup in ein neues Buch wiederherstellen, sobald eine Person das erlaubt (Standard:
    aus). Rollen, Rechte und Einstellungen kommen aus dem Original, wie sie jetzt gelten. Die Startnummern der Belege, das Bankkonto
    je Währung und das Lagerkonto kommen mit den Buchungen aus dem Backup. Im neuen Buch läuft nichts von selbst. Auch in jedem anderen Buch kannst du mit «TILL arbeitet in diesem Buch von selbst» alles anhalten, was von
    allein läuft.
- «Journal» is new. It opens with the current month as a day book, newest first, and each entry opens below its row with its
  receipt. You can search, filter by a column and have equal entries put together in one row. An expense without a receipt
  is marked (`ledger.receipt_expected`, default: `purchases`). Everybody arranges the page for themselves, and the company can
  set what people see until they do.
  - Auf Deutsch: Das «Journal» ist neu. Es öffnet mit dem laufenden Monat als Tagesbuch, das Neueste zuerst, und eine Buchung
    öffnet sich unter ihrer Zeile, mit dem Beleg. Du kannst suchen, nach einer Spalte filtern und gleiche Buchungen zu
    einer Zeile zusammenfassen. Ein Aufwand ohne Beleg ist gekennzeichnet. Jeder richtet die Seite für sich ein, und die
    Firma kann vorgeben, was man bis dahin sieht.
- Click the unit price on a quote, an order or an invoice to see how it came about: each step in words, and the prices that
  did not count with the reason. It works from the prices stored today and says so when the line has another price. Your agent asks the same with `price_explain`.
  - Auf Deutsch: Klick auf den Stückpreis in einer Offerte, einem Auftrag oder einer Rechnung, und du siehst, wie er zustande
    kam: jeder Schritt in Worten, dazu die Preise, die nicht zählten, mit dem Grund. Gerechnet wird mit den
    Preisen, die heute hinterlegt sind. Hat die Position einen anderen Preis, steht das dabei.
- If several companies run on one server, an admin can let someone read along for the whole installation: the people, the
  companies, the sign-in, the operation or the roles (`instance_role_define`, `instance_role_assign`). Such a role changes
  nothing and opens no company's books. Only a person can hand it out. There is no page for it in the Studio yet.
  - Auf Deutsch: Laufen mehrere Firmen auf einem Server, kann ein Admin jemanden für die ganze Installation mitlesen lassen:
    die Personen, die Firmen, die Anmeldung, den Betrieb oder die Rollen. So eine Rolle ändert nichts und öffnet kein Buch
    einer Firma. Vergeben kann sie nur eine Person. Im Studio gibt es dafür noch keine Seite.
- A payment opens right below its row and names the account it went to.
  - Auf Deutsch: Eine Zahlung öffnet sich direkt unter ihrer Zeile und nennt ihr Konto.
- Invoices and credit notes have a new printed sheet. What you have already issued keeps the PDF it went out with. Every
  document prints units as words now («2 Std» instead of «2 hour»), so if you send an older order confirmation again, TILL
  files a second version of it.
  - Auf Deutsch: Rechnungen und Gutschriften haben ein neues Blatt. Was du schon ausgestellt hast, behält sein PDF. Auf
    allen Belegen stehen Einheiten jetzt als Wort («2 Std» statt «2 hour»). Schickst du eine ältere Auftragsbestätigung
    nochmals, legt TILL davon eine zweite Fassung ab.
- An invoice that charges another price than its quote tells you so when you issue it and names the lines. If you want a
  reason first, set `documents.agreed_price_differs` to `reason` (default: `warn`). An order written as a document, like a
  quote, follows the same setting. An invoice from a sales order always asks for a reason, as before.
  - Auf Deutsch: Weicht der Preis einer Rechnung von der Offerte ab, sagt es TILL beim Ausstellen und nennt die Positionen.
    Willst du zuerst einen Grund, stellst du «Rechnungspreis weicht von der Offerte ab» auf «Grund verlangen». Für einen
    Auftrag, der wie eine Offerte als Beleg geschrieben ist, gilt dieselbe Einstellung. Eine Rechnung von der Seite Aufträge
    fragt wie bisher immer nach dem Grund.
- Change the quantity, unit, date, currency or customer of a draft, and every price that came from the price list is looked
  up again. A price you typed stays. To keep the first price, set `documents.reprice_lines` to `keep` (default:
  `on_change`).
  - Auf Deutsch: Änderst du auf einem Entwurf Menge, Einheit, Datum, Währung oder Kunde, holt TILL jeden Preis neu, der aus
    der Preisliste kam. Ein eingetippter Preis bleibt. Wer den ersten Preis behalten will, stellt «Berechneter Preis einer
    Position» auf `keep`.
- The main unit of an item cannot change while stock, movements or open documents count in it. The refusal names what
  holds it.

### Fixed

- **A recurring supplier bill the agent sets up now waits for your yes.** The same holds when it resumes a paused one, or merges
  a supplier that has one. Until now such a series could post bills on its own although nobody had agreed. A series the agent
  set up earlier without asking only makes drafts, until you approve it or pause and resume it yourself.
  - Auf Deutsch: **Eine wiederkehrende Lieferantenrechnung, die der Agent einrichtet, wartet jetzt auf dein Ja.** Das gilt auch,
    wenn er eine pausierte wieder startet oder einen Lieferanten mit einer solchen Serie zusammenführt. Bisher konnte so eine
    Serie von selbst buchen, obwohl niemand zugestimmt hatte. Eine Serie, die der Agent früher ohne Nachfrage eingerichtet hat,
    macht nur noch Entwürfe, bis du sie genehmigst oder selbst pausierst und wieder startest.
- **An anonymised contact stays anonymised.** Until now you could still write an invoice, a task or a new address for a contact whose
  data you had deleted, and fill the person in again by accident. TILL now refuses that and says why, also for a copy, an order or a
  deal of that contact. Existing papers, payments and credit notes work as before, and open orders can be ended.
  If a recurring invoice still runs for such a contact, Pendenzen tells you to end the series, and all other recurring invoices go out.
  Scripts and agents get `contact_erased`.
- **Anonymising a contact now says where the name still stands.** The name also goes out of the titles, references and notes of the
  person's own agreements, projects, deals and orders. Where it stays, in your books or in a note about somebody else, the answer
  names the place. And a purchase order that no longer goes to a customer loses the address you typed for them; until now the paper
  would still have sent the goods there.
  - Auf Deutsch: **Beim Anonymisieren sagt TILL jetzt, wo der Name noch steht.** Der Name verschwindet auch aus Titeln, Referenzen und
    Notizen der eigenen Vereinbarungen, Projekte, Deals und Aufträge dieser Person. Wo er bleibt, in deinen Büchern oder in einer Notiz
    über jemand anderen, nennt die Antwort die Stelle. Und eine Bestellung, die nicht mehr an einen Kunden geht, verliert die Adresse,
    die du für ihn eingetippt hast. Bisher hätte das Papier die Ware trotzdem dorthin geschickt.
- **An address sent as one line of text no longer empties the stored one.** A script or an agent that changed a contact with
  `address` as text instead of its fields was told ok, and the contact lost its address. Such a call is now refused and
  names the field, for every command that takes a group of fields inside another, and nothing is changed. The pages of TILL
  never sent such a text. The same now holds for a contact's roles and segments and for the lines of a quote: sent as something
  that is no list, they replaced or emptied what was stored. If agents or scripts change your contacts, look for customers and
  suppliers without an address, or with single letters as roles or segments, and for draft
  quotes without lines.
- **Items you follow by lot or serial number can be delivered from an order.** The delivery note used to refuse them. You now pick the lot
  or the serial number in the dialog, and the slip prints it. If you would rather have TILL take what expires first, change «Charge auf dem
  Lieferschein» (`delivery_notes.lot_pick`).
- **An order line named twice on one delivery note could ship more than was ordered.** Each line was checked by itself, so an order for ten
  could send out twenty. TILL now checks the sum.
- **The delivery date typed on a draft delivery note is kept.** It was dropped, and the invoice then stated the day the note was issued.
  That day decides the VAT rate.
- **Title, reference, headings and texts of a quote reach the order and its invoice.** Orders you already have stay as they are. To leave
  the texts out as before, change «Texte der Offerte im Auftrag» (`sales_orders.quote_texts`).
- **A credit note on an order's invoice can say what became of the goods.** Pick whether the order stays billed, is billed again or the goods
  came back. Until now, goods that came back could be billed or accrued a second time.
- **Smaller repairs around orders.** A company that allows negative stock can deliver below zero. When you take back a direct delivery, the goods are
  on backorder again. Long slips run on to a second page. If somebody else changed the order you are editing, TILL tells you
  before you overwrite it. An order for an archived customer and a delivery dated more than 92 days back now carry a note.
- **A Serie that someone changes while TILL is billing it goes out on its new terms.** This took two programs writing in the same moment, so it was rare.
- **The stock page shows quantity and value of the same day.** After a count dated ahead, say on 31 December, the list showed the
  counted 23 pieces beside the value of 24. The value is now taken as of the day of the last movement, and the total in the
  head says which day that is. `inventory_balance_by_location` returns that day as `lastMovementDate`. The last movements say
  «Inventur», «Wareneingang» or «Lieferschein» instead of an internal id and an English code.
- Smaller repairs in the Studio: on the Bank page the balance chip no longer lies over the buttons in a narrower window, and
  the heads of the list no longer cover the page title. The three-way match and the four tabs of a contact fit their drawer. The heads
  of an invoice's lines no longer run into each other in a narrow window. A quantity on the Preise page is shown whole.
- **A stock movement takes only a real day.** `stock_move` kept any text as its date, and a movement is never changed. It refuses such a text now (`invalid_input`, `movedAt`), as `inventory_move` does, and neither takes a day like 30 February. A book that already holds one shows its values as before.
- **Receipts, supplier returns, landed costs and migration plans take only a real day too**, and name their own field when it is none. A document an older book holds on a day like 30 February can still be reversed, on that same day. A repeated call gets its first answer, and an open count frozen on such a day books on the last real day before it.
- A payment in euros on a euro account now matches its bank line, whatever the exchange rate. Before, a EUR 100 bill
  paid from a EUR account in a CHF book was refused as `amount_mismatch` unless the rate was exactly 1, and the euro
  balance stayed at zero. You can tick one or several euro invoices or bills for one line. The bank page and the euro
  forecast now show the euros on the account, the Journal keeps the francs, and TILL also offers a euro payment you
  recorded before the statement came. No booking is changed. Found and repaired by Andrej Lazić
  ([#45](https://github.com/tillbooks/tillbooks/pull/45)).
- **A project made from an accepted quote now counts the options the customer picked.** Its budget and its fixed fee left
  them out, so the invoice for a fixed fee could be too low. Only an agent or a script makes such a project
  (`project_from_quote`), and only when «Projekte aus Offerten» (`projects.from_quote`) is on. TILL does not change projects
  you already have. To find them, take each project that has a `sourceQuoteId` (`project_list`) and compare its budget and
  its fee with the net the customer accepted, without MWST: `figures.accepted.totalMinor` in `quotes_get`. The accepted amount on
  the quote's page includes MWST, so do not compare with that one. If options were picked and the project shows less, set the budget and, with
  a fixed fee, the fee to that net. Reopen a closed project first. If the fee was billed already, bill it once more: the new
  invoice is for the difference.
  - Auf Deutsch: Ein Projekt aus einer angenommenen Offerte zählt jetzt auch die Optionen, die der Kunde gewählt hat. Budget und
    Pauschale liessen sie bisher weg, die Rechnung über die Pauschale konnte also zu tief sein. Bestehende Projekte ändert TILL
    nicht. Vergleiche Projekte, die ein Agent aus einer Offerte mit gewählten Optionen gemacht hat, mit dem Nettobetrag, den der
    Kunde angenommen hat, ohne MWST (`figures.accepted.totalMinor` in `quotes_get`). Der angenommene Betrag auf der Seite der Offerte
    enthält die MWST, nimm nicht ihn. Zeigt das Projekt weniger, setze das Budget und bei einer Pauschale auch diese auf den
    Nettobetrag. Ein abgeschlossenes Projekt öffnest du zuerst wieder. War die Pauschale schon verrechnet, verrechne sie noch einmal:
    Die neue Rechnung lautet auf die Differenz.
- With the Saldosteuersatz, TILL no longer turns MWST you still owe into income. When a half-year was settled, a debt on
  2200 from your opening balances was booked to 3809 as if it were earned, and a payment to the ESTV booked on 2200 as a cost.
  Both now go to 2201. Did you settle a half-year with such a debt? Take the settlement back and book it again.
  If that year is closed already, book the amount from 3809 to 2201 in the new year.
- An opening from a balance list that still carries income and expenses no longer lands in the new year. Dated on the first
  day of the business year, it made last year's result the profit of the new one. TILL now refuses it. As the
  opening date, choose the day the list is for: 31 December, or the day you switch in mid-year. Did you open a year
  that way? Take the opening back with a Storno of the same date and book it again.
- **Goods without a cost are counted as they are in stock.** With the weighted average, an item received without a cost still
  counted what had been sold: 100 received and 60 issued said 100 without a cost, now it says 40. No amount changes.
- Old write-downs you confirm for the new version: if two lots of the same size change places after you looked, TILL asks
  you to look again instead of booking another amount than it showed.
- **Degressive depreciation in a business year that does not start in January now charges the full yearly rate.** From January on, TILL took
  the rate on the book value of 1 January instead of the one at the start of your business year. A machine over CHF 12'000 at 40 percent,
  bought at the start of a year from July to June, charged CHF 4'320 instead of CHF 4'800. A Sofortabschreibung over two years took its second share in
  January, half a year early. Bought in the last month of a year with the first month set to «Ab Folgemonat», an asset
  got no Sofortabschreibung at all; it now gets it in that next month. An asset taken over in the middle of a year with its Sofortabschreibung in the takeover took the
  share a second time; now it does not. An asset never depreciated before (taken over with nothing written off, or changed from «none») now
  gets its share. With two years allowed, the years before a takeover count. The years count from the first one the asset was depreciated in,
  whatever the first-month setting says later. A schedule or forecast that starts later than the next open month leaves out a share due
  before it. Everything else in business years from January is unchanged. Runs already booked stay
  as they are: to correct an open year, reverse its runs from the first month of that business year on (from January on if the asset was
  bought in that year), the latest first, and create them again. Do this before the next run for an asset whose second share was booked in
  January, or that got none. If that year is closed already, change the method of such an asset to degressive, with a rate, from the next year on
  (the setting «Methode oder Nutzungsdauer später ändern» has to be on).
- **A migration plan opens the books on its own cutover date.** It opened them on the first day of the business year, whatever
  the plan said, so a list of 31 December made last year's result the profit of the new year. Taking a plan back now happens
  on the day of the opening too. A month you locked can be opened first. A day whose VAT
  return is filed is taken back today, as long as today lies in the same business year; otherwise, and in a closed year, the opening
  stays, and you correct it with a booking of its own. An opening approved before the update is approved once more, and one that
  was taken back can be committed again.
- **A cash book file sent twice is no longer booked twice.** A row that already stands in the Kasse is left out and listed.
  If you want such rows booked, set «Zeilen, die schon im Kassenbuch stehen» (`cash.import_duplicates`).
- **The Kassenbuch says when a date lies in the future, and when cash goes straight onto 1100 or 2000**, which settles no
  invoice. Both are booked with a warning; `cash.future_entry` and `cash.control_accounts` can refuse them. The setting
  «Warenbezug privat» is gone: it never did anything.
- **Things that were left out without a word are now named:** travel that an invoice from hours does not bill, hours and
  expenses still to bill when you close a project, expense claims nobody decided when you close a month, and a
  receipt another person already claimed (shown to whoever approves).
- **Two entries of one person at the same time are named**, when you save the second one and again before you bill the hours,
  with the minutes that stand twice, also when the other entry is on an invoice already. They are still saved and billed as
  they are. A company that never chose gets this too. «Überschneidende Einträge» (`time.overlap`) can refuse them or say
  nothing; refusing now also looks across midnight.
- An asset with the serial number and maker of another one names that one when you save it (`assets.same_serial`).
- For programs and agents: `project_get` lists every change of a project's budget (`budgetChanges`), and an expense category
  can cap a day instead of a line (`capPer: day`).
- An expense was called «verrechenbar» although nobody had marked it. An expense claim below zero, and a price cut on an
  asset you already booked, are still refused, and TILL now says what to do instead.
- **The first or last MWST return of a company can be exported.** A period that is no whole quarter, half-year, month or year is
  refused until the caller says the ESTV agreed to it (`periodDeviationApproved`, for agents and the REST door; the page does not ask yet).
- **A Jahresabstimmung is no longer written with the whole figures of the year.** It declares only the differences, which TILL
  does not work out yet, so `vat_export_ech0217` refuses it and says what to do. A Korrekturabrechnung works as before.
- **A MWST code is not booked before its start day** («MWST-Code vor seinem Starttag», `vat.code_start_day`; `off` books it as
  before). A credit, a Skonto or another correction keeps the code of what it corrects. An archived code can no longer be proposed by an account, and archiving one names the accounts that still propose it.
- For programs and agents: a supplier bill without any input tax answers `vorsteuerReason: no_input_tax`. It said `saldo_method`
  before, also in a book on the effektive Methode. A bill with one deducted line now answers `vorsteuerDeductible: true`.
- **The same automation rule saved twice acted twice, so an invoice could go out twice.** TILL now refuses to save or switch
  on a rule that is there already and names it. Two that already stand in your book act once per occasion (once a day, week
  or month for a rule on a schedule), and the Verlauf says so at the other one. Such a pair may still act a second time in
  the week or month of the update, so archive the one you do not need. If both should act, set «Dieselbe Regel zweimal»
  (`automation.same_rule`) to allow it.
- **Automation rules on a schedule stopped as soon as a second person joined the book, without a word.** They run again,
  also in a second company and on a shared installation. **In a book where rules of yours stood still, the update keeps
  them still until you say so:** «Regeln nach Zeitplan laufen von selbst» (`automations.scheduler_role`) is then off, and
  the page «Automatisierungen» says so with the way to the setting. Look at your rules first and switch off what should
  not run any more. Once the setting is on, a daily, weekly or monthly rule runs once. A rule for due tasks, project
  budgets or ending warranties runs once for **each** case that is open, so it can send or book many times at once. Each
  rule still acts only with the rights of the person who wrote it. With the setting off you start them with the button, or
  your agent does within its rights and your approval settings. The two built-in rules that open the checklists for the month
  and the VAT period only make a checklist, so they start again by themselves.
  If the setting is on and TILL is refused all the same, the page and the Pendenzen now say so.
- A company restored from a backup handed out numbers again that the original had used since the backup, so two
  customers could get the same invoice number and the same QR reference. The restore now names those numbers. When the
  original is on another computer it cannot know them, so it says the day of the backup and the next invoice number.
  The new setting «Nummern nach dem Wiederherstellen» (`documents.restore_numbers`, default: go on as in the backup)
  lets the restored company go on behind the last number of the original instead. Purchase orders and supplier returns
  are named but cannot go on behind it yet.
- «Bearbeiten» on a draft quote opened the form behind the quote. It opens in front now. If you empty the customer or the
  date a quote is valid until and save, it is really taken off; before, the old one stayed and nothing told you. Without a
  customer, a price from the customer's price list becomes the item's own price, if the item has one in the currency of the
  quote and the setting `documents.reprice_lines` does not keep prices. The save says so when a price moved. Two more faults of
  the same form are gone: after a failed load it could save an empty quote over the real one, and a double click on
  «Speichern» could bring the old price back.
  - Auf Deutsch: «Bearbeiten» öffnete bei einem Offertentwurf das Formular hinter der Offerte. Jetzt liegt es davor. Leerst
    du die Kundin oder «Gültig bis» und speicherst, ist die Angabe wirklich weg; bisher blieb die alte stehen, ohne Hinweis.
    Ohne Kundin gilt statt des Preises aus ihrer Preisliste der Preis des Artikels, sofern er einen in der Währung der
    Offerte hat und die Einstellung `documents.reprice_lines` die Preise nicht festhält. Ändert sich beim Speichern ein
    Preis, steht es da. Zwei weitere Fehler im selben Formular sind behoben: Nach einem misslungenen Laden konnte es
    eine leere Offerte über die echte speichern, und ein Doppelklick auf «Speichern» konnte den alten Preis zurückbringen.
- Restoring a backup was too trusting. A backup file changed by someone else could write into tables that belong to no
  company, and an automation could reach beyond its own company. Both are refused now. A rule that founded a group or
  saved a mapping template for every company is refused (`acts_beyond_company`); do that step by hand.
  - Auf Deutsch: Beim Wiederherstellen war TILL zu gutgläubig. Eine von fremder Hand geänderte Backup-Datei konnte in
    Tabellen schreiben, die keiner Firma gehören, und eine Automation konnte über ihre eigene Firma hinaus wirken. Beides
    lehnt TILL jetzt ab. Eine Regel, die einen Konzern gründet oder eine Zuordnungsvorlage für alle Firmen speichert, wird abgelehnt
    (`acts_beyond_company`); mach diesen Schritt von Hand.
- A report you filed as an accounting record was stored but not protected: its file did not know the report, had no date and
  could be deleted before the ten years were over. New runs are locked, and when you open a book with this version TILL does the
  same once for the reports you filed earlier. If a report cannot be kept, the run is refused (`report_not_retained`).
  - Auf Deutsch: Ein Bericht, den du als Geschäftsunterlage abgelegt hast, war gespeichert, aber nicht geschützt: Die Datei
    kannte den Bericht nicht, hatte kein Datum und liess sich vor Ablauf der zehn Jahre löschen. Neue Berichte sind jetzt
    gesperrt, und beim ersten Öffnen eines Buchs holt TILL das für die früher abgelegten nach. Lässt sich ein Bericht nicht
    aufbewahren, wird er abgelehnt.
- After a restore you connect the mail folder again yourself. The restored account then recognises its messages, and those
  that have not arrived in the folder yet keep their drafts (`mail.letters_not_arrived`, default: `keep`).
  - Auf Deutsch: Nach dem Wiederherstellen verbindest du den Mail-Ordner selbst wieder. Das Konto erkennt dann seine
    Nachrichten, und solche, die im Ordner noch fehlen, behalten ihre Entwürfe.
- **Saving an asset category with an immediate write-off switched it to straight line.** The form showed
  «Sofortabschreibung» as linear and stored it that way, even when you had only changed the name. A new asset in such a
  category started as linear too. The forms now show what is stored and send only what you changed. If you use the immediate
  write-off, check the method of those categories and of the assets you added to them before the next depreciation run.
  TILL does not change it back for you.
  - Auf Deutsch: **Wer eine Anlagekategorie mit Sofortabschreibung speicherte, stellte sie damit auf linear um.** Das
    Formular zeigte die Sofortabschreibung als linear und speicherte sie auch so, selbst wenn nur der Name geändert war.
    Auch eine neue Anlage in so einer Kategorie begann als linear. Jetzt zeigen die Formulare, was gespeichert ist, und
    schicken nur deine Änderungen. Nutzt du die Sofortabschreibung, prüfe vor dem nächsten Abschreibungslauf die Methode
    dieser Kategorien und der Anlagen, die du dort erfasst hast. TILL stellt sie nicht von selbst zurück.
- The depreciation preview, the schedule, the forecast and the run now work out the same amount, also after a corrected
  life, a changed total of units or a split. A draft run whose terms changed since is refused and has to be prepared again.
  Runs you have posted stay as they are.
  - Auf Deutsch: Vorschau, Plan, Prognose und Abschreibungslauf rechnen jetzt denselben Betrag, auch nach einer
    korrigierten Nutzungsdauer, einer neuen Gesamtmenge oder einer Aufteilung. Ein Entwurf, dessen Grundlage sich
    inzwischen geändert hat, wird abgelehnt; bereite ihn neu vor. Gebuchte Läufe bleiben, wie sie sind.
- An agent could read the names of customers who paid through a settlement in three places where they should be hidden: in
  the bookings behind an Insights chart, in an account statement a person had filed, and in a note on such a booking shown in
  «Prüfung». All three are closed.
  - Auf Deutsch: Ein Agent konnte die Namen von Kunden, die über eine Abrechnung bezahlt haben, an drei Stellen lesen, an
    denen sie verborgen sein sollten: in den Buchungen hinter einer Insights-Grafik, in einem abgelegten Kontoblatt und in
    der Notiz zu so einer Buchung in der «Prüfung». Alle drei sind geschlossen.
- A backup of a company in which somebody is named for a closing step can be restored on another computer again, and such a
  company can be copied into an environment. A person who does not exist on that computer is left out: the step keeps its date
  and has nobody, and TILL tells you how many steps that is. Backups you made before work too.
  - Auf Deutsch: Das Backup einer Firma, in der jemand für einen Abschluss-Schritt eingetragen ist, lässt sich wieder auf
    einem anderen Computer wiederherstellen, und so eine Firma lässt sich in eine Umgebung kopieren. Gibt es die Person
    dort nicht, bleibt der Schritt mit seinem Datum stehen, aber ohne Person, und TILL nennt dir die Anzahl. Das gilt auch
    für Backups, die du schon gemacht hast.
- A salary, a salary IBAN, an AHV number or an absence in an agent's proposal is shown only to people who may read it
  (`access.agent_record_scope`, default: `by_right`). Everyone else sees that the proposal exists, without its text.
  - Auf Deutsch: Einen Lohn, eine Lohn-IBAN, eine AHV-Nummer oder eine Absenz im Vorschlag eines Agenten sieht nur noch,
    wer das Recht dazu hat. Alle anderen sehen, dass es den Vorschlag gibt, aber keinen Text.
- At the till, repeating a sale, a cash movement or a count after a lost answer no longer books it twice. Emailing a
  receipt now needs the right to send.
  - Auf Deutsch: Wiederholst du in der Kasse einen Verkauf, eine Bewegung oder eine Zählung, weil die Antwort
    ausgeblieben ist, wird sie nicht mehr doppelt gebucht. Eine Quittung mailen darf nur, wer das Recht zum Senden hat.
- A group that is switched off can be switched on in the Studio.
  - Auf Deutsch: Ein ausgeschalteter Konzern lässt sich im Studio einschalten.
- The till no longer takes an item's price in another currency for francs, or the price of a box for one piece. A
  foreign price is refused or converted at the day's rate, as «Artikelpreis in fremder Währung» (`pos.currency`,
  default: refuse) says. While «Mehrere Einheiten pro Artikel» (`items.units`) is on, a price per box is divided down to
  the piece, and refused when it does not come out to a whole Rappen. You can always type the price on the line.
- **A set could be invoiced at the wrong VAT rate when a part in it is priced per box.** A set carries one rate when the
  parts at that rate make up at least 70 % of it. TILL counted the price of a whole box as the price of one piece in that
  test. With honey at 114.00 per box of 12 (2.6 %) and a wine at 30.00 (8.1 %), a set at 39.50 went out at 2.6 %: 1.03 of
  VAT instead of 3.20. The test now uses the price per piece.
  - Who this can concern: you are registered for VAT, «Mehrere Einheiten pro Artikel» (`items.units`) is or was on, and
    you sold a set of parts with different rates, one of them priced per box or pallet. The error could go either way.
  - After the update, a waiting draft or a Serie with such a set may stop when it is issued, with
    `set_vat_not_predominant`. Nothing is booked and no number is used. Give the set, and its line on the draft or in the
    Serie, the VAT code of the part that makes up at least 70 %, then issue again. If no rate reaches 70 %, TILL says
    `set_mixed_vat`: bill the parts separately.
  - To look for issued invoices with a wrong rate, run the check **before you correct any item**. The old invoices do not
    say which unit a price was for, so once you have changed the item, the check often answers «not clear» and may not
    see a wrong invoice any more. It comes with the source code, not with the npm package. In a checkout: `npm install`,
    `npm run build`, then `node scripts/check-set-vat-basis.mjs <file>` with the book TILL has open (`~/.till/till.db`
    unless you chose another place). It changes nothing. What to do about a line it names, such as a credit note and a
    new invoice, is for you or your accountant to decide.
  - Auf Deutsch: **Ein Set konnte mit dem falschen MWST-Satz verrechnet werden, wenn ein Teil darin einen Preis pro
    Schachtel hat.** Ein Set hat einen einzigen Satz, wenn die Teile mit diesem Satz mindestens 70 % ausmachen. TILL
    zählte dabei den Preis der ganzen Schachtel als Preis eines Stücks. Mit Honig zu 114.00 pro Schachtel à 12 (2.6 %) und
    einem Wein zu 30.00 (8.1 %) ging ein Set zu 39.50 mit 2.6 % hinaus: 1.03 MWST statt 3.20. Jetzt zählt der Preis pro
    Stück. Betreffen kann es dich, wenn du MWST-pflichtig bist, «Mehrere Einheiten pro Artikel» eingeschaltet ist oder war
    und du ein Set aus Teilen mit verschiedenen Sätzen verkauft hast, eines davon mit Preis pro Schachtel oder Palette. Der
    Fehler ging in beide Richtungen. Nach dem Update kann ein wartender Entwurf oder eine Serie mit so einem Set beim
    Ausstellen anhalten (`set_vat_not_predominant`). Gebucht wird dann nichts, und es wird keine Nummer verbraucht. Gib dem
    Set und seiner Position im Entwurf oder in der Serie den MWST-Code des Teils, das mindestens 70 % ausmacht, und stelle
    neu aus. Erreicht kein Satz 70 %, meldet TILL `set_mixed_vat`: Verrechne die Teile einzeln. Ob schon ausgestellte
    Rechnungen betroffen sind, zeigt die Prüfung oben. Starte sie mit dem Buch, das TILL offen hat, und zwar
    **bevor du einen Artikel korrigierst**: Danach antwortet sie oft nur noch «nicht klar» («Not clear») oder sieht eine
    falsche Rechnung gar nicht mehr. Sie ändert nichts. Ob es eine Gutschrift und eine neue Rechnung braucht,
    entscheidest du oder dein Treuhänder.
- With «Preisänderungen prüft eine zweite Person» (`items.price.approval`) on, merging two contacts no longer changes
  what a customer pays: a merge into another segment or onto another customer's price list is refused and names the
  prices. A merge that changes no price goes through. To do a refused merge all the same, a person who may change
  settings switches the check off for it and on again. Prices on the duplicate's own list still wait for the second
  person; until then the customer pays without them, and the answer names them (`pricesWaiting`).
- Reversing a delivery in another unit puts back everything that left: two boxes of twelve bring back 24 pieces, not
  two. If you reversed such a delivery before this version, the missing pieces are not in stock yet; count the item and
  book the difference. A backorder in boxes now counts the shelf in boxes too.
- Known, as before: with «Mehrere Einheiten pro Artikel» off, TILL reads the price of an item as the price of one
  piece, also when you had set it per box. An item at 114.00 per box of 12 then sells one piece at 114.00, everywhere,
  and at 9.50 again once you switch units back on. Before you switch units off, set such an item to its price per piece
  (`update_item` with `unitPrice: null` and the new price). The VAT rate of a set follows the same number: with units off,
  that box counts as one piece at 114.00 in the 70 % test too, and the set can come out at the wrong rate.
  - Auf Deutsch: Ist «Mehrere Einheiten pro Artikel» aus, gilt der Preis pro Schachtel weiterhin als Preis eines Stücks,
    auch für den MWST-Satz eines Sets. Setze so einen Artikel auf den Preis pro Stück, bevor du die Einheiten ausschaltest.
- Known: when two programs reverse the same delivery with the same key at the same instant, one of them answers
  `status_changed` instead of the finished reversal. The stock is right, and the same call sent again answers as done.
- A credit note for an amount just under the full price could be refused, because TILL took it for returned goods. It now
  records whether a line gives back goods or only money.
  - Auf Deutsch: Eine Gutschrift über einen Betrag knapp unter dem vollen Preis konnte abgelehnt werden, weil TILL sie für
    zurückgegebene Ware hielt. Jetzt steht auf jeder Position, ob Ware zurückkommt oder nur Geld.
- Payroll: somebody whose whole wage was kept for an advance or a claim could be paid again by a second run for the same
  month. That is refused now. Such a month can also be recorded when nobody gets a transfer, and an advance deducted by
  two runs is named and never deducted a third time.
  - Auf Deutsch: Lohn: Wer seinen ganzen Lohn an einen Vorschuss oder eine Forderung gab, konnte mit einem zweiten Lauf für
    denselben Monat nochmals bezahlt werden. Das lehnt TILL jetzt ab. So ein Monat lässt sich auch erfassen, wenn niemand
    eine Überweisung bekommt. Haben zwei Läufe denselben Vorschuss abgezogen, nennt TILL sie und zieht ihn kein drittes Mal
    ab.
- If a restored mail account and a connected one could both own a folder, TILL may have picked the wrong one. You can now
  give the folder to the right account, and a message keeps its thread as long as a draft or a task hangs on it.
  - Auf Deutsch: Kamen für einen Mail-Ordner ein wiederhergestelltes und ein verbundenes Konto in Frage, konnte TILL das
    falsche wählen. Du kannst den Ordner jetzt dem richtigen Konto geben, und ein Verlauf bleibt, solange ein Entwurf oder
    eine Aufgabe daran hängt.
- On a narrow screen the Übersicht hid a gap between a bank balance and the books. It now stands below the account. The
  depreciation plan names the last month when its amount differs, and a booking on «Umsatz» without an invoice names its
  account.
  - Auf Deutsch: Auf schmalen Bildschirmen verschwieg die Übersicht eine Differenz zwischen Bank und Buchhaltung. Jetzt
    steht sie unter dem Konto. Der Abschreibungsplan nennt den letzten Monat, wenn sein Betrag abweicht, und eine Buchung
    ohne Rechnung auf der Seite «Umsatz» nennt ihr Konto.
- Hours and order quantities are billed once. When you removed a line from a draft invoice, TILL could offer the hours
  or the order quantity of another line again, although the invoice still billed them. TILL no longer guesses which line
  is which: an agent that changes such a draft sends the line ids, and gets them in the answer if it did not.
- Freight and duty are in the stock value once. When you confirmed a landed cost voucher between two stock valuations,
  the second valuation booked its freight again, and the stock account stood too high. The same happened when an earlier
  valuation was reversed or posted late. A valuation now books the stock value less what TILL's own entries left on the
  account, and leaves entries you made by hand alone. The next valuation puts an older difference right and says what it
  is, with the voucher and the date, before you post. When you booked something on the stock account by hand, a late opening
  balance, a purchase or your own correction, the valuation asks once whether it belongs to the stock value, and the
  account is not reconciled before. `inventory.run_correction` set to `name` only names an earlier difference.
- When everything was sold, the stock valuation booked nothing: the inventory account kept the value of goods you no longer had, and the
  next goods came on top. A valuation with nothing in stock now takes the old value off, and the draft shows the amount first. A book
  that had such a valuation is put right by its next one. A first valuation with nothing in stock still books nothing: an opening balance
  on the inventory account stays there, shows as the difference, and is taken into account by the first valuation with goods.
- **Stock valuations are posted and reversed in order.** A valuation for a day before one already booked, or the reversal of one
  that a later valuation built on, left the inventory account wrong on the later day. TILL now refuses both, books nothing
  and names the valuations to reverse first, in their order. Then you value each day again, earliest first. This also holds for a
  valuation with a lower value for a month before one already valued, and for one whose own amount is 0.00. A lower value you state on its
  own is still accepted at any time, and the later day then shows the difference until you value it again. When a later month is
  locked, TILL says so first: open it to correct the earlier day, or let the next valuation book the difference. If you want it booked all the same, set «Lagerbewertung ausser der Reihe»
  (`inventory.earlier_day_run`) to `name`: the later day can then show a difference until you value it again.
- **A book with several inventory accounts gets no stock valuation for now.** This concerns you if your inventory account
  ever changed and something is booked on the old one, if freight was booked on a second inventory account, or if a valuation once
  ran on another account, also when it was reversed since. TILL cannot tell for certain which amount belongs to the stock on
  which account, and earlier versions booked wrong amounts there. The valuation, its approval and the reconciliation now stop
  with `several_stock_accounts` and name the accounts. Book the stock change by hand until a later version can value several
  accounts, planned for January 2027, and only on an account that really holds goods: a bank account that is in the list by mistake
  gets no entry. Importing opening stock into such a book waits for the same version, also when the control is waived: name
  the inventory account of a new company before anything is booked, or keep 1200. The value of the goods is still calculated, posted valuations stay as they are, and a
  book with one inventory account notices nothing.
- **Freight and duty go on your inventory account only.** A landed cost voucher took any account. One voucher on a second account was
  enough to leave the book without stock valuations. TILL now refuses it, when you enter the voucher and again when you confirm it. The
  form no longer asks for the account: it is the one in the setting "Inventory account" (`inventory.control_account`, 1200 unless you
  changed it). If a draft you still have names another account, discard it and enter it again. A confirmed voucher on another
  account can still be reversed. If a valuation or freight still stands on another account than the setting names, TILL asks you to put
  that right first.
- **The inventory account stays while something stands on it.** You could change the setting "Inventory account" at any time. If freight was
  already booked, the next voucher went on the new account, and the book got no stock valuation on either. TILL now refuses the change
  while a valuation or landed costs stand on the account, and tells you to take them back first. If only other entries stand on it, or
  valuations and landed costs that a closed year or a filed VAT return keeps, the change asks for a reason and says that the book gets no valuation for now.
  Only a person can do that, by hand under Settings: an agent, a revert and a configuration package are refused. When an agent restores a
  backup, the copy now keeps the inventory account of the backup, with its bookings.
  - Auf Deutsch: Landkosten gehen nur noch auf dein Lagerkonto. Bisher nahm ein Landkostenbeleg jedes Konto, und ein einziger Beleg auf
    einem zweiten Konto genügte, damit das Buch keine Lagerbewertung mehr bekam. TILL lehnt ihn jetzt ab, beim Erfassen und nochmals
    beim Bestätigen. Das Formular fragt nicht mehr nach dem Konto: Es ist das aus der Einstellung «Konto für den Lagerbestand»
    (`inventory.control_account`, 1200, wenn du nichts geändert hast). Nennt ein offener Entwurf ein anderes Konto, verwirf ihn und
    erfasse ihn neu. Ein bestätigter Beleg auf einem anderen Konto lässt sich weiterhin stornieren. Steht noch eine Bewertung oder
    Fracht auf einem anderen Konto als dem aus der Einstellung, bittet dich TILL, das zuerst zu klären.
    Auch die Einstellung selbst bleibt, solange eine Bewertung oder Landkosten auf dem Konto stehen. Bisher liess sie sich jederzeit ändern, und
    das Buch bekam danach auf keinem der beiden Konten mehr eine Lagerbewertung. Stehen nur andere Buchungen darauf oder
    Bewertungen und Landkosten, die ein abgeschlossenes Jahr oder eine eingereichte MWST-Abrechnung festhält, fragt TILL nach einem Grund.
    Das kann nur ein Mensch von Hand unter «Einstellungen»: Ein Agent, ein Rückgängigmachen und ein Konfigurationspaket werden abgelehnt.
    Stellt ein Agent ein Backup wieder her, behält die Kopie jetzt das Lagerkonto des Backups, mit seinen Buchungen.
- A write-down of stock (OR 960c) is booked and stays. Before, the lower value you typed on «Lagerbewertung» changed
  the preview only and the valuation booked the full cost, and a write-down booked by an agent was booked back up by
  the next valuation. It is now a statement of its own: this item, on request at one place, of one lot or for a number of
  pieces, is worth at most this much from this day, with who, when and an optional reason. No purchase, sale, return,
  count or valuation changes it; another statement or taking it back does (`inventory_writedown_set`,
  `inventory_writedown_release`, `inventory_writedown_list`). It holds for everything on hand at a balance day, goods bought
  later included, so the valuation at the end of a financial year lists the values nobody looked at since the last one.
  A write-down booked by an earlier version left no statement, so TILL asks once, per item, before the next valuation: the
  value the item is worth at most, or at cost (`inventory_writedown_takeover`). If you wrote stock down in
  an earlier version, check your booked valuations: a value that was only typed into the preview left no trace, so
  compare them with your own list. Setting: `valuation.writedown_reason_required`.
- You can now enter the lower value where you make the valuation: «Neuer Lauf» and Lager «Bewertung» list every item in stock
  with a field for it and show what it takes off before you calculate. The question before the booking names each item
  written down and the amount. «Lagerbewertung» says that it is a preview and starts a valuation for its day with the value
  you typed there.
- A wrong stock adjustment that is taken back gives FIFO its cost layer back.
- **The valuation status says what the reconciliation says.** `inventory_valuation_status`, its alert and the figure on the stock overview
  compared with the last valuation. They showed «reconciled» while an entry waited for your word, and a difference after freight
  that was already booked. New: `next_run_rappen`, `open_entries` and the status values `entries_open` and `several_stock_accounts`, where
  `drift_rappen` is null. The inventory account setting accepts a number only as the chart stores it, without white space.
- **An inventory account stored with white space in its number is found.** Earlier versions kept the number of an imported account as it stood in
  the file, `"1210 "` for example. The stock valuation, the freight variance account and the purchase check now find it like the chart does.
  When two accounts look alike, the valuation picks none and names both: archive the one nothing was ever booked on.
- A carton never counts as a piece in purchasing. With purchase units on, 10 pieces needed from a supplier with a carton
  of 12 are ordered as 1 carton, not 10; the need, the return, the item cost, the learned price and what is on order all
  count in the main unit, and a EUR price stays in EUR. `purchasing.need_rounding` decides whether a need becomes whole
  cartons (default) or loose pieces.
- A purchase request is worth what it will order. 10 pieces from a supplier who sells per Palette of 144 now say need 10,
  order 1 Palette, 720.00, and the approval limit reads that amount. When the order would cost more than was approved, it
  is not placed: the request goes back to approval and names both amounts.
- A price that has ended, or one that starts at a quantity, now holds on every path of purchasing, not only on some.
- Several part deliveries of one order line add up to the line, in stock and on the bill drafted from them. Ten deliveries
  of a line for 142.86 were booked at 142.90.
- What is on its way no longer counts a framework agreement or a direct delivery to a customer. An agreement over 100
  silenced the reorder list and hid a shortage; now only its call-offs count. An agreement is also no longer a late or
  open delivery, an outflow in the liquidity plan, or a commitment in the purchasing reports, the supplier scorecard and
  the project costs, where it stood beside its own call-offs.
- A price nobody entered is no longer 0.00. A purchase request with an empty cost takes the price and the currency of the
  supplier, else the cost of the item. Without either it says «Preis fehlt» and always needs an approval; under
  «Anforderung ohne Preis» (`requisitions.unpriced_approval`) you can let it count as 0.00 again. A purchase order with such
  a line stays a draft until somebody enters the price. 0.00 typed by hand still means a free sample. When a request is
  ordered in parts, the parts ordered before the price was known count at their price of today, and a cancelled order
  counts nothing, unless a bill of it stands.
- A price in another currency shows on a purchase order as the order will have it. The field proposed the 500.00 of a CHF
  price in a EUR order as if they were EUR; now it proposes 527.43, and four pieces are 2'109.72, not 2'109.70. A price
  below 1.00 is stated per 10, 100 or 1000. Without a rate the field says «Preis fehlt». Orders written before keep their
  figures.
- A goods receipt you just posted no longer says it is more than the order had open, and purchasing pages show names and
  numbers instead of internal ids.
- A request in a foreign currency that the limit approved is held against the limit again on the day it is ordered.
- Bills drafted from single deliveries add up to the order line in any order, and no longer block each other.

What was written before this version is not changed. Correct by hand, where you used purchase units:

- a supplier price learned from an order in cartons: it has no unit, so enter a new price with the carton;
- an item cost learned from such an order: it is the cost of a carton, not of a piece;
- the stock after a carton was sent back: only 1 piece left the stock, for a carton of 12 it is 11 pieces too high;
- an open purchase request raised from the price of a carton: it still says that price per piece. Cancel it and raise it
  again.

Margin and costing read the item cost in whole Rappen. The exact cost of a piece (0.8333 for 10.00 a dozen) is kept beside
it and used by purchasing only.

### Added

- **More to do with a supplier's bill once it is booked.** You can correct it in one step, move its due date, let it fall due in parts, or take
  over the VAT printed on it when that is a few Rappen off. Credits can cover several accounts and VAT codes, also in euros. All of it is off
  until you switch it on, apart from the credits: look under Buchhaltung, Kreditoren in the settings.
- **The payment run can pay a tax, a deposit or a private draw that has no bill** (`creditor_payments.without_bill`). It can also hold back a
  supplier who still owes you a certificate (`creditor_payments.vendor_papers`), and it remembers the rule by which you pick bills.
- **A Skonto can have two steps, and it works on a bill with several VAT codes.** The bank's charge can be booked together with the payment
  (`payments.supplier_bank_charge`).
- **Open supplier bills as of a past day**, per supplier, with credits and money on account, tied to account 2000.
- **Before an invoice goes out, TILL can ask.** Dates that look wrong, the same invoice twice, a missing customer reference or cost centre, a price
  changed by hand: each has its own setting, and each is off at first. The dialog also shows the booking.
- **A cost centre on an invoice and on each of its lines**, booked on the revenue and carried along by copies and by a Serie.
- **Orders keep two dates apart: the one the customer asked for and the one you promise.** TILL can propose a date, deliver and invoice in one
  step, take back a single line of a delivery and print one picking list for several orders. Each is a setting and off at first.
- **Agents can agree a total quantity with a customer and call it off over time** (`sales_agreement_save`, `sales_agreement_call_off`; switch on
  `sales_orders.call_off`). They can also name an item that may stand in for another (`item_substitute_set`), which the order line then offers.
- You can choose where the MWST-Abrechnung shows credit notes, cash discounts and losses: deducted in Ziffer 200, as before,
  or on their own line, Ziffer 235 («Gutschriften, Skonti und Verluste», `vat.reductions_line`). You pay the same VAT. A
  filed period keeps the way you filed it. If your last recorded export and the setting differ, TILL does not guess: it
  asks you in «Als eingereicht markieren». Agents state the way with `reductionsLine` on `vat_mark_filed`,
  and their Vorschlag shows it.
- A supplier bill read off paper is held to its own arithmetic before it becomes a draft. Give the printed
  net, VAT and total (`printedTotals` on `create_vendor_bill`, `record_expense` and
  `update_vendor_bill_draft`, or the capture fields `net_amount` and `vat_amount`): net + VAT = total is
  checked to the Rappen, and the figures against the bill TILL computes. A misread digit is refused
  `figures_disagree` with the difference, before anything is written, instead of reaching a payment. A cash
  rounding counts when the paper prints it (`roundingMinor`, capture field `rounding_amount`) (D277).
- `inventory_valuation_booked_check` lists the stock valuations already booked that differ from what a valuation of
  their day shows now. Run it before you close the year. It changes nothing: a new valuation corrects a difference.
- `billing_link_check` lists the invoices that bill something other than the hours or order lines linked to them, so
  you can check your book. It only reads.
- Payroll has new options for net wages, all off until you switch them on: deduct open claims in the next run, stop at the
  Existenzminimum, set two claims of one person against each other, pay back what somebody overpaid, and limit advances
  to a share of the last net wage. You find them in the settings under «Net wages».
  - Auf Deutsch: Beim Lohn gibt es neue Möglichkeiten, alle ausgeschaltet, bis du sie einschaltest: offene Forderungen im
    nächsten Lauf abziehen, beim Existenzminimum aufhören, zwei Forderungen derselben Person verrechnen, zu viel Bezahltes
    zurückzahlen und Vorschüsse auf einen Teil des letzten Nettolohns begrenzen. Du findest sie in den Einstellungen unter
    «Nettolöhne».

## [1.0.0-beta.11.1] - 2026-12-25

A small release with two repairs, cut from 1.0.0-beta.11. One of them closes a security hole, so please
upgrade. No database upgrade: the schema generation stays
at 33. Nothing to switch on, and no booking is changed.

### Fixed

- A EUR invoice or supplier bill picked for a EUR bank line now settles at any exchange rate. Before, a
  EUR 100 bill paid from a EUR account in a CHF book was refused as `amount_mismatch` unless the rate was
  exactly 1, and the euro balance stayed at zero. The bank balance now tracks the EUR payment and the
  journal records its CHF value. Found and repaired by Andrej Lazić
  ([#45](https://github.com/tillbooks/tillbooks/pull/45)).

  Not in this release, coming with the next beta: ticking documents in the list for a EUR line, matching a
  EUR payment you recorded before the statement came, and the EUR liquidity forecast. Until then, pick the
  one invoice or bill in the field, or let your agent name it.
- **Security:** a QR-bill text with a long run of line breaks no longer stalls TILL. Before, a text of 60
  characters could keep the whole process busy for seconds, and a longer one until it was restarted. It
  reaches TILL through a QR code that is read in, or through `capture_extract` from a member who may manage
  files in served mode. No booking and no other data is read or changed by it. Every version from
  1.0.0-beta.1 to 1.0.0-beta.11 has the hole. Reported privately; an advisory follows.

### Changed

- `get_update_status` and `whats_new` can now say that a newer version holds a security repair (a
  read-only `security` field). This release is the first that carries one.

## [1.0.0-beta.11] - 2026-12-16

TILL can now tell you when a newer version is out, if you allow it to look. The notice sits at the foot
of the menu, never in a page header, and every number in the menu says what it counts. Shop reads are
bounded, and menus and popups in the Studio open above the page. No database upgrade: the schema
generation stays at 33.

### Added

- An opt-in update notice at the foot of the menu. On the first start it asks once whether TILL may
  look on npm for a newer version; until you say yes nothing is sent. With your yes TILL looks again
  while it runs (`releases.update_interval`: `daily` by default, `6h` or `weekly`) and shows one line
  when a version is out. A click opens the version dialog with the notes, the update command for your
  kind of install, «zuletzt geprüft» and «Jetzt suchen». A folded menu keeps a ring on the status dot;
  a phone shows a dot on the menu button. The agent reads the same answer through `get_update_status`;
  only a person's seat can force a fresh look (D276).
- Every number in the menu names what it counts on hover and focus. A folded group shows the sum of
  exactly the numbers its rows show, and a favourite's number also stands on its row in the opened group
  (`nav.favourite_count_twice`). The Übersicht tile «Bankzeilen» leads with the same figure as the menu
  (D276).
- The bank inbox header shows one icon per bank. Hover it to see when the bank was last fetched, whether
  that worked and when the next fetch runs.
- `packaging/desktop` holds the source of a desktop app for Windows and Linux. It handles the window and
  the server the way the Mac app does, and its builds attach to the GitHub release.

### Changed

- Shop reads are bounded. `shop_status` checks the store's scopes once per `shop.scope_check_interval`
  (default `daily`; a failed check again after `shop.scope_check_retry_minutes`, default 5).
  `shop_taxonomy_search` keeps answers for `shop.taxonomy.cache_days` (default 7) and caps an agent at
  `shop.taxonomy.agent_searches_per_hour` (default 30). `shop_push_preview` keeps what it read for
  `shop.preview.store_read_minutes` (default 10) and caps an agent at
  `shop.preview.agent_previews_per_hour` (default 20). Every cap counts per running TILL and per agent
  seat; a person's own reads have no cap, and a push always reads the shop afresh.

### Fixed

- On a full header row the update question and «installiert» lost their words and showed a bare
  «Ja / Nein». The notice now lives in the menu and never shows without its words.
- Menus, hints, pickers and popups in the Studio render in one overlay layer above the page, so a table,
  a panel or a scrolling area no longer cuts them off or covers them.
- A background helper the server starts (the settlement feed, a shop channel, a plugin) now starts as Node
  when TILL runs inside a desktop app, instead of opening the app a second time.

## [1.0.0-beta.10] - 2026-12-14

Payments are stricter about Swiss references and banking days: an all-zero QR reference is refused
everywhere, 1 May is a SIC closing day, and the liquidity plan drafts its payment runs by the run's own
rules. A database upgrade: the schema generation moves from 32 to 33. It stores one setting for every
book you already have, so its salary pay day stays as it was, and TILL saves a copy of the book first.

### Added

- The QR-bill builder writes every Swico S1 billing tag: the customer reference `/20/`, the VAT date
  `/31/` (one day or a period) and the import VAT `/33/`; the invoice number `/10/` only when there is
  one. A QR-bill with the amount 0.00 is accepted only as the notification SIX allows ("NICHT ZUR
  ZAHLUNG VERWENDEN" and its translations). The QR-bill on your invoices is unchanged.

### Changed

- The salary pay day of a new book also skips the days SIX SIC does not clear, such as 1 May, Good Friday
  and Christmas, and moves to the next banking day, as a supplier payment run already does (D273). A book
  you already have keeps its pay day as it was; you switch it under Lohn, «Kalender des Zahltags». The
  schema generation moves to 33.

### Fixed

- An all-zero QR reference is refused. Twenty-seven zeros have a valid check digit, so it passed every
  check, but SIX forbids it and banks reject it. Issuing a QR-bill, reading a supplier's QR-bill and the
  payment run now refuse it, and the run checks a reference stored before this version again when it
  drafts.
- SIX SIC is closed on 1 May. A CHF payment run dated 1 May moves to the next banking day, or is
  refused under `creditor_payments.non_banking_day = refuse`, as on every other closing day. The
  liquidity plan reads the same calendar, so the two can no longer disagree.
- The liquidity plan checks each bill by the payment run's own rules. Before, it could call a bill
  payable that the run then refused, and that one bill rolled back every run of the plan's draft. With
  `creditor_payments.date_per_bill = on`, the draft also passes each bill the date the plan chose.
- The open payables list, the payment run and the liquidity plan judge a bill's stated payment
  reference by one rule. A bill stated with a valid QR reference no longer looks unpayable in the list,
  and a stated RF reference with a wrong check digit is refused by name instead of being sent as free
  text.

## [1.0.0-beta.9] - 2026-12-13

The MWST-Abrechnung starts at the ESTV form, the Bank list shows its open lines in two stacks with one
receipt mark per line, and with an EBICS contract from your bank, TILL can fetch your day-end
statements over EBICS. Every
day the engine takes from the clock is now the day in your book's time zone. An invoice line without a VAT code is
judged again on the issue day, and from this version on TILL saves a copy of a book before it upgrades
the database. No database upgrade: the schema generation stays 32, as in 1.0.0-beta.8. This version
adds three empty tables when it first opens a book and changes no stored row.

### Added

- The bank connection is part of TILL (D266). With an EBICS contract from your bank, TILL fetches your
  camt.053 day-end statements, when you ask or every day at a time you set. You install nothing
  extra, because the EBICS module ships in the package. The keys are made on your computer and kept in one
  encrypted file. TILL makes the passphrase for that file and keeps it in the macOS Keychain, or in a
  file beside the keystore on other systems. It only downloads: TILL sends no payment to a bank.
  Verified on Zürcher Kantonalbank's test platform and in daily production use with one Swiss bank. Other
  Swiss banks with EBICS 3.0 follow the same SIX standard and should work; we have not tested them.
  The guide is [Connect your bank (EBICS)](site-docs/features/bank-ebics.mdx). Settings:
  `TILL_EBICS_RUNTIME=off` removes the bank connection from an install, `TILL_EBICS_KEYSTORE_UNLOCK`
  picks where the passphrase is kept (`device`, `keychain`, `file`, `env`), and
  `TILL_EBICS_KEYSTORE_PATH` moves the keystore file.
- A copy before a database upgrade. When a version of TILL opens a book that an older version wrote
  and must upgrade it, it first saves a checked copy of the book as it was, under `pre-upgrade/` in
  the backup folder, and never deletes such a copy. By default, without a copy there is no upgrade:
  the book stays as it was and TILL says why. Einstellungen show the rule as a read-only row
  ("Sicherung vor einem Upgrade"). Setting: the environment variable `TILL_PRE_UPGRADE_BACKUP`
  (`required` by default, `try` to upgrade even when the copy fails, `off`). This release has no
  database upgrade, so the first copy is taken by a later version.
- Mark a reminder letter as sent by post (D254). In Mahnwesen, or with `mark_dunning_letter_posted`,
  an issued letter gets its posting date. On a forecast for some accounts, a reminder counts once it is
  emailed or posted, and a dunned invoice's receipt counts on the account its latest sent reminder named
  (else the invoice's own).
  Settings: `liquidity.reminder_counts_when`, `liquidity.dunned_receipt_account`,
  `liquidity.unconfirmed_reminder`, `liquidity.latest_reminder_by` and
  `liquidity.plan_unknown_receipts`.
- The Datenübernahme takes over stock tracked by lot or serial number (D268). The stock opening file
  may carry a lot, a serial and an expiry date per row; missing lots and serials are created by
  default, and the stock still ties out to the opening balance to the Rappen. Settings:
  `migration.stock_tracking_from_file`, `migration.stock_missing_masters` and
  `migration.stock_lot_expiry`. The holiday carry-over of employees comes over with `payroll_master`.
- The Trust panel (Vertrauen) lists each connection you set up (a bank, a settlement source, a Shopify
  store) that this TILL has called since it started, with the host and the time (E07). The offline
  indicator says that it does not count this traffic.

### Changed

- The MWST-Abrechnung (D272). The periods sit on the left; a period opens with its state, due date,
  amount and steps, then the ESTV form. Every Ziffer with bookings is one row that opens its bookings
  below it, with a receipt mark on each. Problems show as chips only while they exist, and each one
  ends where it is fixed: «ohne Beleg» walks the bookings that miss a receipt in a docked panel,
  «Bankzeilen offen» opens Bank on the period, «Feed-Abweichungen» opens the Umsatz review, and
  «Differenz» lists the bookings behind the difference. The panel shows the whole booking beside its
  receipt, and a receipt dropped there is attached at once. The Übersicht shows one MWST line per
  period. View settings (per person): `vat.return_layout`, `vat.return_form_look`,
  `vat.return_form_labels`, `vat.return_form_rows`, `vat.return_steps` and `vat.return_receipt_open`.
- The MWST due date is read from one rule, for the checklist, `vat_periods`, the Übersicht and the
  liquidity forecast alike. Setting `vat.due_rule`: `earliest` (default, the earlier of the last day of
  the second month after the period and period end plus 60 days), `estv_calendar` or `days_60`. An
  extension of the filing date is one date field at the due date, with Rückgängig; it moves the filing
  only, the payment keeps its statutory date. Agents use `vat_due_extend` and `vat_period_checks`, and
  the MWST-Periode checklist asks an agent to draft Vorschläge for the period's open bank lines.
- The Bank list in two stacks (D271). «Zu buchen» shows «Brauchen dich» (no account and no
  proposal yet) above «Bereit» (a Vorschlag, a rule or a line TILL is sure of), each with its count and
  sum. The menu count beside Bankzeilen is the first stack, and its hover says so. One receipt mark per
  line, in its own column on Bank, Pendenzen and the Übersicht card: a paperclip with a number for the
  Belege that belong to the line, a dashed paperclip for a receipt that is missing or for one TILL found
  that fits; the hover says which. Settings (per person): `bank.list_model` (`groups`, or `tabs` for
  the list before), `bank.receipt_column` and `nav.bank_count` (`needs_you`, or `open` for all open
  lines).
- Every day the engine derives from the clock or from a stored time is the day in the book's time zone
  (D267, D269), so an invoice dated 31.12 is also taxed on 31.12. Each act reads its day once. The setting
  is `time.zone` (`Europe/Zurich` by default; `UTC` takes the UTC day for every engine day). Every answer to a
  member of a book carries its zone: the MCP `_meta` key `tillbooks/bookZone` and the REST header
  `x-till-book-zone`.
- Bank and Pendenzen fit a phone: a bank line's second row stays whole, a group head keeps its sum at
  the row's end, and a Pendenz title takes the row's free width.
- The bank channel screens name your bank, whichever it is, and a key storage TILL cannot open says so
  in words instead of offering an Unlock button that did nothing.
- An install that points `TILL_EBICS_RUNTIME` at its own EBICS module keeps working as before.

### Fixed

- An invoice drafted before the VAT registration could be issued after it with lines that carry no VAT
  code, and those lines' turnover was missing from the MWST return. When the book is VAT registered on
  the issue day, the issue now refuses with `needs_tax_code`, naming the lines; nothing is numbered or
  posted (D270). Setting `invoices.issue_without_tax_code`: `refuse` (default) or `allow`, which issues
  and warns that the line's turnover is missing from the MWST return.
- A popup, tooltip or help panel that would be cut by the window or covered by another layer now stays
  fully in view.

## [1.0.0-beta.8] - 2026-12-07

Bank and Pendenzen sort and filter through their column heads, the Übersicht groups its Vorschläge by
kind, and an opened bank line shows its booking in two rows. Einstellungen now take the menu's place and
are sorted by topic, and the menu is edited where it stands. Names and texts with an & in new camt
statements read as the bank wrote them. The new layouts are settings, and the earlier ones stay values
of them. No database upgrade: the schema stays at the generation 1.0.0-beta.7 wrote.

### Added

- Sort and filter in the column heads, first over the open bank lines on Bank and the bank lines on
  Pendenzen (D262). On Bank, the Gebucht tab, the «Tabelle» list beside the detail (`bank.docked_list`)
  and «Felder in der Zeile» (`lines.layout = fields`) keep the Filter menu. A click on a column name
  sorts it one way, a second click the other way, a third returns to the list's own order. The funnel
  beside the name opens a menu with the sort, a field for signs (`!x` without, `>100`, `a..b`,
  `12.2026`, `+` money in, `-` money out; an icon beside the heads lists them all) and the column's
  values with their counts. Filters no head covers (on Bank: Brauchen dich, Sicher, Ohne Beleg) sit
  behind one "Weitere Filter" icon, and the page title says "n von N" while a filter hides rows. On a
  phone a sort icon beside the search opens every column as a sheet. Settings: `tables.header_filter`
  (`menu`, or `off` for names only and the old Filter menu), `tables.amount_sign` (compare amounts by
  size or with the sign), `tables.amount_sort` (sort by sign, money out first, or by size),
  `tables.sort_cycle` and `tables.filter_memory`.
- The Vorschläge card on the Übersicht groups by kind: Ausgaben, Einnahmen, Auszahlungen, Belege
  zuordnen, Mahnungen, MWST-Abrechnungen and Übrige, each with its count, its sum per currency and a
  tick for the whole group (D261). Once anything is ticked the card's head shows the selection, the
  money "Freigeben (n)" would book, and "Freigeben (n)" and "Ablehnen (n)", run as on Pendenzen under
  `attention.approval_batch_mode`. Setting `overview.suggestions_layout` (`grouped`, or `flat` for one
  list). Beside the Vorschläge, the card lists a Mahnlauf ready to issue and a due MWST-Periode step in
  their groups. `list_drafted_actions` now tells for each batchable row whether approving it posts a
  booking (`posts`).

### Changed

- An opened bank line shows its booking in two rows on Bank, Pendenzen and the Übersicht card (D261):
  the booking text and the rule on top, below them Soll and Haben written out in full, then MWST and
  Betrag. Setting `lines.open_layout` (`two_rows`, or `one_row` for the line before). An agent's
  proposal for a Sammelauftrag opens with each creditor payment as its own step, its VAT inside the
  expense part.
- When a bank line's row is full, the account ("Buchen auf") gives way first, so the name and the
  booking text stay whole (`lines.cut_first`: `account`, or `text` for the earlier order). "Buchen auf"
  also takes the room no other column uses (`lines.account_room`). On a phone a row's second line keeps
  the booking text beside the account (`lines.phone_meta`: `text`, or `account`).
- Favourites in the menu stay calm under the pointer: only the row tints, one Mehr holds Nach oben, Nach
  unten, Umbenennen and Aus Favoriten entfernen, and a short hold lifts a row to drag it
  (`nav.favourite_hover`: `calm`, or `grip` for the earlier hover). They sit flush with the menu.
- Einstellungen take the menu's place in the same column, sorted by topic, with the rows in one column
  (D260). The search narrows the list and counts the hits per topic, and "Geändert" shows what differs
  from its default. Settings `settings.screen_model` (`replace`), `settings.grouping` (`topics`),
  `settings.layout` (`one_column`) and `settings.search_mode` (`filter`); the earlier layouts stay
  values.
- The menu is edited in place: a pencil in its head (`nav.edit_entry`), pages of switched-off areas
  dimmed with their switch (`nav.editor_off_areas`), "Seite hinzufügen" per group, and undo on every
  change. The topic "Menü und Bereiche" lists the book's areas beside the page list (D260).
- A Beleg suggestion on the Übersicht names its bank line and its file.

### Fixed

- A name or text written with an XML escape such as `&amp;` in a camt.053 or camt.054 statement was
  stored and shown with the escape. Newly imported statements store `H&M` as the bank wrote it, and a
  statement imported before is still recognised as a duplicate. Lines stored before keep their text, and
  old and new lines alike match a rule saved now. A Buchungsregel saved on such a name before this
  version needs saving once more from one of its lines; remove the old rule afterwards.

## [1.0.0-beta.7] - 2026-12-03

The Einrichten page, a shorter tool list for agents, a Kasse, and ten areas filled in. `till mcp` now
lists 50 everyday tools instead of every verb, and `call_tool` reaches almost all of the rest. The Kasse
keeps the cash book and books counter sales. Ten areas, from contacts and sales to purchasing,
projects and assets, gained what a comparison with the public documentation of other tools showed was
missing. The Übersicht of a new book leads to the new Einrichten page, and moving in from another system now keeps your
invoice numbers, your opening balance, your stock, your assets and your employees. **Database
upgrade:** books from 1.0.0-beta.6 are upgraded when this version first opens them, and 1.0.0-beta.6
refuses to open them afterwards. Back up before you update.

### Added

- The Einrichten page (Setup in English). One page lists what your business needs, and the Übersicht
  shows one Einrichten row with the next open step (`setup.overview_row`). Area by area: Datenübernahme, Firma, Verkauf, Bank und Zahlungen, Betrieb, Buchhaltung, Team
  und Agent, Sicherheit und Daten, Go-live. "Dein Betrieb" asks a few plain questions (what you sell,
  which currencies, whether you have staff or assets) and hides what you do not need. "Das geht"
  shows in one line what already works and what is still missing. An agent's answers wait as one
  proposal that a person confirms with one click. The goals view is a setting (`setup.hub_layout`).
  Agents read the state with `setup_status` and the `einrichten` prompt.
- Continuing number ranges. Invoices, quotes and the other documents can carry on from the number
  your old system reached (`documents.number_start.<type>`). A start number holds for the year it was
  set in, and numbers are never shared between two documents (US-A10.15).
- The opening balance as its own step, at `/opening-balance`: enter it or read it from a file, check
  the preview, then a person posts it (`preview_opening_balances`, `set_opening_balances`).
- Stock, the asset register and employees come over in the data migration. Stock arrives as its
  opening position per item and location, assets with cost and accumulated depreciation, employees
  with their master data and salary IBAN. These imports post nothing of their own; stock and assets
  must tie out to the opening balance to the Rappen, or the step refuses. The wage history and lot or
  serial tracked stock still do not come over.
- The VAT hint. When turnover nears the threshold for VAT duty, a Pendenz says so
  (`setup.vat_hint_turnover`; a Verein has its own threshold, `setup.vat_hint_turnover_verein`).

- The Kasse. One Kassenbuch per Kasse, a cash count against the expected balance, a Z report and the
  day's differences, and a year dossier. A counter sale (cash, card or TWINT) is booked as one entry
  with its revenue split by VAT rate, and a receipt can be printed again as a marked copy (email needs
  a mail relay, which TILL does not have yet). Agents use
  `cash_book`, `pos_sale_post` and the other `cash_*` and `pos_*` verbs (D243).
- Lohn as a hand-off: TILL stores your payroll provider's wage file and books its settlement, accruals
  and advances from the provider's statement. TILL computes no contributions itself (D242).
- Your setup as one file. `config_export` writes the settings, form layouts and custom fields of a
  workspace as one package (`till.config`); a person applies it to another book under Einstellungen >
  Konfiguration, after `config_diff` shows what would change. Form layouts (which groups show, which
  fields are required, what is prefilled) are their own setting per form (`forms_set`) (D227, D230).
- A shop connection for Shopify: a person connects the store with the credentials of their own app,
  previews the catalog and pushes it. The credentials are pasted on a one-time page, never into a
  call (D229).
- `explain_permission` tells an agent whether it may run a verb, and what would let it (D213).
- A changed supplier IBAN can wait for a person's confirmation before TILL pays it (setting
  `vendors.iban_change_confirm`; `confirm_creditor_iban`). New books start with the wait; a book that
  exists when it upgrades keeps paying at once until you switch it on (D237).

### Changed

- `get_api_catalog` finds tools by the German, French and Italian words of the trade (QR-Rechnung,
  Kontoauszug, relevé bancaire), with a per-call `synonyms: on | off` (default on). English results are
  unchanged.
- `till mcp` lists the `essentials` profile by default: 50 tools for a month of bookkeeping, about
  60 KB of definitions instead of about 1.2 MB. `get_api_catalog { query }` finds any other verb and
  `call_tool { name, args }` runs it under the same permissions and approval dial. `--profile full` or
  `TILL_MCP_PROFILE=full` lists all 1158 verbs as before (D213).
- Ten areas deepened from a benchmark against the public documentation of other tools: Kontakte,
  Verkauf, Offene Posten and Mahnwesen, Wiederkehrend and Mandate, Aufträge, Lieferscheine and Deals,
  Einkauf, Kreditoren and Zahlungen, Projekte and Zeit, Spesen and Personal, and Anlagen (D231 to
  D241).
- Feedback from the Studio opens a prefilled issue on GitHub; email stays available as a setting
  (D217).

### Fixed

- A EUR invoice on a company profile with a QR-IBAN could not be issued. It is now paid into the
  book's EUR account, as the QR-bill rules require (D250). Reminders and older invoices follow the
  same account (D251).
- An approved reminder or invoice proposal now goes stale when the account it would use changes, so
  it never runs against an account you did not see (D252, D255).
- CSV exports (Kassenbuch, time, claims, creditor reports and the payroll hand-off) guard cells that
  a spreadsheet would run as a formula.
- The agent setup guide (`llms-install.md`) reaches `whoami` in three calls on a fresh install:
  `list_workspaces`, then `create_demo_workspace` through `call_tool`, then `whoami` with the
  workspace id. The plugin install line is the documented two-step form, and the README, npm and
  MCP registry entries state the same tool count.

## [1.0.0-beta.6] - 2026-11-18

A calmer Studio, and turnover and bank gaps from any export. The menu, the Übersicht, Pendenzen, the
bank list and the settings were rebuilt around fewer words and one click per decision, and no screen
makes you type a reason any more. Turnover comes in from a payment processor's feed, a CSV or an Excel
file, and the new Umsatz page shows every sale before it is booked. No database upgrade: books from
1.0.0-beta.5 open as they are. Still a beta: back up before you update.

### Added

- What's new after an update. After TILL updates, the Studio shows one short note with a What's new
  button. It lists every version you have not seen yet, newest first, in English or German. The notes
  ship inside TILL and work offline. The version line in the menu brings them back, and
  tillbooks.ch/changelog is built from the same file. The settings `releases.whats_new_toast` and
  `releases.whats_new_versions` decide whether the note shows and how many versions it lists. Agents
  read the notes with `whats_new` (D199).
- Umsatz, a page for turnover from payment processors, shops and tills. It lists a period's sales one
  by one before anything is booked, with Einbeziehen and Ignorieren in the row, and TILL never asks
  for a reason. Buchen books exactly what you reviewed. Each row shows how its booking is derived. The Zahlen
  tab shows the turnover from the books, never from processor payouts; the Regeln tab edits each
  source's booking template in place. Agents use `settlement_review`, `set_settlement_event_ignored`,
  `turnover_summary` and `settlement_periods` (D200, D203).
- Turnover from any table. A CSV or Excel export books through a column mapping saved per source
  (`settlement_from_table`). Each row needs an id, from one column or composed from several; TILL
  shows live whether it is unique in the file, and once events are booked only a person can change it.
  For exports with no id at all, the setting `settlement.table_event_id` offers a whole-day mode: it
  books only days the export lists in full and asks a person when a new day shares an amount with a
  booked day next to it (D205, D206).
- The `till-settlement/v1` format has a published JSON Schema. `validate_settlement` and
  `till settlement validate <file>` check a file without opening a book, `till settlement schema`
  prints the schema, and the MCP prompt `settlement_from_source` walks an agent through building,
  checking, reviewing and importing a file.
- Bank gaps from any export. The gap dialog takes camt.053, CSV and Excel (XLSX) in one drop zone.
  When an export has no balance column, a gap between two stored statements can be proven by the sum
  of its lines instead (setting `bank.csv_fill_proof`). Import profiles are files
  (`till-import-profile/v1`), so a mapping can be shared (D205).
- The receipt's VAT picks the input VAT code of a bank line's proposal when TILL trusts the receipt's
  figures; the account still comes from your rules and history. The MWST cell marks a receipt VAT that
  differs or is not confirmed. Setting `belege.vat_from_receipt` (D193).
- The agent may decide on bank Vorschläge when you allow it. The setting `agent.decide_proposals` (off
  by default) lets it reject them, or reject and approve them. Only a person can change it, it lapses
  when the person who set it loses the right to, and every decision taken under it says so.
  `reject_drafted_actions` rejects several at once (D196).
- Approve in chat. With the setting `agent.approve_on_owner_word` switched on (off by default, only a
  person can change it), you tell the agent in chat which Vorschläge are approved, and it runs exactly
  those, of any kind. Your words are kept verbatim on each Vorschlag and in the Verlauf. Filing the VAT
  return, installing a plugin and sharing data always wait for your click (setting
  `agent.owner_word_excluded`) (D209).
- Freigeben und künftig automatisch. On a bank booking suggestion, a third icon books the line and
  saves a Buchungsregel from it in one click, with Rückgängig. The setting
  `attention.auto_rule_confirm` brings back a confirm step (D207).
- Settlement feeds. TILL can fetch a payment processor's settlement (`till-settlement/v1`) from the
  producer's own HTTPS feed (`set_settlement_source`, `pull_settlement`) and book it through the same
  template as an imported file. The token stays in the macOS Keychain. You can switch on a daily fetch
  with the setting `settlement.pull_mode`. `settlement_payout_for_bank_line` shows what a payout on
  the bank was made of. Test payments are never booked as real ones (their processor fees are), and
  the MWST-Abrechnung warns about settlement events that are not in the books of the period, booked
  twice, or left out as tests. `resolve_settlement_event` lets a person answer for one event.

### Changed

- The menu has an icon on every row and a visible collapse toggle, its groups open with an animation,
  and a click on a group opens an overview of its pages. The workspace switcher moved to the footer
  (D201).
- A shorter menu. Übersicht and Pendenzen stay on top, then five areas: Bank, Verkauf, Einkauf,
  Buchhaltung and Stammdaten. Berichte and Treuhänder moved into Buchhaltung, Korrespondenz into
  Stammdaten. Einstellungen is a gear in the footer that opens the settings page, which links every
  settings page. Suche is the search field above the menu, and Agent is on the settings page. Stock,
  assets, projects and the rarely used purchasing and report pages show with the setting
  `nav.menu_scope` = `all`; the search finds them either way. Favourites lose their gold star
  (`nav.favourite_style`) and the Favoriten and Menü headings (`nav.section_headers`) (D210).
- Light or dark is a checkbox, Dunkles Design, in the status dot's menu beside Kompakte Ansicht, so the
  menu's footer keeps room for the company's name next to feedback and the settings gear (D210).
- Pendenzen shows one set of three icons per row, Ablehnen, the star and Freigeben, in the same place
  whether the row is open or closed. An open row holds only the text, the account and the MWST code; the
  account list adds Als Umsatz buchen on money in and In Bank öffnen. Aufgaben due within
  `attention.tasks_due_days` (14 by default) appear under Erledigen, so Aufgaben left the menu (D210).
- The Übersicht shows the agent's suggestions as a card, first in the grid by default, with Freigeben
  and Ablehnen in the row. You move, resize and hide cards from a small toolbar on hover, without an
  edit mode, and a hidden card comes back from a side sheet over the live page. Sichern and Neue
  Buchung left its header (setting `overview.doors`). A page you drilled into has a back arrow (D201,
  D204).
- Pendenzen comes in three sections, Bankbuchungen, Weitere Vorschläge and Zu erledigen. Filters for
  kind, area and actor narrow all three, one bar approves or rejects several items at once, and a row
  opens its details in place (D201, D207).
- The Vorschläge screen is a list beside the selected Vorschlag, and its decisions are icons that name
  themselves on hover (D197).
- A Vorschlag is one calm row. It opens a line where you change the account, the MWST code or the
  booking text before you book, and the star saves that booking as a Buchungsregel, naming the rule it
  replaces before you click. A Buchungsregel carries a comment to the agent and its booking text, which
  every later booking by the rule uses (setting `bank.entry_text_from_leg`) (D208).
- The bank list. Every open line has a checkbox, and Buchen on several lines books the ones that are
  complete and names the ones it skipped and why (setting `bank.bulk_book_scope`). A click on a row
  opens it in place (setting `bank.detail_position`), the account picker is searchable, and Ignorieren
  takes one click with an optional note (D195, D196).
- Amounts carry a plus or minus sign, and dates follow your format (31.12.2026, 2026-12-31 or
  12/31/2026). Both are personal preferences (D195).
- Einstellungen: one page with the ten areas in a slim list on the left and their settings on the
  right, compact rows whose controls line up in one column, and a search that also finds descriptions
  and synonyms and never misses a setting added since the page opened. Reset and history show on hover,
  plain German names for every value, and each change is saved the moment you make it. Cmd K finds
  settings too. You can open an area to the
  agent (`agent.settings_sections`); a protected setting it can only propose, and a person approves
  that with one click. `settings_history` shows who changed what, when and under which permission
  (D202).
- No screen makes you type a reason any more. Reversals, rejections, overrides, waivers, flags and
  confirmations go through with one click and still record who did it and when. A team that wants a
  reason field sets `audit.ask_reason` to optional. Deleting an archived year asks you to type the year
  instead (D204).

### Fixed

- Confirmation dialogs take the focus, close on Escape and keep Tab inside the dialog.

## [1.0.0-beta.5] - 2026-11-11

Asset sales count once, and the files TILL writes beside your books survive a crash. When you link a
disposal to the invoice for the sale, the proceeds come from the invoice, and a sale across a year end
gets its Abgrenzung in the same step. `till up` keeps its sign-in ticket off the command line. No
database upgrade: books from 1.0.0-beta.4 open as they are. Still a beta: back up before you update.

### Added

- A desktop extension for Claude Desktop, `tillbooks-<version>.mcpb`, attached to the GitHub
  release. A double-click installs TILL's MCP server with no JSON to edit. It asks for two optional
  settings, the database path and the support directory, and brings no database of its own. It runs
  on macOS (and Linux hosts); Windows is not supported. `node scripts/build-mcpb.mjs --pack` builds
  it from the npm tarball, keeps only the prebuilds of those platforms, and starts the bundled server
  over stdio before it zips anything.
- When you dispose of a fixed asset you can name the invoice or the incoming payment the sale
  proceeds came with. Reversing that disposal then waits until the invoice is cancelled or fully
  credited and the payment is reversed, so the books never keep proceeds for a sale that was undone.
  In a single exceptional case you can reverse anyway with a stated reason, which stays on the
  correcting entry. The rule is a setting (refuse, warn or do not check; refuse by default). A
  disposal without a linked document is reversed as before. Nothing changes in the book format (D191).

### Changed

- An invoiced asset sale is no longer counted twice. Link the invoice to the disposal and TILL takes
  the proceeds from it: it debits the account the invoice's sale line credited, for that line's booked
  amount in francs. The sale and its VAT then count once, on the invoice, and the disposal books only
  the gain or loss. You no longer type the amount. TILL refuses three cases and names the reason: an
  invoice with more than one position, a payment that does not sit wholly on one invoice, and an
  invoice another disposal already uses. A sale across a year end (handed over in December, invoiced
  in January, or the other way round) gets its Abgrenzung in the same step, so both years are right,
  and reversing the disposal takes it back. A disposal can no longer be dated after today. Two new
  settings hold the choices: how a linked disposal books its proceeds (from the invoice by default, or
  the amount you enter, as before) and what a sale across a year end does (book the Abgrenzung by
  default, or refuse). Disposals already booked are not touched (D192).

### Fixed

- The Claude plugin reaches the local Studio over HTTP at 127.0.0.1:8788 instead of starting a
  process of its own, so the Claude directory accepts it.
- Files TILL writes outside the ledger survive a crash or a power cut: backups, environment copies and
  their control file, the support settings and the Drafts mailbox are written to a temporary file,
  flushed to disk and then swapped in. A backup is on disk before the books record it.
- TILL never rewrites your mail client's Drafts file in place. It replaces only its own draft, and it
  refuses while Thunderbird holds the file. A new setting decides what happens when TILL cannot tell
  whether a mail client is running: refuse (the default), write anyway, or do not check.
- An empty (0-byte) book or environment ledger is reported as unavailable and never opened as a new,
  empty ledger.
- The yearly MWST turnover reconciliation (Umsatzabstimmung) no longer adds a fixed-asset disposal's
  gain to turnover. A correctly invoiced sale with a gain showed a difference the size of the gain,
  and a sale nobody invoiced showed only its gain instead of its price. Disposals now count as no
  turnover, and a sale without an invoice appears with its price as a special item (D192).
- A fixed-asset disposal with a gain or a loss no longer shows up as a booking with a missing tax
  code, which also turned the "no missing tax codes" check of the month and year checklists red. A
  disposal books no VAT by design: the invoice carries it (D192).

### Security

- `till up` never puts the Studio's one-time ticket on a command line. On macOS the link goes to
  `osascript` on stdin; on Linux and Windows the browser opens a private page that carries it, and
  TILL removes that page afterwards. Other local users can no longer read the ticket from `ps`.

## [1.0.0-beta.4] - 2026-11-09

A calmer Studio and a more flexible export. Every screen now follows one of a few page patterns, and
the hints that explain a booking stay on the page instead of hiding in tooltips. No database
upgrade: books from 1.0.0-beta.3 open as they are. Still a beta: back up before you update.

### Added

- Export by date range: the journal and the bank statements export for any Von/Bis range, with quick
  picks for the usual periods. A range that is exactly a month or a year gives the same file as the
  period export. `export_journal` and `export_statements` take `from` and `to` for agents too.
- Journal export filters: limit the journal to one account, one source or one status. An unknown
  account or an incomplete range is refused with a named reason, never a silent default.
- First run: one field to start with, and the other ways in as icons below it, plus a short backup
  checklist.

### Changed

- The Studio's screens share a small set of layouts (lists, work-through queues, forms), so the same
  kind of task looks and works the same everywhere.
- The sentences that say what a booking will do (depreciation, dunning fees and interest, stock
  adjustments, currency rates, recurring invoices, transfers, VAT balances) are visible next to the
  button instead of behind a hover.
- The collapsed menu opens when you rest the pointer on it, and every icon button names itself on
  hover.

### Fixed

- The app scrolls as one page: no more second scrollbar inside the window, and a closed tooltip no
  longer pushes a list sideways.
- An open-items search with no match can be cleared, and the count shows the rows you see.
- Controls are at least 44 px tall at phone width, and a "Mehr" button is read once by screen readers.
- The company profile shows the whole legal form, and the eBill ID field has room for its value.

## [1.0.0-beta.3] - 2026-11-09

The third beta. Receipts now find their bank lines, and rules and agents take over more of the daily
booking. The overview leads with the money that is actually on the bank. Still a beta: back up
before you update.

**Upgrade note (database generation 19).** Opening your books with this version upgrades them in one
go. Make a backup before you upgrade and another one afterwards: a backup from before the upgrade
restores only into the previous version, and an older version refuses the upgraded books without
changing them. Update the desktop extension (.mcpb) and the command line tool together.

### Added

- Receipts and bank lines: TILL suggests which receipt belongs to which bank line (an invoice and
  its receipt count as one), shows its own confidence next to an agent's booking proposal, and notes
  when the VAT on the receipt differs from the VAT it computes. The booked VAT stays the computed one.
- Receipt assignment: a bank line can hold one assigned receipt, set by TILL on an unambiguous match
  or by you ("Zuordnen", "Lösen", "Zahlen bestätigen"). An automatic booking can be told to wait for
  its receipt, and it trusts only figures you confirmed or a Swiss QR code, by default.
- The bank list: a confidence column, a one-click approve per line, several lines approved at once,
  a banner that offers to save a repeated booking as a rule, and a preview of the receipt PDF next to
  the line.
- Card and fee lines: a card purchase takes its merchant from the booking text, and a bank fee its
  bank, so rules, learned history and receipt matching now work on lines that name no counterparty.
- Rules that learn: TILL offers a rule once you booked the same counterparty the same way a few
  times, and a rule you trust can book its lines by itself after you switch that on.
- Bank statement gaps: a missing period can be filled from the bank's own CSV export (a ZKB preset is
  included), tied to the statement balances on both sides, with the source of every line kept.
- Settlement files: `import_settlement` books a payment processor's settlement file event by event
  in the open `till-settlement/v1` format.
- The Übersicht: the balance on the bank as of its latest statement, the turnover your open bank
  lines would add, and a library of key figures with comparisons and trends.
- For agents: Belege straight from the chat, a house book (Hausbuch) that records how this workspace
  books, tool profiles, a dry run and batch verbs.

### Changed

- The new behaviours are settings with a default. The ones that decide how money is booked or which
  figures are trusted can only be changed by a person, never by an agent.

## [1.0.0-beta.2] - 2026-10-28

The second beta. It makes the bank inbox and the Studio's daily screens easier to work in, turns
more of TILL's built-in choices into settings, and gives the Mac a native TILL app. It is still a
beta: back up before you update.

**Upgrade note (database generation 18).** Opening your books with this version upgrades them
in one go, even from generation 10 (every step in order). Make a backup before you upgrade and
another one afterwards: a backup from before the upgrade restores only into the previous version, and
an older version refuses the upgraded books without changing them. Update the desktop extension
(.mcpb) and the command line tool together.

### Added

- Settings: a new Settings section in the company profile lists the workspace's settings, each with
  its default, and lets you change one with a short reason. Every change is kept with the old and the
  new value, and a setting can go back to its default at any time. Agents can read the settings; a
  change an agent proposes waits for your approval, and automations never change them. The first
  setting is how many days ahead Pendenzen shows due checklist steps (14 by default). More settings
  follow as TILL's built-in rules become yours to choose.
- A Belegnummer on every journal entry, gap-free and given when the entry is posted. Entries migrated
  from bexio keep their bexio number and new entries continue after the highest one; a bexio voucher
  that became several entries shares one number. The Journal gains a Beleg-Nr. column and filter. Under
  Setup, Einstellungen, you can choose another start number, restart each fiscal year with a prefix,
  or switch numbering off.
- Bank statements can be imported as MT940 and as CSV, beside camt.053. TILL detects the format, shows
  a preview, and for a CSV asks you to map the columns once; the mapping is saved per bank account.
- A line that may already be in TILL from another statement format is flagged instead of dropped or
  silently imported twice. The line names the entries it may duplicate, and you answer "Duplikat" or
  "Kein Duplikat". A statement delivered again never adds a line silently.
- Buchungsregeln. The ☆ on a bank line saves "this payer or payee books to this account and MWST
  code", and later lines arrive prefilled; TILL also proposes from your past journal entries. A
  rule can split an amount over several accounts, route it through a Durchlaufkonto, ask for an amount
  the line cannot say, compute an amount as an exact fraction of the payout, and match on the line's
  text. A rule only proposes: nothing books by itself.
- "Nicht buchen" as a rule outcome, and Vorlagen for manual entries: a template in the journal composer
  asks for its amounts and shows what it will post.
- More ways to book a bank line: to a customer or a supplier as a Guthaben, to several invoices or
  bills at once, to a Spesen claim, or as a foreign-currency Anzahlung fixed in CHF at the receipt
  rate. VAT on a received Anzahlung is a setting and is off by default.
- Card payments in a foreign currency show the amount, the rate and the fee the bank reported, and
  TILL proposes splitting the fee onto Bankspesen. The setting `bank.fx_mode` lets you prefill the
  split, show the facts only, or book the counter-leg in the transaction currency.
- A bank pane you can arrange: the Details area docks at the bottom or the right, closes and resizes
  by drag, and the table's columns resize. The list filters by Zeitraum and by Gutschriften or
  Belastungen, counts honestly and pages past 200 lines.
- Pendenzen in sections by area, bank Vorschläge first, one row pattern throughout. You tick the
  bank decisions you agree with and approve them together (rows are never pre-ticked); each still runs
  as its own approval. A setting switches to one by one, or to approve all behind a confirmation.
- The Übersicht is arranged in place: one Anpassen icon turns the page into two zones, key figures
  and cards, that you drag into order, hide and resize, and it saves as you go. Cards are a free
  library (for example the expense ring and the monthly money in and out), the bank action can be a
  tile, a card or a slim bar, and a saved view keeps the layout.
- Meine Einstellungen, a page of personal settings for each person and workspace: bank layout, menu,
  motion, Pendenzen grouping, Übersicht content. Agents can read and change them with `prefs_list`,
  `prefs_get`, `prefs_set` and `prefs_reset`.
- A menu you can rearrange: reorder groups and items, move an item to another group, hide one, reset
  to the default. A favourite sits flush in the menu as the page's icon with a filled star, and moves
  and renames from its Mehr menu.
- The bank balance card reads as one sum (Buchhaltung, open lines, Differenz, Bank), says when bank
  and books already differ before the first statement, and repairs all statement gaps of an account
  from one dialog.
- Reduced-rate input tax codes for operating costs and material: VST-M26 and VST-M38 on Ziffer 400,
  VST-I26 and VST-I38 on Ziffer 405. Existing books receive them when they open.
- A native TILL app for the Mac. It opens the Studio in its own window with no link and no terminal,
  and "Bestehende Datenbank übernehmen" on the first run picks your book with a file dialog.
- A signed and notarised TILL.app for Apple-silicon Macs, as a dmg with its own Node runtime and no
  Intel code. Intel Macs use the npm install.
- A browser you have opened TILL in stays signed in across new tabs, bookmarks and restarts, and
  "Auf allen Geräten abmelden" under Zugriff signs every other browser out.
- MCP tools: 822 now (800 in beta.1). New are the settings verbs `settings_list`, `settings_get`,
  `settings_set` and `settings_reset`; the undo verbs `expense_claim_reverse`, `dunning_fee_reverse`,
  `asset_transaction_reverse` and `wage_journal_reverse`; `import_bank_statement`, `bank_csv_preview`,
  `get_bank_csv_mapping` and `set_bank_csv_mapping`; `resolve_possible_duplicate`; the bank standard
  verbs such as `set_bank_standard` and `list_bank_standards`; `journal_numbering_plan`; and
  `dashboard_series` for the Übersicht's monthly figures.

### Changed

- A bank line has one decision per row. "Prüfen" is gone: a line an agent drafted reads "Buchen" like
  any other, and an edited line books your version first and then closes the agent's Vorschlag. The
  account field can be cleared, MWST is always a field with "Ohne MWST" first, and the picker lists
  the payer's Buchungsregeln first.
- An agent's Vorschlag is one line in Pendenzen: title, the figures that matter, and Genehmigen, with
  Details as label and value, never raw JSON. The floating Agent pill and its panel are gone; live
  sessions stay under Agent.
- One icon set and one icon button across the Studio: an icon-only button shows its name on hover and
  focus, and a tap on a touch screen opens no bubble. Menu group names are 14 px semibold without an icon.
- The Übersicht's expense ring counts expense accounts with a debit balance and names the credit-balance
  accounts as reductions, so a stock change no longer empties it.
- Issuing a Mahnlauf from a Pendenzen row asks you to confirm first, with the consequence in words.
- Motion has four levels in Meine Einstellungen (Lively, Standard, Calm, Off). A count-up never runs
  in a table, an input or a bank amount, and your system's reduced-motion setting wins.

### Fixed

- The MCP server now reports its real version to the client (it said 0.0.0 before).
- An approved expense claim can now be reversed from its row under HR. TILL books the correcting
  entry and closes the claim as reversed. A claim that was already paid out asks you to reverse the
  payment first, and the journal no longer lets a plain reversal leave the claim looking approved.
- A dunning run's reminder fees can now be reversed from the run under Dunning. TILL books the
  correcting entry; the reminder levels and any letter already sent stay as they are. A letter not
  yet sent is re-issued without the fee and can then be sent; the run shows which letters were
  re-issued. A fee the customer already paid asks you to reverse the
  payment first, and the journal no longer reverses a run's fee on its own.
  Under Setup, Einstellungen, you can choose to hold such letters instead, and whether a re-issued
  letter keeps the date of the run (the default) or carries the day it was re-issued. A single run
  can be handled differently from these settings, with a reason that is kept with the correcting entry.
- A fixed asset's purchase, added cost, opening balance or disposal can now be reversed from the
  asset's transactions in the asset register. TILL books the correcting entry and updates the register
  in one step, so the register and the books keep matching. A reversed purchase closes the asset; a
  reversed disposal puts it back in the register. Depreciation already booked on the asset asks you to
  reverse that run first, and the journal no longer reverses these entries on its own.
- A posted wage journal can now be reversed from its row on the Payroll tab under HR. TILL books the
  correcting entry and the history marks the posting as reversed; you then upload the corrected
  journal. Salary payments, social insurance declarations and wage statements are handled in your
  payroll system and stay as they are. A wage journal a bank line booked asks you to reopen that line
  first, and the journal no longer reverses a wage journal on its own.
- A month can no longer be booked twice from the payroll. Uploading a second wage journal for a
  month whose journal still stands is refused with the way out: reverse the posted one on the Payroll
  tab first, then upload the corrected journal. A retry of the same upload still returns the original
  booking. Under Setup, Einstellungen, you can change this to post with a warning or not to check at
  all. A single extra posting for a month (a late bonus, say) can be booked as a Nachtragsbuchung with
  a reason, which is kept with the booking.
- Each wage journal now has a payroll run: Regular (the default), Bonus, 13th month salary or
  Correction. Only regular runs count for the one-journal-per-month check, so a bonus or 13th salary
  can be posted in a month whose regular journal already stands. Journals you posted earlier count as
  regular. A correction run asks for a reason, which is kept with the booking; under Setup,
  Einstellungen, you can ask for a reason on every bonus and 13th salary too, or on none. Every bonus,
  13th salary and correction run is recorded in the audit trail.
- An approval whose action was interrupted half-way (TILL quit or crashed after the action committed,
  before the approval was marked done) now settles as done when you approve again. It used to be
  shown as "never executed" next to the booking it had already made.
- Two approvals of the same dunning run at once no longer send a debtor two letters, and a rejection
  that crosses an approval in another window no longer records "rejected" over an act that ran.
- An approval whose action ran only in part (a dunning run cut off half-way, a bank fetch that
  imported a statement and then lost the bank) can no longer be rejected as if nothing happened.
- A send or a payment transmission whose outcome is unknown is never repeated. Approving it again
  records the unknown outcome instead of trying a second time.
- VAT periods follow the filing calendar. Only a real filing period (a quarter, or a half-year under
  Saldosteuersätze) can be marked filed, and `export_vat` now takes the labels `2026-Q3` and `2026-H2`
  and flags any range that is not one. A method or timing change takes effect on 01.01; the one
  mid-year exception is the switch from Saldo to effektiv that MWSTV Art. 81 Abs. 2 allows. A
  period cut by that switch is computed correctly, and TILL tells you to file it in the ESTV ePortal.
  Labels before 1995, when MWST began, are refused.
- Merging two contacts now moves their recurring schedules to the surviving contact, so no invoice is
  drafted to a contact that no longer shows in the lists.
- The raw reversal of a landed-cost voucher's entry is refused and points to the voucher's own undo, so
  the voucher and its stock layers keep matching the books.
- Rolling back a migration step whose opening entry cannot be reversed (a locked period, say) changes
  nothing and says why, instead of letting the next approval post a second opening.
- A refund through a contact first nets against that contact's open Guthaben, so a refunded payment can
  no longer be applied to an invoice. A refund larger than the Guthaben is refused unless you allow it.
- An Anzahlung clearing that was reversed no longer counts as cleared.
- An adopted book that has gone missing or cannot be opened is reported on a calm page and never
  replaced by an empty one.
- A CSV whose first lines are a key and value preamble no longer takes that preamble for the header,
  and an MT940 line key no longer depends on the order its pages arrive in.
- The expense ring's legend keeps each share and amount on one line, and the menu rail fits the screen
  height by stepping its row pitch down only as far as needed.

### Security

- The Studio key stays in an owner-only file between launches. Links carry one-time tickets and
  never the key, a browser pairs with a device key that cannot be exported, and a failed rotation
  changes nothing. TILL.app checks that the server on the port is the real one before it loads
  anything.
- Statement parsing is bounded against crafted files that stall the import.
- Overriding the VAT refund on an Anzahlung needs the right to manage the VAT configuration and a
  reason, and an agent's override waits for approval.
- Dependency advisories in proxy-addr, fast-uri, ip-address, hono and qs are patched.

## [1.0.0-beta.1] - 2026-10-14

The first public beta, and the first release since 0.1.0 to reach npm. You can install it, open the
Studio and keep books in it. Nomadik GmbH, the company behind TILL, keeps its own books in it. It is
still a beta: if you move real books in, keep your old system running until the figures match. The
parallel run in the migration area does that comparison for you, to the Rappen.

1.0.0-rc.1 (below) stayed a workshop version and never reached npm. This beta is the one that does.

### Added

- The Studio ships inside the npm package: `npm install -g tillbooks@beta`, then `till up`, opens
  it in your browser. The beta is published under the `beta` tag, so a plain `tillbooks` still
  installs 0.1.0, which had no Studio. Open the Studio through the link `till up` prints: it
  carries a key for that launch, and a tab opened without it cannot act as you and points you
  back to that link.
- The bank inbox. For each line of an imported camt.053 statement that TILL can place, it proposes a
  booking, and you confirm it; a booked line is undone with a reversing entry. A transfer between
  two of your own accounts is never booked without you.
- Receipts on bank lines. You attach the Beleg to the bank line, and once the line is booked TILL
  keeps it as a voucher under the ten-year retention rule. An expense account such as bank
  charges can be marked "Beleg = Kontoauszug", so lines booked to it stop asking for a receipt.
- A bank band on the overview: the open lines, the lines that need you and the booked lines without
  a receipt, across your bank accounts, each leading into the bank screen.
- The EBICS client for statement download (EBICS 3.0, protocol H005, camt.053), with the key setup,
  the INI letter and a daily fetch at 07:00 while `till up` runs. It has been tested with ZKB's test
  platform. The module that connects it to the bank is not part of this release, so every EBICS
  step that would reach a bank answers `needs_bank_transport`. We will publish that module under MIT.
- TILL notices a missing bank statement and keeps showing it. When the statement numbers or balances of an
  account do not chain, the gap is shown on the overview and on the bank account until you fill it.
  You fill it by hand: download the missing camt.053 files from your eBanking and import them
  together, and TILL books them in number order. Only a person can mark a gap as closed, with a
  reason, and only when the balances on both sides chain; a gap with an amount nobody can explain
  stays open. A failed automatic fetch keeps the bank's return code and shows as waiting too.
- A default payment term for the whole company (Firmenprofil, "Standard-Zahlungsfrist"). A
  document's due date is the one it names, else its date plus the contact's own terms, else plus
  the company default, and the same rule applies to invoices and supplier bills. A new book starts
  at 30 days; an existing book keeps no default until you set one. On a contact, "Standard" (use the
  company default) and "sofort" (0 days, due immediately) are now different settings.
- A new invoice screen. You pick the customer first, and their payment terms fill in the due
  date. An invoice, a quote or an order can carry one "Datum", the date the service
  was delivered, for the whole document. Each line is priced and booked at its own date if you gave
  it one, else at the document's Datum, else at the issue date, so a line in another VAT rate period
  gets that period's rate. Converting a quote to an order or an invoice keeps both dates. Changing
  the Datum after your agent proposed the invoice makes the approval refuse with `vorschlag_stale`.

### Changed

- The agent's approval dial follows one rule. By default, your agent waits for your OK before it
  books anything, moves your money, grants access or deletes your data for good. That now includes
  opening balances (`set_opening_balances` no longer posts directly), the opening seeds for bank,
  assets and stock, the migration steps, payment files, bank-detail changes, filings and period
  seals, issued documents, invites, roles, plugins and permanent deletion. Recurring schedules set
  to "Issue automatically" issue when someone runs the due schedules, not on a timer. Drafts, notes,
  tasks and contact edits still run without asking, and every call is recorded. The dial covers
  agents that connect to TILL. An agent that can drive your browser or run commands on your
  computer can act as you: give your agent TILL, not your browser or your shell.
- What you approve is what runs. A proposal records the figures it was made on (the document and its
  lines, the recipient, the VAT rates, the payee, the default payment terms), and the approval card
  shows them: net, VAT, total and who it goes to. If anything it depends on changes before you
  approve, the approval refuses with `vorschlag_stale`, nothing runs, and the agent has to propose
  again.
- One text per action says what it does and how it is undone, in English and German. The MCP tools
  serve it to your agent, each tool declares whether it can be undone, and the Studio shows it
  behind an (i) beside the button that commits.
- The README, the docs and the MCP listings call TILL the agent-first ERP for Swiss SMEs, and each
  of them says what it covers and what it does not.
- Reversing the entry of an invoice, a credit note, a supplier bill, a depreciation run or a stock
  valuation run goes through that document's own undo, so its status follows the reversal.
- For a bank account connected over EBICS, the pain.001 payment file now says what to do with it:
  upload it and release it in your eBanking. TILL never transmits a payment.
- A payment file is fixed when it is created: its references, the order of its payments and the
  names and IBANs on both sides. Generating it again gives the identical file, so a restored book
  cannot produce a second file with new references for payments you already released. A bank
  account's IBAN cannot change while a payment batch names it.
- A calmer, denser Studio: a tighter sidebar, tabular figures in every money field, and select
  menus that replace the operating system's pop-ups.
- Less to read on the busiest screens:
  - A manual entry is a Buchungssatz (Soll an Haben, Betrag, MWST). MWST is pre-filled from the
    account, shown only where a code can apply (income and expense accounts and fixed assets), and
    the input-tax line is worked out for you. "Aufteilen" opens the line grid for a split entry.
  - The bank queue selects nothing by itself, and the selected line shows one strip: how sure TILL
    is, one reason, the MWST split and the actions.
  - More screens were cut down the same way, among them the MWST-Abrechnung, the MWST settings,
    Perioden (one guided year close), Prüfung, Zahlung erfassen, Kreditoren, Offene Posten and
    Versand.
  - No list pre-selects a row, including the payables of a pain.001 run.
  - Every item in the sidebar has its own name.
  - The page header sits flush with the scroll edge, so content no longer scrolls visibly above it.
- Motion, kept short: a brief confirmation when you approve, book or review something, and a
  highlight on a figure that changed. It uses CSS only, stays within 120 to 200 ms (loading
  indicators excepted), and stops when your system asks for reduced motion.

### Fixed

- An older TILL no longer writes into books that a newer TILL has upgraded. It refuses to open them
  and asks you to update, so old-format and new-format figures cannot mix in one book.
- A stock movement into a locked period is refused, and the MWST method cannot be changed without a
  start date once a period has been filed.
- The bookings and records a combined action makes on the way (a supplier bill from a scanned
  receipt, the wage journal, an exchange-rate import, a payment batch from the liquidity plan, a
  mail draft) use internal keys that no other call can claim first. Before, a call made earlier
  under the same key could be replayed in their place while the combined action still reported
  success. Each of them is now read back after it is written.
- A backup of a book replicated with Litestream (the self-hosting recipe) restores on another
  machine. Litestream's own tables used to travel into the backup, and a restore anywhere without
  Litestream refused it as made by a newer TILL. Backups taken before this fix restore too.
- A backup records the TILL version that made it, not `0.0.0`.

### Security

- The Studio's own seat needs the per-launch key. Before, an MCP client that called itself the
  Studio was treated as the person and skipped the dial.
- Accepting a quote through the generic document transition goes through the approval dial and checks
  the quote's expiry, like the quote's own accept action.
- An agent cannot approve its own purchase requisition, a plugin cannot pass a sign-off that only a
  person may give, and regenerating a mail draft no longer overwrites a person's unsent edits.
- A restore refuses any record that points outside the restored book, and starts with sync
  publishing switched off.

### Not in this beta

- Payroll: TILL exports your employee data for your payroll provider and posts the wage journal you
  bring back. It makes no pay slips and no AHV or Swissdec filings.
- MWST filing: TILL prepares the MWST-Abrechnung and writes the eCH-0217 file. You file in the ESTV
  ePortal.
- MWST on received consideration (vereinnahmte Entgelte): TILL computes the Abrechnung on agreed
  consideration only and refuses a period set up the other way.
- Email: TILL makes the PDFs and does not send them yet. Sending through your own mail account is
  planned for a later beta release.
- Languages: German (de-CH) and English only.
- No mobile app and no Windows app.
- No direct bank connection until the EBICS connection module is published. Import camt.053
  statements from your eBanking instead.
- On a local install, backups run when you start them, not on a schedule.
- No restore across book formats: a backup restores only into a TILL with the same book format.
  When an update upgrades your book, take a fresh backup right after it.
- No ranged statement download: TILL does not ask the bank for a date range, so a missing
  statement is filled by importing the file yourself.

## [1.0.0-rc.1] - 2026-09-17

The technical v1 release candidate. The whole capability corpus is built end to end and the
self-hosted served path is proven against a local image. This is a candidate: 1.0.0 final is
gated on real-world validation and stays pre-alpha until then. Do not run your business on it.

(Note added with 1.0.0-beta.1: this candidate was never published to npm. The public beta above
followed it and replaces the status stated here.)

### Added

- Self-hosted served instance: a Docker image and healthcheck, compose recipes for a direct
  Caddy front and for Cloudflare Access, a Litestream backup target, and a self-hosting recipe
  proven end to end against a local image (restore drill included, observed RPO 2s).
- An owner-gated Infomaniak deploy runbook (recipe A, Cloudflare Access), with the Cloudflare
  TLS residency caveat stated plainly.

### Security

- Hardened the served identity boundary, verified by a non-author critic: fail-closed fences so a
  served subject cannot write or delete arbitrary host files through `env_*`, cannot restore a
  backup or read another tenant's backup metadata, and cannot wipe instance diagnostics; a
  served-subject deny sweep test over the ungated verbs; case-insensitive served-subject
  resolution; and the plugin sandbox fails closed with copy that no longer overclaims isolation.

### Fixed

- UX friction residuals: the locked-period refusal names the way out (change the booking date),
  the migration column mapping suggests columns for a linked Saldenliste, and the served
  collaboration dead ends are closed (a full-page not-a-member state, a retry on the sign-in
  page, re-invite replacing an expired invite, a confirm before revoke, and the session
  re-resolving after redeem without a manual reconnect).
- `till --version` now reads the package version instead of a hardcoded string.

## [0.1.0] - 2026-09-15

The first open-source (MIT) release of TILL: a local-first Swiss accounting engine
an AI agent drives over MCP, with a minimalist Studio for human oversight. This is
the version reserved for npm and the Model Context Protocol registry.

### Added

- Double-entry ledger with append-only, immutable posted entries and idempotent posting.
- The MCP stdio server (`till mcp`), the agent interface to the full action registry, with REST twins for every write verb.
- The Studio (`till up`): the human-oversight GUI over the same actions.
- Swiss compliance: the MWST-Abrechnung, QR-bill (QR-Rechnung), and ISO 20022 payments.
- Root `server.json` and `glama.json` for MCP-registry and directory discoverability.

### The ledger contract (stable from day one)

- Posted entries are append-only and immutable.
- A correction is a reversing entry, never a destructive edit.
- Posting is idempotent: a double-post does not double-count.
- Every query is tenant-scoped.

These are asserted in the test suite, not merely promised here.
