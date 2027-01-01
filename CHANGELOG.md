# Changelog

All notable changes to TILL are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and version numbers follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). A pre-release such as a beta makes no
compatibility promise yet, so back up before every upgrade.

## [1.0.0-beta.11.4] - 2027-01-01

Two repairs, one for books with many receipts and one for goods receipts, cut from 1.0.0-beta.11.3. If your receipts take more
than about 385 MB, please upgrade and make a backup. No database upgrade: the schema generation stays at 33. The known errors of
1.0.0-beta.11.3 below still hold, and one more stands here.

### Fixed

- **Backup and export work with any amount of receipts.** From about 385 MB of receipts on, a backup, an export and a test copy of
  a company stopped with an error; nothing was damaged. TILL now writes and checks them piece by piece. Files and checksums are
  the same as before, so your older backups stay valid. If the data file of a backup is larger than 2 GB, this version can make
  it, but not yet check it, bring it back or make a test copy from it. That comes with 1.0.0-beta.12.
  - Auf Deutsch: **Backup und Export gehen mit beliebig vielen Belegen.** Ab etwa 385 MB Belegen brachen ein Backup, ein Export
    und eine Testkopie einer Firma mit einem Fehler ab; beschädigt wurde nichts. TILL schreibt und prüft sie jetzt Stück für
    Stück. Dateien und Prüfsummen sind dieselben wie vorher, deine älteren Backups bleiben gültig. Ist die Datendatei eines
    Backups grösser als 2 GB, kann diese Version sie erstellen, aber noch nicht prüfen, zurückspielen oder daraus eine
    Testkopie machen. Das kommt mit 1.0.0-beta.12.
- **Goods set aside for a check stay set aside.** When your agent or another program changed such a line of a goods receipt, for
  example its quantity, and did not name the check, the goods went into stock unchecked. In the Studio this did not happen.
  Receipts booked before stay as they are: look at the ones your agent changed.
  - Auf Deutsch: **Ware, die zur Prüfung zurückgestellt ist, bleibt zurückgestellt.** Änderte dein Agent oder ein anderes Programm
    eine solche Zeile im Wareneingang, zum Beispiel die Menge, ohne die Prüfung zu nennen, kam die Ware ungeprüft ins Lager. Im
    Studio passierte das nicht. Schon gebuchte Wareneingänge bleiben, wie sie sind: schau die an, die dein Agent geändert hat.

### Known errors

- **A stock count does not know goods that still wait for their check.** Count them with the others and accept them later, and
  TILL has them twice. Decide the goods first, or count without them.
  - Auf Deutsch: **Eine Inventur kennt Ware nicht, die noch auf ihre Prüfung wartet.** Zählst du sie mit und gibst sie später
    frei, führt TILL sie doppelt. Entscheide zuerst über die Ware, oder zähle ohne sie.

## [1.0.0-beta.11.3] - 2026-12-31

A small release with repairs for the year end and for daily work, cut from 1.0.0-beta.11.2. Several of them put a wrong amount into
the books without a message, so please upgrade before you close 2026. No database upgrade: the schema generation stays at 33.
Nothing to switch on. TILL changes no booking you already have, so each point says what to do if yours is wrong. Below the
repairs you find the errors that this version still has.

### Fixed

- **With Bezugsteuer on a foreign bill you owe the supplier the whole amount.** TILL took the tax out of an amount typed as
  gross, which is preselected: of CHF 100.00 it booked only 92.51 for the supplier and 7.49 of tax. Now you owe 100.00 and the
  tax of 8.10 comes on top. The same holds for expenses, on the company card or with a person's own money. A retention in per
  cent is now taken from what you owe the supplier, without that tax.

  **Bills booked before:** they are the ones with the code for Bezugsteuer that owe less than the paper asks for. Not paid yet:
  void the bill and enter it again. Paid: reverse the payment first, then do the same. If the payment was booked from a bank
  line, undo the booking of that line. If TILL refuses because the month of the payment is locked, leave the bill as it is.
  Enter a second one for the missing amount, 7.49 in this example, with the same code, a date in an open month and the same day
  of the service. For an expense claim, reverse the claim and enter it again. If it is already paid out, reverse that payment
  first. If the month is locked because its VAT return is filed, give the new bill a date in an open month and keep the day of
  the service. The VAT return showed too little Bezugsteuer. With the effective method and full input tax nothing is missing.
  With a Saldosteuersatz, or if you may deduct only part of the input tax, you declared too little. If you enter the bill again
  in an open month, the missing tax is in the return of that month. Declare it only once: there, or as a correction of the filed
  period. **Open drafts:** the amount you typed is now what the supplier gets. If you typed more than the paper asks for, to
  make up for the error, correct it.
  - Auf Deutsch: **Bei einer ausländischen Rechnung mit Bezugsteuer schuldest du dem Lieferanten den ganzen Betrag.** TILL
    rechnete die Steuer aus einem brutto eingetippten Betrag heraus, und brutto ist vorgewählt: Von CHF 100.00 buchte es nur
    92.51 für den Lieferanten und 7.49 Steuer. Jetzt sind 100.00 geschuldet, und die Steuer von 8.10 kommt dazu. Dasselbe gilt
    bei den Spesen, für die Firmenkarte und für privat bezahlte Beträge. Ein Rückbehalt in Prozent rechnet jetzt auf dem, was du
    dem Lieferanten schuldest, ohne diese Steuer. **Schon gebuchte Rechnungen** erkennst du am Code für die Bezugsteuer und
    daran, dass weniger offen war, als auf dem Papier steht. Noch nicht bezahlt: storniere die Rechnung und erfasse sie neu.
    Bezahlt: storniere zuerst die Zahlung und mach dann dasselbe. Wurde die Zahlung auf der Bankzeile gebucht, mach die Buchung
    dieser Zeile rückgängig. Lehnt TILL das ab, weil der Monat der Zahlung gesperrt ist, lass die Rechnung stehen. Erfasse eine
    zweite über den fehlenden Betrag, im Beispiel 7.49, mit demselben Code, einem Datum in einem offenen Monat und demselben Tag
    der Leistung. Eine Spesenabrechnung stornierst du und erfasst sie neu. Ist sie schon ausbezahlt, storniere zuerst die
    Auszahlung. Ist der Monat gesperrt, weil die MWST-Abrechnung eingereicht ist, gib der neuen Rechnung ein Datum in einem
    offenen Monat und behalte den Tag der Leistung. Die MWST-Abrechnung zeigte zu wenig Bezugsteuer. Bei der effektiven Methode
    mit vollem Vorsteuerabzug fehlt nichts. Beim Saldosteuersatz, oder wenn du nur einen Teil der Vorsteuer abziehen darfst,
    hast du zu wenig deklariert. Erfasst du die Rechnung in einem offenen Monat neu, steht die fehlende Steuer in der Abrechnung
    dieses Monats. Deklariere sie nur einmal: dort oder als Korrektur der eingereichten Periode. **Offene Entwürfe:** Der
    eingetippte Betrag ist jetzt das, was der Lieferant bekommt. Hast du wegen des Fehlers mehr eingetippt, als auf dem Papier
    steht, korrigiere ihn.
- **A card payout no longer teaches TILL a wrong booking.** After you booked a payout of your payment provider, TILL proposed
  the next credit as sales with VAT, for the amount after fees. Sales and VAT were then wrong, and could count twice once the
  provider's file was in. Payouts are no longer a pattern for the next one.

  **If you accepted such a proposal,** undo the booking of that bank line and book it with the provider's file. Without a file,
  book the sales, the fees and the VAT by hand. If the VAT return of that month is filed, TILL refuses to undo it. Then correct
  sales, fees and VAT with an entry in an open month. Without the provider's file, TILL then proposes the next payout as sales
  once more. Do not accept it. Book it by hand with its fees, and the proposals stop.
  - Auf Deutsch: **Eine Kartenauszahlung bringt TILL keine falsche Buchung mehr bei.** Hattest du eine Auszahlung deines
    Zahlungsanbieters gebucht, schlug TILL die nächste Gutschrift als Umsatz mit MWST vor, und zwar mit dem Betrag nach Abzug
    der Gebühren. Umsatz und MWST waren dann falsch, und mit der Datei des Anbieters konnten sie doppelt zählen. Eine Auszahlung
    dient jetzt nicht mehr als Vorlage für die nächste. Hast du einen solchen Vorschlag angenommen, mach die Buchung der
    Bankzeile rückgängig und buche sie mit der Datei des Anbieters. Ohne Datei buchst du Umsatz, Gebühren und MWST von Hand. Ist
    die MWST-Abrechnung dieses Monats eingereicht, lehnt TILL das Rückgängigmachen ab. Korrigiere dann Umsatz, Gebühren und MWST
    mit einer Buchung in einem offenen Monat. Ohne Datei des Anbieters schlägt TILL die nächste Auszahlung danach noch einmal
    als Umsatz vor. Nimm den Vorschlag nicht an. Buche sie von Hand mit den Gebühren, dann hören die Vorschläge auf.
- **A payment run asks when a prepayment to the supplier is still open.** Before TILL makes the payment file, it names the
  prepayments you recorded under the supplier bills. Take the bill out of the run, set the prepayment off and pay the rest, or
  go on on purpose. An agent cannot go on for you. An advance booked only on its bank line is not covered yet, see the known
  errors.

  **If a bill was paid in full although you had recorded a prepayment,** the prepayment still stands open: ask the supplier for
  the money back, or set it off against the next bill.
  - Auf Deutsch: **Ein Zahlungslauf fragt nach, wenn beim Lieferanten noch eine Anzahlung offen ist.** Bevor TILL die
    Zahlungsdatei erstellt, nennt es die Anzahlungen, die du bei den Lieferantenrechnungen erfasst hast. Nimm die Rechnung aus
    dem Lauf, verrechne die Anzahlung und zahle den Rest, oder zahle bewusst trotzdem. Ein Agent kann das nicht für dich
    entscheiden. Eine Anzahlung, die nur auf der Bankzeile gebucht ist, erkennt der Lauf noch nicht, siehe die bekannten Fehler.
    Wurde eine Rechnung trotz erfasster Anzahlung voll bezahlt, steht die Anzahlung noch offen: Verlange das Geld zurück oder
    verrechne sie mit der nächsten Rechnung.
- **With a Saldosteuersatz, VAT you still owe never becomes income.** When a half-year was settled, a debt on 2200 from your old
  books was booked to 3809 as if you had earned it, and a payment to the ESTV booked on 2200 became a cost. Both now go to 2201.
  A flat rate you booked by hand on 3809 is no longer counted twice.

  **If you settled a half-year with such an amount,** take the settlement back in the VAT return («Reverse the settlement») and
  book it again. If that year is closed already, book the amount in the new year: an old debt from 3809 to 2201, a payment to
  the ESTV from 2201 to 3809.
  - Auf Deutsch: **Mit einem Saldosteuersatz wird geschuldete MWST nie mehr zu Ertrag.** Bei der Saldierung eines Halbjahres
    wurde eine Schuld auf 2200 aus der alten Buchhaltung auf 3809 gebucht, als hättest du sie verdient. Eine Zahlung an die
    ESTV, gebucht auf 2200, wurde zu Aufwand. Beides geht jetzt auf 2201. Ein von Hand auf 3809 gebuchter Saldosteuersatz zählt
    nicht mehr doppelt. Hast du ein Halbjahr mit einem solchen Betrag saldiert, storniere die Saldierung in der MWST-Abrechnung
    («Saldierung stornieren») und buche sie neu. Ist das Jahr schon abgeschlossen, buche den Betrag im neuen Jahr um: eine alte
    Schuld von 3809 auf 2201, eine Zahlung an die ESTV von 2201 auf 3809.
- **An opening on the first day of the year refuses last year's income and expenses.** They made last year's result the profit
  of the new year. TILL now names the way: take the last day of the old year as opening date, or a list after the closing entry.
  A migration plan is not covered yet, see the known errors.

  **If you opened a year that way,** take the opening back with a Storno of the same date and book it again. If January is
  locked because its VAT return is filed, date the Storno in an open month of the same year. Your agent can set that date, the
  journal takes today. Then book the opening on the last day of the old year.
  - Auf Deutsch: **Eine Eröffnung am ersten Tag des Jahres lehnt Ertrag und Aufwand des Vorjahres ab.** Sie machten das Ergebnis
    des Vorjahres zum Gewinn des neuen Jahres. TILL nennt jetzt den Weg: Nimm den letzten Tag des alten Jahres als Datum, oder
    eine Liste nach der Abschlussbuchung. Für einen Migrationsplan gilt das noch nicht, siehe die bekannten Fehler. Hast du ein
    Jahr so eröffnet, nimm die Eröffnung mit einem Storno vom gleichen Datum zurück und buche sie neu. Ist der Januar gesperrt,
    weil die MWST-Abrechnung eingereicht ist, datiere das Storno in einen offenen Monat desselben Jahres. Dein Agent kann dieses
    Datum setzen, im Journal gilt das heutige. Buche die Eröffnung danach auf den letzten Tag des alten Jahres.
- **A booking no longer slips into a period that is just being closed.** Two programs can have the same books open, such as TILL
  and your agent. If one booked in the same moment as the other closed a month, marked a VAT return as filed or closed the year,
  the booking still landed there. TILL now looks again before it writes, and refuses the booking.

  **If your agent was booking while you closed a period,** look through its newest bookings in that period. Do not reverse one
  that came too late and enter it again in an open month: that changes nothing in the closed period. If only the month is
  closed, open it again, check the booking and close the month again. After a filed VAT return, compare TILL's return with the
  one you filed and report a difference to the ESTV as a correction. In a closed year, late income or a late expense is missing
  from the result that was carried forward. TILL cannot repair that for you, so ask your accountant.
  - Auf Deutsch: **Keine Buchung rutscht mehr in eine Periode, die gerade geschlossen wird.** Zwei Programme können dieselben
    Bücher offen haben, zum Beispiel TILL und dein Agent. Buchte eines im selben Moment, in dem das andere einen Monat schloss,
    eine MWST-Abrechnung als eingereicht markierte oder das Jahr abschloss, landete die Buchung trotzdem dort. TILL prüft jetzt
    vor dem Schreiben nochmals und lehnt die Buchung ab. Hat dein Agent gebucht, während du eine Periode geschlossen hast, schau
    seine neuesten Buchungen dieser Periode durch. Storniere eine zu späte Buchung nicht, um sie in einem offenen Monat neu zu
    erfassen: Das ändert in der geschlossenen Periode nichts. Ist nur der Monat geschlossen, öffne ihn wieder, prüfe die Buchung
    und schliess den Monat wieder. Ist die MWST-Abrechnung eingereicht, vergleiche die Abrechnung in TILL mit der eingereichten
    und melde der ESTV eine Differenz als Korrektur. Ist das Jahr abgeschlossen, fehlt ein zu später Ertrag oder Aufwand im
    vorgetragenen Ergebnis. Das kann TILL nicht für dich reparieren, frag deine Treuhand.
- **A rule that asks for an own field of the customer now reads the customer.** A condition such as «customer group is not X» on
  an invoice never looked at the contact. So the rule also acted for the customers it should leave out. If TILL cannot answer
  the condition, for example because the field was archived, the rule now does nothing and names the reason. A rule that acted
  until now can therefore fail.

  **If you have such a rule,** look through what it did, on the page «Automations» under «History». After the upgrade, look
  there for «Failed». The page does not show the conditions. Your agent can list them and correct them.
  - Auf Deutsch: **Eine Regel, die nach einem eigenen Feld des Kunden fragt, liest jetzt den Kunden.** Eine Bedingung wie
    «Kundengruppe ist nicht X» bei einer Rechnung schaute den Kontakt nie an. So handelte die Regel auch bei den Kunden, die sie
    auslassen sollte. Kann TILL die Bedingung nicht beantworten, zum Beispiel weil das Feld archiviert ist, macht die Regel
    jetzt nichts und nennt den Grund. Eine Regel, die bisher handelte, kann darum fehlschlagen. Hast du eine solche Regel, schau
    auf der Seite «Automatisierungen» unter «Verlauf» durch, was sie getan hat. Schau dort nach dem Upgrade auch nach
    «Fehlgeschlagen». Die Bedingungen zeigt die Seite nicht. Dein Agent kann sie auflisten und korrigieren.
- **A rule your agent set up on its own asks again when you want to be asked.** Such a rule went on booking by itself after you
  had set the approval level back to «ask». It now files a proposal, and nothing is booked before you approve it. A rule that
  your agent proposed and you approved counts as your own rule. It still acts by itself until you stop it on the page
  «Automations».

  **If your agent set up rules on its own,** look through what they booked since you changed the level. If a rule should act on
  its own again, set that level to «automatic», under Agent, «Permissions».
  - Auf Deutsch: **Eine Regel, die dein Agent selbst angelegt hat, fragt wieder, wenn du gefragt werden willst.** Eine solche
    Regel buchte selbst weiter, nachdem du die Freigabestufe zurück auf «fragen» gestellt hattest. Jetzt legt sie einen
    Vorschlag ab, und gebucht wird erst nach deiner Freigabe. Eine Regel, die dein Agent vorgeschlagen und die du freigegeben
    hast, gilt als deine eigene. Sie handelt weiterhin selbst, bis du sie auf der Seite «Automatisierungen» stoppst. Hat dein
    Agent selbst Regeln angelegt, schau durch, was sie seit der Umstellung gebucht haben. Soll eine Regel wieder selbst handeln,
    stell diese Stufe auf «automatisch», unter Agent, «Berechtigungen».
- **December work billed in January stays on the list of accruals.** If you let TILL propose year-end accruals for recurring
  invoices and mandates (`recurring.year_end_accrual`), the proposal for December disappeared as soon as the January invoice was
  issued. It now stays, also when you already booked the accrual. TILL then refuses to book the same proposal a second time. A
  yearly invoice you issue late, in January for a year from December, is no longer proposed as billed in advance.
  - Auf Deutsch: **Dezemberarbeit, die im Januar verrechnet wird, bleibt in der Liste der Abgrenzungen.** Schlägt TILL dir
    Abgrenzungen für wiederkehrende Rechnungen und Mandate vor (`recurring.year_end_accrual`), verschwand der Vorschlag für den
    Dezember, sobald die Januarrechnung ausgestellt war. Jetzt bleibt er, auch wenn du die Abgrenzung schon gebucht hast.
    Denselben Vorschlag bucht TILL dann kein zweites Mal. Eine Jahresrechnung, die du verspätet im Januar für ein Jahr ab
    Dezember ausstellst, gilt nicht mehr als im Voraus verrechnet.
- **A booking moved to another VAT code moves on the return too.** If you corrected a booked bill to another code of the same
  rate, the return kept the amount under Ziffer 400 instead of 405, or the other way round. The VAT you owe was right all the
  time. If you filed such a period, compare Ziffer 400 and 405 with what TILL shows now.
  - Auf Deutsch: **Eine Buchung mit neuem MWST-Code wechselt auch in der Abrechnung die Ziffer.** Hast du eine gebuchte Rechnung
    auf einen anderen Code mit gleichem Satz korrigiert, blieb der Betrag unter Ziffer 400 statt 405 stehen, oder umgekehrt. Der
    geschuldete Betrag stimmte immer. Hast du eine solche Periode schon eingereicht, vergleiche Ziffer 400 und 405 mit dem, was
    TILL jetzt zeigt.
- **TILL no longer writes a Jahresabstimmung with the figures of the whole year.** It declares only the differences. TILL now
  refuses the file and says so: enter the differences at the ESTV by hand. A first or last VAT period that is shorter or longer
  than usual can be written again through your agent. The button in the VAT return still refuses it.
  - Auf Deutsch: **TILL erstellt keine Jahresabstimmung mit den Zahlen des ganzen Jahres mehr.** Sie deklariert nur die
    Differenzen. TILL lehnt die Datei jetzt ab und sagt es: Erfasse die Differenzen bei der ESTV von Hand. Eine erste oder
    letzte Periode, die kürzer oder länger ist als üblich, erstellt dein Agent wieder als Datei. Der Knopf in der
    MWST-Abrechnung lehnt sie weiterhin ab.

### Known errors

Each was tried with an invented book. Read them before you close 2026.

- **Closing the year of a sole proprietorship.** The close leaves the result on 2970 and your private account on 2850 instead of
  moving both to 2800. Leave the year open: you can keep booking in 2027. Already closed? One entry in the new year moves both
  to 2800.
  - Auf Deutsch: **Jahresabschluss einer Einzelfirma.** Der Abschluss lässt das Ergebnis auf 2970 und dein Privatkonto auf 2850,
    statt beides auf 2800 zu buchen. Lass das Jahr offen: Du kannst 2027 trotzdem weiterbuchen. Schon abgeschlossen? Eine
    Buchung im neuen Jahr bringt beides auf 2800.
- **A first business year longer than twelve months.** The close takes only the calendar year. The result of the earlier months
  stays on the income and expense accounts. Do not close such a year in TILL. You can keep booking.
  - Auf Deutsch: **Ein erstes Geschäftsjahr von mehr als zwölf Monaten.** Der Abschluss nimmt nur das Kalenderjahr. Das Ergebnis
    der Monate davor bleibt auf den Ertrags- und Aufwandkonten. Schliess ein solches Jahr nicht in TILL ab. Du kannst
    weiterbuchen.
- **A VAT return marked as filed locks its months for good.** Afterwards you cannot book depreciation, accruals or a card payout
  with sales of these months. TILL also accepts the mark, and the close of the year, before the period is over. Finish December
  first, then mark the return as filed.
  - Auf Deutsch: **Eine als eingereicht markierte MWST-Abrechnung sperrt ihre Monate endgültig.** Danach kannst du keine
    Abschreibung, keine Abgrenzung und keine Kartenauszahlung mit Verkäufen dieser Monate mehr buchen. TILL nimmt die Markierung
    und den Jahresabschluss auch an, bevor die Periode vorbei ist. Mach zuerst den Dezember fertig und markiere die Abrechnung
    danach.
- **Currency valuation.** It also values foreign currency bills and invoices that are already paid, and so shows a gain or loss
  that does not exist. The list shows one total per account, not single bills. Compare it with what is still open, and do not
  post it if it differs. You can undo a posted valuation in the year-end checklist or through your agent, but only before you
  mark the VAT return as filed or close the year.
  - Auf Deutsch: **Fremdwährungsbewertung.** Sie bewertet auch Lieferanten- und Kundenrechnungen in Fremdwährung, die schon
    bezahlt sind, und zeigt so einen Gewinn oder Verlust, den es nicht gibt. Die Liste zeigt ein Total pro Konto, nicht die
    einzelnen Rechnungen. Vergleich es mit dem, was noch offen ist, und buch nicht, wenn es abweicht. Eine gebuchte Bewertung
    kannst du in der Checkliste zum Jahresabschluss oder über deinen Agenten stornieren, aber nur, bevor du die MWST-Abrechnung
    als eingereicht markierst oder das Jahr abschliesst.
- **Yearly depreciation when your business year does not begin in January.** The run charges up to 31 December, not up to the
  end of your business year. Use the last month of your business year as the period instead, for example 2026-06.
  - Auf Deutsch: **Jährliche Abschreibung, wenn dein Geschäftsjahr nicht im Januar beginnt.** Der Lauf rechnet bis zum 31.
    Dezember statt bis zum Ende deines Geschäftsjahres. Nimm als Periode den letzten Monat deines Geschäftsjahres, zum Beispiel
    2026-06.
- **Stock valuation.** If everything is sold, the old value stays on 1200. Then book the old value from 1200 to your material
  expense by hand. A valuation for an earlier day, posted after a later one, makes the later value wrong. Post valuations in the
  order of their days and compare 1200 with your stock list.
  - Auf Deutsch: **Lagerbewertung.** Ist alles verkauft, bleibt der alte Wert auf 1200. Buch den alten Wert dann von Hand von
    1200 auf deinen Materialaufwand. Eine Bewertung für einen früheren Tag, gebucht nach einer späteren, macht den späteren Wert
    falsch. Buch Bewertungen in der Reihenfolge ihrer Tage und vergleich 1200 mit deiner Lagerliste.
- **Changing the VAT method.** A change without a date also recalculates returns that are still open. Let your agent enter the
  change with its first day.
  - Auf Deutsch: **Wechsel der MWST-Methode.** Ein Wechsel ohne Datum rechnet auch Abrechnungen neu, die noch offen sind. Lass
    deinen Agenten den Wechsel mit seinem ersten Tag erfassen.
- **Deliveries abroad.** TILL takes the VAT code of the item, also for a customer abroad. Change the code on the draft before
  you issue the invoice: EXPORT0 for goods you export, AUSLAND0 for services supplied abroad.
  - Auf Deutsch: **Lieferungen ins Ausland.** TILL nimmt den MWST-Code des Artikels, auch für Kunden im Ausland. Ändere den Code
    im Entwurf, bevor du die Rechnung stellst: EXPORT0 für ausgeführte Ware, AUSLAND0 für Leistungen im Ausland.
- **Joining or leaving the VAT.** TILL refuses VAT on an invoice outside your VAT period. One case slips through: you issue the
  invoice before your first day but deliver after it, or you deliver before your last day but issue the invoice after it. This
  VAT is in no return, and TILL does not warn. When you join, issue such invoices only from your first day on. When you leave,
  issue them by your last day. Goods billed without VAT before you join and delivered afterwards also stay without VAT in TILL.
  Check these invoices by hand.
  - Auf Deutsch: **Eintritt in die MWST und Austritt.** TILL lehnt MWST auf einer Rechnung ausserhalb deiner MWST-Pflicht ab.
    Ein Fall rutscht durch: Du stellst die Rechnung vor dem ersten Tag und lieferst danach, oder du lieferst vor dem letzten Tag
    und stellst die Rechnung danach. Diese MWST steht in keiner Abrechnung, und TILL warnt nicht. Stell solche Rechnungen beim
    Eintritt erst ab dem ersten Tag, beim Austritt bis zum letzten Tag. Ware, die vor dem Eintritt ohne MWST verrechnet und
    danach geliefert wird, bleibt in TILL ebenfalls ohne MWST. Prüf diese Rechnungen von Hand.
- **A copy of a cancelled invoice.** It loses the link to its order or project, so the same work can be billed twice. Create the
  new invoice from the order or project instead.
  - Auf Deutsch: **Kopie einer stornierten Rechnung.** Sie verliert die Verbindung zu Auftrag oder Projekt, und dieselbe Arbeit
    kann zweimal verrechnet werden. Erstell die neue Rechnung aus dem Auftrag oder Projekt.
- **An advance to a supplier that is booked only on its bank line.** The payment run does not ask about it and pays the next
  bill in full. Before a run, look at the supplier's open credit and at account 1190. Take the bill out of the run, or pay only
  the rest.
  - Auf Deutsch: **Eine Anzahlung an einen Lieferanten, die nur auf der Bankzeile gebucht ist.** Der Zahlungslauf fragt nicht
    danach und zahlt die nächste Rechnung voll. Schau vor einem Lauf auf das offene Guthaben beim Lieferanten und auf das Konto
    1190. Nimm die Rechnung aus dem Lauf oder zahle nur den Rest.
- **Opening through a migration plan.** It still accepts last year's income and expenses on the first day of the year. Give it a
  balance list after the closing entry.
  - Auf Deutsch: **Eröffnung über einen Migrationsplan.** Er nimmt Ertrag und Aufwand des Vorjahres am ersten Tag des Jahres
    weiterhin an. Gib ihm eine Saldenliste nach der Abschlussbuchung.

## [1.0.0-beta.11.2] - 2026-12-30

A small release with two repairs, cut from 1.0.0-beta.11.1. Please upgrade: the first error can lose bookings,
the second puts VAT on the papers of a company without VAT. If your company is liable for VAT all year, the
second one does not concern you. No database upgrade: the schema generation stays at 33. Nothing to switch on,
and no booking is changed.

### Fixed

- **Copying your books into a test environment no longer puts later bookings at risk.** This concerns you if
  you copied your books while TILL was running, with «Umgebung erstellen» or by refreshing an environment.
  After that, the running TILL no longer kept other programs away from its latest bookings. If a second
  program then opened the same books, such as your agent through `till mcp`, two things could go wrong.
  Bookings made after the copy could be gone when TILL crashed or was stopped by force. And when both
  programs booked, some of those bookings could be lost even if you closed TILL properly, without any
  message. Every version up to 1.0.0-beta.11.1 has the error. Without such a copy nothing was at risk.

  Before you upgrade: if you made a copy and TILL has been running since, close it properly first. If a
  second program was open after a copy, look through your newest bookings and invoices. The repair keeps
  bookings from getting lost, but it cannot bring back one that is gone.
  - Auf Deutsch: **Das Kopieren deiner Bücher in eine Testumgebung gefährdet keine späteren Buchungen
    mehr.** Das betrifft dich, wenn du deine Bücher bei laufendem TILL kopiert hast, mit «Umgebung
    erstellen» oder beim Auffrischen einer Umgebung. Danach hielt das laufende TILL andere Programme nicht
    mehr von seinen neusten Buchungen fern. Öffnete ein zweites Programm dieselben Bücher, etwa dein Agent
    über `till mcp`, konnten Buchungen nach der Kopie weg sein, wenn TILL abstürzte oder hart beendet
    wurde. Buchten beide Programme, konnten Buchungen auch dann fehlen, wenn du TILL normal geschlossen
    hast, und zwar ohne Meldung. Den Fehler haben alle Versionen bis 1.0.0-beta.11.1. Ohne eine solche
    Kopie bestand keine Gefahr. Hast du kopiert und TILL läuft seither, schliesse es vor dem Upgrade
    normal. War nach der Kopie ein zweites Programm offen, schau deine neusten Buchungen und Rechnungen
    durch. Eine verlorene Buchung bringt das Upgrade nicht zurück.
- **A company without VAT no longer issues invoices with VAT.** Until now, a line with a VAT code, for example
  from the article, put VAT on the issued invoice and booked it on account 2200, although you told TILL that
  your company is not liable. A supplier bill with a code booked input VAT on 1170 or 1171. Every version up to
  1.0.0-beta.11.1 has the error. Now TILL refuses such an invoice or bill, and «MWST korrigieren» with a VAT
  code, names the first line and books nothing. The day of the supply decides: an invoice you write in January
  for work done in December is judged by the December day. The price TILL sends to your shop has no VAT on top
  either. Credit notes and voids still take back the VAT an older invoice or bill has booked.

  **When TILL refuses:** choose «Keine MWST» on every line supplied on a day without VAT duty. In an invoice you
  write by hand, «Datum» at the top is the day of the supply. On a supplier bill, enter the amount including
  VAT. If a recurring invoice is refused, its draft waits and Pendenzen shows it: correct the draft and the
  recurring invoice.

  **If your company is not liable and will not be soon:** take the VAT code off your articles and send them to
  your shop once more. Write open offers anew, and orders from which nothing is delivered or billed yet, because
  they still show the VAT. If an order is already delivered or billed in part, keep it and choose «Keine MWST» on
  its invoices.

  **If your company joins the VAT or leaves it on 1 January,** do not do that, but these steps:
  1. Leave the codes on your articles, offers, orders and recurring invoices.
  2. By 31 December, bill everything supplied by then, also from orders delivered in part, and enter the supplier
     bills for it. If you join, choose «Keine MWST» on every line. If you leave, keep the codes.
  3. On 1 January, before the first invoice, let your agent enter the change with that date, and approve its
     proposal: the change counts only then. If your company never had VAT, the approval also creates the
     standard VAT codes. Not earlier, because the till follows at once, and after a leave your articles bring no
     code any more. Not in the Studio, because it has no field for the day, and the change then counts for all
     past days too. If that has happened, do not simply add the date, because that can no longer be put right.
     The Studio cannot set the company back either. Let your agent first set it back to what it was, without a
     date, and approve that. Only then let it enter the change with its date.
  4. Then send your articles to the shop, because it keeps the last price.
  5. If you join, write offers without VAT codes anew, and give recurring invoices without codes one. For an order
     without codes, choose «Rest streichen» or cancel it, and write the rest as a new order.

  If something supplied before 1 January is billed only after it, TILL needs the day of the supply. Goods
  delivered from an order bring it along. For anything else, set «Datum» on the invoice or «Leistungsdatum» on the
  supplier bill to that day. Then choose «Keine MWST» if you have joined, or keep the code if you have left. An
  order without codes gives no invoice once you are liable: write that one by hand. The order stays open, so do
  not bill it again.

  Two more cases. If you supply a service from an older order only after a leave, set «Datum» on its invoice to
  the day of the supply and choose «Keine MWST». «Datum» shows today, but it counts only once you change it: for
  today, pick another day and then today. If a service period runs past 1 January, write two invoices by hand,
  one for each side, and do not bill that service from its order again.
  - Auf Deutsch: **Eine Firma ohne MWST stellt keine Rechnungen mit MWST mehr aus.** Bisher setzte eine Zeile mit
    MWST-Code, zum Beispiel vom Artikel, die MWST auf die Rechnung und buchte sie auf Konto 2200, obwohl du TILL
    gesagt hast, dass deine Firma nicht MWST-pflichtig ist. Eine Lieferantenrechnung mit Code buchte Vorsteuer auf
    1170 oder 1171. Den Fehler haben alle Versionen bis 1.0.0-beta.11.1. Jetzt lehnt TILL eine solche Rechnung oder
    Lieferantenrechnung ab, ebenso «MWST korrigieren» mit einem MWST-Code, nennt die erste Zeile und bucht nichts.
    Es zählt der Tag der Leistung: Eine Rechnung vom Januar für Arbeit im Dezember wird nach dem Tag im Dezember
    beurteilt. Auch der Preis, den TILL an deinen Shop sendet, enthält keine MWST mehr. Gutschriften und Stornos
    nehmen die MWST weiterhin zurück, die eine ältere Rechnung oder Lieferantenrechnung gebucht hat.

    **Wenn TILL ablehnt:** Wähl «Keine MWST» auf jeder Zeile, die an einem Tag ohne MWST-Pflicht geleistet wurde.
    In einer Rechnung von Hand ist «Datum» oben der Tag der Leistung. Gib bei einer Lieferantenrechnung den
    Betrag mit MWST ein. Wird eine Serienrechnung abgelehnt, wartet ihr Entwurf und erscheint in den Pendenzen:
    Korrigiere den Entwurf und die Serie.

    **Ist deine Firma nicht pflichtig und wird es auch nicht bald:** Nimm den MWST-Code von deinen Artikeln und
    sende sie noch einmal an den Shop. Schreib offene Offerten neu, ebenso Aufträge, aus denen noch nichts
    geliefert oder verrechnet ist, denn sie zeigen die MWST noch. Ist ein Auftrag schon zum Teil geliefert oder
    verrechnet, behalte ihn und wähl «Keine MWST» auf seinen Rechnungen.

    **Wird deine Firma auf den 1. Januar pflichtig oder endet die Pflicht dann,** mach das nicht, sondern diese
    Schritte:
    1. Lass die Codes auf Artikeln, Offerten, Aufträgen und Serienrechnungen.
    2. Verrechne bis 31. Dezember alles, was bis dann geleistet ist, auch aus Aufträgen, die erst zum Teil
       geliefert sind, und erfasse die Lieferantenrechnungen dafür. Wirst du pflichtig, wähl auf jeder Zeile
       «Keine MWST». Endet die Pflicht, lass die Codes stehen.
    3. Lass deinen Agenten die Änderung am 1. Januar vor der ersten Rechnung eintragen, mit diesem Datum, und
       genehmige seinen Vorschlag: Erst dann gilt sie. Hatte deine Firma noch nie MWST, legt die Genehmigung
       auch die Standard-MWST-Codes an. Nicht früher, denn die Kasse folgt sofort, und nach dem Ende der Pflicht
       bringen deine Artikel keinen Code mehr mit. Nicht im Studio, denn dort gibt es kein Feld für den Tag, und
       die Änderung gilt dann auch für alle vergangenen Tage. Ist das schon passiert, trag das Datum nicht
       einfach nach, denn das lässt sich nicht mehr korrigieren. Auch zurückstellen kann das Studio die Firma
       nicht. Lass deinen Agenten sie zuerst ohne Datum auf den alten Stand zurückstellen und genehmige das.
       Erst danach lass ihn die Änderung mit ihrem Datum eintragen.
    4. Sende danach deine Artikel an den Shop, denn er behält den letzten Preis.
    5. Wirst du pflichtig, schreib Offerten ohne MWST-Codes neu und gib Serienrechnungen ohne Code einen. Bei einem
       Auftrag ohne Codes wähl «Rest streichen» oder storniere ihn, und schreib den Rest als neuen Auftrag.

    Verrechnest du etwas erst nach dem 1. Januar, das vorher geleistet wurde, braucht TILL den Tag der Leistung.
    Ware, die aus einem Auftrag geliefert ist, bringt ihn mit. Setz ihn sonst bei «Datum» auf der Rechnung oder bei
    «Leistungsdatum» auf der Lieferantenrechnung. Wähl dann «Keine MWST», wenn du pflichtig geworden bist, oder
    lass den Code, wenn die Pflicht geendet hat. Ein Auftrag ohne Codes gibt keine Rechnung mehr, sobald du
    pflichtig bist: Schreib diese von Hand. Der Auftrag bleibt offen, verrechne ihn nicht noch einmal.

    Zwei weitere Fälle. Leistest du eine Dienstleistung aus einem älteren Auftrag erst nach dem Ende der
    Pflicht, setz auf ihrer Rechnung «Datum» auf den Tag der Leistung und wähl «Keine MWST». «Datum» zeigt heute
    an, zählt aber erst, wenn du es änderst: Wähl für heute zuerst einen anderen Tag und dann heute. Reicht ein
    Leistungszeitraum über den 1. Januar, schreib zwei Rechnungen von Hand, eine für jede Seite, und verrechne
    diese Leistung nicht noch einmal aus dem Auftrag.

### Known errors in this version

- **A company without VAT can still see or book VAT in some places.** The repair comes with the next beta.
  - Offers and orders show the VAT when a line has a code. The invoice comes to less.
  - Bookings from a bank line, expense claims, supplier credits without a bill, imported payouts, bookings by
    hand and cash book entries book the VAT of a code you choose. Choose none there, and take it off your bank
    rules, expense categories and the set-up of the payout import.
  - The till follows a change of the VAT duty as soon as it is entered, not from its first day.
  - TILL takes only 1 January as the first day of a change. If yours is another day, ask your accountant before
    you enter anything.
  - After your company has left the VAT, an invoice or supplier bill with VAT that you enter then for an earlier
    supply is in no VAT return of TILL, and no warning says so. Add that VAT to your last return by hand.
  - After your company has left the VAT, an invoice for an earlier supply goes out without VAT when its line has
    no VAT code, and no warning says so. Check the code on every such line before you issue it.
  - After your company has left the VAT, two things still book VAT: a line with a VAT code whose service period
    runs past that day, and a reminder fee for an invoice with VAT. Bill such a period with two invoices, and set
    the fee to 0.
  - Shipping of an order that is billed only in part without VAT stops the next invoice of that order. This
    happens with the setting that bills shipping with each invoice, when you billed only a part of it, or when
    you credited a part of it. TILL asks for a reason, and the Studio has no field for it. Delete that draft and
    write an invoice by hand for the rest, with the shipping that is still due. The order then stays open, so do
    not bill it again.
  - Auf Deutsch: **Eine Firma ohne MWST kann an einigen Stellen noch MWST sehen oder buchen.** Die Korrektur
    kommt mit der nächsten Beta.
    - Offerten und Aufträge zeigen die MWST, wenn eine Zeile einen Code hat. Die Rechnung fällt tiefer aus.
    - Buchungen aus einer Bankzeile, Spesen, Lieferantengutschriften ohne Rechnung, importierte Auszahlungen,
      Buchungen von Hand und Kassenbuch-Einträge buchen die MWST eines Codes, den du wählst. Wähl dort keinen und
      nimm ihn bei deinen Buchungsregeln, Spesenkategorien und der Einrichtung des Auszahlungs-Imports weg.
    - Die Kasse folgt einer Änderung der MWST-Pflicht, sobald sie eingetragen ist, und nicht erst ab ihrem Tag.
    - TILL nimmt nur den 1. Januar als ersten Tag einer Änderung. Ist es bei dir ein anderer Tag, frag deinen
      Treuhänder, bevor du etwas einträgst.
    - Hat die MWST-Pflicht deiner Firma geendet, fehlt eine Rechnung oder Lieferantenrechnung mit MWST, die du erst
      dann für eine frühere Leistung erfasst, in jeder MWST-Abrechnung von TILL, und keine Warnung sagt es. Zähl
      diese MWST in deiner letzten Abrechnung von Hand dazu.
    - Hat die MWST-Pflicht deiner Firma geendet, geht eine Rechnung für eine frühere Leistung ohne MWST hinaus,
      wenn ihre Zeile keinen MWST-Code hat, und keine Warnung sagt es. Prüf den Code auf jeder solchen Zeile,
      bevor du sie ausstellst.
    - Hat die MWST-Pflicht deiner Firma geendet, buchen zwei Dinge noch MWST: eine Zeile mit MWST-Code, deren
      Leistungszeitraum über diesen Tag hinausgeht, und eine Mahngebühr zu einer Rechnung mit MWST. Verrechne einen
      solchen Zeitraum mit zwei Rechnungen und setz die Gebühr auf 0.
    - Versandkosten eines Auftrags, die nur zum Teil ohne MWST verrechnet sind, halten die nächste Rechnung aus
      diesem Auftrag auf. Das passiert mit der Einstellung, die sie mit jeder Rechnung verrechnet, wenn du nur
      einen Teil davon verrechnet hast oder wenn du einen Teil davon gutgeschrieben hast. TILL fragt nach einem
      Grund, und im Studio gibt es dafür kein Feld. Lösch diesen Entwurf und schreib für den Rest eine Rechnung
      von Hand, mit den Versandkosten, die noch offen sind. Der Auftrag bleibt danach offen, verrechne ihn nicht
      noch einmal.
- **Closing a month does not tell you about waiting proposals.** The month-end checklist and the VAT return
  leave out what your agent proposed and nobody has decided yet. A supplier bill that still waits can be
  missing from a return you mark as filed, and after that it can no longer be approved into that period.
  Approve or reject every waiting proposal before you close a month or mark a return as filed.
  - Auf Deutsch: **Der Monatsabschluss meldet offene Vorschläge nicht.** Die Checkliste zum Monatsende und
    die MWST-Abrechnung lassen weg, was dein Agent vorgeschlagen hat und noch niemand entschieden hat. Eine
    wartende Lieferantenrechnung kann so in einer Abrechnung fehlen, die du als eingereicht markierst, und
    lässt sich danach nicht mehr in diese Periode buchen. Genehmige alle offenen Vorschläge oder lehne
    sie ab, bevor du einen Monat abschliesst oder eine Abrechnung als eingereicht markierst.

### VAT that is booked already

- **A company without VAT may have booked VAT with an older version. So you find it and put it right.** If your
  company joins the VAT soon, do it before that day. If it is liable today, or no longer liable but was before,
  go through the steps with your accountant first: a correction then changes a VAT return.

  **To find it:** open the Kontoblatt of accounts 2200, 1170 and 1171 under Berichte and set «Von» to the day you
  started with TILL. At first it shows the current business year only. If your company was never liable, the
  lines there come from this error, except tax on services from abroad, which you may owe.

  **To put it right,** as long as no year is closed and no VAT return is filed:
  - An issued invoice: if the customer has paid it, reverse the payment first. Create a credit note for the
    whole invoice, issue it, then issue a new invoice with «Keine MWST» and the same supply date. Write it by
    hand, also when the first one came from an order: this part of the order stays billed, so do not deliver or
    bill it again. Send your customer both and write that they revoke and replace the first invoice, which the
    credit note names. Then record the payment on the new invoice. What the customer paid too much is the VAT,
    and you owe it to them.
  - A supplier bill: open the bill and choose «MWST korrigieren», then «Keine MWST». That also works when it is
    paid. If TILL refuses, for example because the bill has several lines, first check that its month is open.
    Then reverse its payment, void it, enter it again without a VAT code and record the payment again.
  - Any other line: reverse the booking and book it again without a VAT code.

  Corrections carry the day you make them, so the old balance stays in a month that is already closed. The
  exception is a booking or payment that came from a bank line: you reverse it under Bank, and TILL does that
  on its original day, so its month must be open. If a year is closed, a return is filed or the three accounts
  do not come to zero, ask your accountant or the tax office (ESTV) before you correct anything.

  Who shows VAT without being entitled to it owes it, unless the customer gets a written document that names
  the first invoice and revokes it, or you can show that the federal government lost no tax, for example
  because the customer deducted none (MWSTG Art. 27, ESTV MWST-Info 16, section 2.5). That goes for sales in
  your shop with VAT on the receipt too.
  - Auf Deutsch: **Eine Firma ohne MWST kann mit einer älteren Version MWST gebucht haben. So findest du sie und
    bringst es in Ordnung.** Wird deine Firma bald MWST-pflichtig, mach es vor diesem Tag. Ist sie heute pflichtig,
    oder war sie es früher, geh die Schritte zuerst mit deinem Treuhänder durch: Eine Korrektur ändert dann eine
    MWST-Abrechnung.

    **So findest du es:** Öffne unter «Berichte» das Kontoblatt der Konten 2200, 1170 und 1171 und setz «Von» auf
    den Tag, an dem du mit TILL begonnen hast. Es zeigt zuerst nur das laufende Geschäftsjahr. War deine Firma nie
    pflichtig, kommen die Zeilen dort von diesem Fehler, ausser der Steuer auf Leistungen aus dem Ausland, die du
    schulden kannst.

    **So bringst du es in Ordnung,** solange kein Jahr abgeschlossen und keine Abrechnung eingereicht ist:
    - Eine ausgestellte Rechnung: Hat der Kunde sie bezahlt, storniere zuerst die Zahlung. Erstelle eine
      Gutschrift über die ganze Rechnung, stell sie aus und stell dann eine neue Rechnung mit «Keine MWST» und
      dem gleichen Leistungsdatum aus. Schreib sie von Hand, auch wenn die erste aus einem Auftrag kam: Dieser
      Teil des Auftrags bleibt verrechnet, liefere und verrechne ihn nicht noch einmal. Schick deinem Kunden
      beide und schreib dazu, dass sie die erste Rechnung widerrufen und ersetzen. Die Gutschrift nennt deren
      Nummer. Erfasse danach die Zahlung auf der neuen Rechnung. Was der Kunde zu viel bezahlt hat, ist die
      MWST, und die schuldest du ihm.
    - Eine Lieferantenrechnung: Öffne die Rechnung und wähl «MWST korrigieren», dann «Keine MWST». Das geht auch,
      wenn sie bezahlt ist. Lehnt TILL das ab, zum Beispiel weil die Rechnung mehrere Zeilen hat, schau zuerst, ob
      ihr Monat offen ist. Storniere dann ihre Zahlung, storniere die Rechnung, erfasse sie ohne MWST-Code neu und
      erfasse die Zahlung wieder.
    - Jede andere Zeile: Storniere die Buchung und buche sie ohne MWST-Code neu.

    Korrekturen tragen das Datum, an dem du sie machst. In einem abgeschlossenen Monat bleibt der alte Saldo also
    stehen. Ausgenommen ist, was aus einer Bankzeile kommt: Eine solche Buchung oder Zahlung stornierst du
    unter Bank, und TILL bucht das auf ihren ursprünglichen Tag. Ihr Monat muss dafür offen sein. Ist ein Jahr
    abgeschlossen, eine Abrechnung eingereicht oder kommen die drei Konten nicht auf null, frag deinen
    Treuhänder oder die ESTV, bevor du etwas korrigierst.

    Wer MWST ausweist, ohne dazu berechtigt zu sein, schuldet sie. Das gilt nicht, wenn der Kunde ein
    schriftliches Dokument bekommt, das auf die erste Rechnung verweist und sie widerruft, oder wenn du
    glaubhaft machst, dass dem Bund keine Steuer entgangen ist, etwa weil der Kunde keine Vorsteuer abgezogen
    hat (MWSTG Art. 27, ESTV MWST-Info 16, Ziffer 2.5). Das gilt auch für Verkäufe in deinem Shop mit MWST auf
    der Quittung.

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
