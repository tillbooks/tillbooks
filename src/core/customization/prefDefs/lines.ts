/**
 * D215 (owner, 20.11.2026), the LINES area: how the one transaction line (the Buchungszeile) looks and acts on
 * Bank, Pendenzen and the Übersicht's Vorschläge for one person.
 *
 * The owner's picks are the defaults (direction B "Buchungssatz", the rare actions as icons, "Als Regel speichern"
 * in the rule dropdown only); every lost option stays a value (D172). All `person` scope: a Treuhänder who switches
 * mandates keeps the look they chose. The engine reads none of it: the Studio draws the line, and an agent books
 * through `book_bank_line` whatever a person's line looks like.
 */

import type { PrefArea, PrefDef } from './types.js';

const LINES: PrefArea = { id: 'lines', label: { en: 'Transaction lines', 'de-CH': 'Buchungszeilen' } };

export const LINES_PREFS: readonly PrefDef[] = [
  {
    // D215 point 1: the open line. `ledger` (B): the booking text and the rule dropdown on the row line, the legs
    // Soll | Haben | MWST | Betrag under it. `fields` (A): the D195 row editor (account and MWST as fields in the
    // row). `sheet` (C): the line opens in the detail area beside or under the list.
    key: 'lines.layout',
    schema: { type: 'enum', values: ['ledger', 'fields', 'sheet'] },
    default: 'ledger',
    scope: 'person',
    area: LINES,
    label: { en: 'Open line', 'de-CH': 'Offene Zeile' },
    description: {
      en: 'How an opened bank line shows: as its booking (Soll and Haben under the row), as fields in the row, or in a panel beside the list.',
      'de-CH': 'Wie eine geöffnete Bankzeile aussieht: als Buchungssatz (Soll und Haben unter der Zeile), als Felder in der Zeile oder in einem Bereich neben der Liste.',
    },
    valueLabels: {
      ledger: { en: 'Booking (Soll and Haben)', 'de-CH': 'Buchungssatz' },
      fields: { en: 'Fields in the row', 'de-CH': 'Felder in der Zeile' },
      sheet: { en: 'Panel beside the list', 'de-CH': 'Bereich neben der Liste' },
    },
  },
  {
    // D215 point 4: the rare actions of an open line (Beleg, Abgleichen, offene Rechnung, Ignorieren, Agent fragen).
    key: 'lines.rare_actions',
    schema: { type: 'enum', values: ['icons', 'menu'] },
    default: 'icons',
    scope: 'person',
    area: LINES,
    label: { en: 'Rare actions', 'de-CH': 'Seltene Aktionen' },
    description: {
      en: 'The rare actions of an opened line: as icons under the facts, their words when you point, or all in the ⋯ menu.',
      'de-CH': 'Die seltenen Aktionen einer geöffneten Zeile: als Symbole unter den Angaben, ihr Wort beim Zeigen, oder alle im ⋯ Menü.',
    },
    valueLabels: {
      icons: { en: 'Icons', 'de-CH': 'Symbole' },
      menu: { en: 'In the menu', 'de-CH': 'Im Menü' },
    },
  },
  {
    // D215 point 5: where "Als Regel speichern" lives. `dropdown`: "Neue Regel aus dieser Zeile" in the rule
    // dropdown only. `star`: D207's one-click star beside the check as well.
    key: 'lines.rule_save',
    schema: { type: 'enum', values: ['dropdown', 'star'] },
    default: 'dropdown',
    scope: 'person',
    area: LINES,
    label: { en: 'Save as a rule', 'de-CH': 'Als Regel speichern' },
    description: {
      en: 'Where a line becomes a booking rule: only in its rule list, or also with a star beside the check.',
      'de-CH': 'Wo eine Zeile zur Buchungsregel wird: nur in ihrer Regelliste, oder auch mit einem Stern neben dem Haken.',
    },
    valueLabels: {
      dropdown: { en: 'In the rule list', 'de-CH': 'In der Regelliste' },
      star: { en: 'Star beside the check', 'de-CH': 'Stern neben dem Haken' },
    },
  },
  {
    // D216 point 1 (Z1, owner, 20.11.2026, version B): the closed rows' columns. `content`: every column as wide as its
    // longest entry, one shared grid per list. `ratio`: D215's fixed shares of the width.
    key: 'lines.columns',
    schema: { type: 'enum', values: ['content', 'ratio'] },
    default: 'content',
    scope: 'person',
    area: LINES,
    label: { en: 'Column widths', 'de-CH': 'Spaltenbreiten' },
    description: {
      en: 'Every column as wide as its longest entry, or fixed shares of the width.',
      'de-CH': 'Jede Spalte so breit wie ihr längster Eintrag, oder feste Anteile der Breite.',
    },
    valueLabels: {
      content: { en: 'As wide as the content', 'de-CH': 'So breit wie der Inhalt' },
      ratio: { en: 'Fixed shares', 'de-CH': 'Feste Anteile' },
    },
  },
  {
    // D216 point 1 (Z1, version B): where the free space of a row goes when the columns fit their content.
    key: 'lines.spare_space',
    // UI pilot (21.11.2026): `text` gives the free space to the bank's text. Pendenzen uses it while a person keeps the
    // default (the owner's pick there); Bank keeps `end`.
    schema: { type: 'enum', values: ['end', 'before_amount', 'text'] },
    default: 'end',
    scope: 'person',
    area: LINES,
    label: { en: 'Free space in a row', 'de-CH': 'Freier Platz in der Zeile' },
    description: {
      en: 'The free space of a row at its end, before the amount so amounts and actions stay at the right edge, or in the bank text.',
      'de-CH': 'Der freie Platz einer Zeile an ihrem Ende, vor dem Betrag, damit Beträge und Aktionen am rechten Rand stehen, oder im Bank-Text.',
    },
    valueLabels: {
      end: { en: 'At the end', 'de-CH': 'Am Ende' },
      before_amount: { en: 'Before the amount', 'de-CH': 'Vor dem Betrag' },
      text: { en: 'In the bank text', 'de-CH': 'Im Bank-Text' },
    },
  },
  {
    // D262 round 3 (the review of 05.12.2026, "text is cut while the row has free room"): while the free space goes to
    // the text, which column gives way first when a row is full. `account`: "Buchen auf" yields first (down to 8rem),
    // the counterparty and the booking text keep their whole width as long as they can, no cap on either.
    // `text`: the earlier order (the text yields first, the name capped at 15rem, the account at 22.5rem).
    key: 'lines.cut_first',
    schema: { type: 'enum', values: ['account', 'text'] },
    default: 'account',
    scope: 'person',
    area: LINES,
    label: { en: 'When a row is full, shorten first', 'de-CH': 'Wenn die Zeile voll ist, zuerst kürzen' },
    description: {
      en: 'Which column gives way first when a row has no room left: the account it books to (the name and the booking text stay whole), or the booking text.',
      'de-CH': 'Welche Spalte zuerst nachgibt, wenn eine Zeile keinen Platz mehr hat: das Konto, auf das sie bucht (Name und Buchungstext bleiben ganz), oder der Buchungstext.',
    },
    valueLabels: {
      account: { en: 'The account', 'de-CH': 'Das Konto' },
      text: { en: 'The booking text', 'de-CH': 'Den Buchungstext' },
    },
  },
  {
    // D262 round 3, item 1 (the coordinator's width check, 05.12.2026: «Auf 6200 Fahrzeug- und Trans…» cut at 1512 while
    // the row had room): where "Buchen auf" finds its room. `spare` (the default): the room no content uses goes to
    // it. The actions column is as wide as the most buttons a line of the list shows (never the filtered rows alone, so
    // a filter moves no column), the date's head ends with its dates and reaches over the empty mark column before
    // them, and a rule that books one account shows that account ("6200 Fahrzeugaufwand"), as an agent's proposal
    // does, because the head already says "auf". `kept`: every column keeps its reserve (actions room for every
    // button, the date as wide as its head, the rule's full name "Auf 6200 Fahrzeugaufwand").
    key: 'lines.account_room',
    schema: { type: 'enum', values: ['spare', 'kept'] },
    default: 'spare',
    scope: 'person',
    area: LINES,
    label: { en: 'Room for "Book to"', 'de-CH': 'Platz für «Buchen auf»' },
    description: {
      en: 'Whether "Book to" gets the room nothing else uses: the actions only as wide as their buttons, the date head over the empty column before the dates, and a rule\'s account without the leading "To". Or every column keeps its reserve.',
      'de-CH': 'Ob «Buchen auf» den Platz bekommt, den nichts sonst braucht: die Aktionen nur so breit wie ihre Knöpfe, der Kopf «Datum» über der leeren Spalte vor dem Datum, das Konto einer Regel ohne das «Auf» davor. Oder jede Spalte behält ihre Reserve.',
    },
    valueLabels: {
      spare: { en: 'Give it the spare room', 'de-CH': 'Den freien Platz geben' },
      kept: { en: 'Every column keeps its reserve', 'de-CH': 'Jede Spalte behält ihre Reserve' },
    },
  },
  {
    // D216 point 2 (Z2, version B, amends D215 point 4): where the rare actions of an open line sit (Beleg,
    // Abgleichen, Ignorieren). `actions_column`: in the actions column under the row's three buttons. `menu`: all
    // in the row's ⋯ menu. `bottom_left`: under the facts.
    key: 'lines.rare_place',
    schema: { type: 'enum', values: ['actions_column', 'menu', 'bottom_left'] },
    default: 'actions_column',
    scope: 'person',
    area: LINES,
    label: { en: 'Place of the rare actions', 'de-CH': 'Ort der seltenen Aktionen' },
    description: {
      en: 'Where an opened line shows Beleg, Abgleichen and Ignorieren: under the row buttons, in the ⋯ menu, or under the facts.',
      'de-CH': 'Wo eine geöffnete Zeile Beleg, Abgleichen und Ignorieren zeigt: unter den Knöpfen der Zeile, im ⋯ Menü oder unter den Angaben.',
    },
    valueLabels: {
      actions_column: { en: 'Under the row buttons', 'de-CH': 'Unter den Knöpfen' },
      menu: { en: 'In the menu', 'de-CH': 'Im Menü' },
      bottom_left: { en: 'Under the facts', 'de-CH': 'Unter den Angaben' },
    },
  },
  {
    // D216 point 3 (Z3, version B): on a phone a row is two lines; where its actions sit.
    key: 'lines.phone_actions',
    schema: { type: 'enum', values: ['under_amount', 'centred'] },
    default: 'under_amount',
    scope: 'person',
    area: LINES,
    label: { en: 'Actions on the phone', 'de-CH': 'Aktionen auf dem Telefon' },
    description: {
      en: 'On a phone, a row\'s actions on its second line under the amount, or to the right across both lines.',
      'de-CH': 'Auf dem Telefon die Aktionen einer Zeile in ihrer zweiten Zeile unter dem Betrag, oder rechts über beide Zeilen.',
    },
    valueLabels: {
      under_amount: { en: 'Under the amount', 'de-CH': 'Unter dem Betrag' },
      centred: { en: 'Right, across both lines', 'de-CH': 'Rechts, über beide Zeilen' },
    },
  },
  {
    // D262 round 2 (the owner: "where's the booking text?"): on a phone a closed row's second line. `text`: the account
    // yields, so the booking text keeps a share of the line; `account`: the account first, the text only when a word
    // of it still fits beside it (the Z3 line).
    key: 'lines.phone_meta',
    schema: { type: 'enum', values: ['text', 'account'] },
    default: 'text',
    scope: 'person',
    area: LINES,
    label: { en: 'Second line on the phone', 'de-CH': 'Zweite Zeile auf dem Telefon' },
    description: {
      en: 'On a phone, a row\'s second line: the account and the booking text side by side, or the account in full and the text only when it still fits.',
      'de-CH': 'Auf dem Telefon die zweite Zeile einer Zeile: Konto und Buchungstext nebeneinander, oder das Konto ganz und der Text nur, wenn er noch Platz hat.',
    },
    valueLabels: {
      text: { en: 'Account and text', 'de-CH': 'Konto und Text' },
      account: { en: 'Account first', 'de-CH': 'Konto zuerst' },
    },
  },
  {
    // D216 point 4 (Z5): the pick boxes on a phone only in a select mode, or always.
    key: 'lines.phone_select',
    schema: { type: 'enum', values: ['mode', 'always'] },
    default: 'mode',
    scope: 'person',
    area: LINES,
    label: { en: 'Pick boxes on the phone', 'de-CH': 'Kästchen auf dem Telefon' },
    description: {
      en: 'On a phone, the boxes to pick rows only after you tap Auswählen, or always.',
      'de-CH': 'Auf dem Telefon die Kästchen zum Auswählen erst nach «Auswählen», oder immer.',
    },
    valueLabels: {
      mode: { en: 'Only in select mode', 'de-CH': 'Nur im Auswahlmodus' },
      always: { en: 'Always', 'de-CH': 'Immer' },
    },
  },
  {
    // D216 point 6 (Z7, version A): a rule that changed since the Vorschlag. `glyph`: its own glyph before the date,
    // the words on hover. `word`: the word "geändert" after the account.
    key: 'lines.stale_mark',
    schema: { type: 'enum', values: ['glyph', 'word'] },
    default: 'glyph',
    scope: 'person',
    area: LINES,
    label: { en: 'Changed rule', 'de-CH': 'Geänderte Regel' },
    description: {
      en: 'A rule that changed since the suggestion: one sign before the date with its words when you point, or the word after the account.',
      'de-CH': 'Eine Regel, die sich seit dem Vorschlag geändert hat: ein Zeichen vor dem Datum, die Worte beim Zeigen, oder das Wort nach dem Konto.',
    },
    valueLabels: {
      glyph: { en: 'Sign before the date', 'de-CH': 'Zeichen vor dem Datum' },
      word: { en: 'Word after the account', 'de-CH': 'Wort nach dem Konto' },
    },
  },
  {
    // D216 point 15 (W6): saving a rule from the line ("Neue Regel aus dieser Zeile") offers a comment to the agent
    // first (`ask`), or saves at once as before (`off`).
    key: 'lines.rule_note',
    schema: { type: 'enum', values: ['ask', 'off'] },
    default: 'ask',
    scope: 'person',
    area: LINES,
    label: { en: 'Comment when saving a rule', 'de-CH': 'Kommentar beim Speichern einer Regel' },
    description: {
      en: 'A new rule from a line first offers a comment to the agent, or is saved at once without one.',
      'de-CH': 'Eine neue Regel aus einer Zeile bietet zuerst einen Kommentar an den Agenten an, oder wird sofort ohne gespeichert.',
    },
    valueLabels: {
      ask: { en: 'Offer a comment', 'de-CH': 'Kommentar anbieten' },
      off: { en: 'Save at once', 'de-CH': 'Sofort speichern' },
    },
  },
  {
    // D216 (orchestrator after the judge, 20.11.2026; the owner confirms at the Abnahme): an open line's two fields.
    // `text_wide`: the booking text field spans the text and account columns (the whole text fits), the rule dropdown
    // is the first line of the legs; only the open row grows. `row_line`: both on the row line, each in its column.
    key: 'lines.open_fields',
    schema: { type: 'enum', values: ['text_wide', 'row_line'] },
    default: 'text_wide',
    scope: 'person',
    area: LINES,
    label: { en: 'Fields of an open line', 'de-CH': 'Felder einer geöffneten Zeile' },
    description: {
      en: 'The booking text across the text and account columns with the rule above the booking, or both fields on the row line.',
      'de-CH': 'Der Buchungstext über die Spalten Text und Konto, die Regel über der Buchung, oder beide Felder auf der Zeile.',
    },
    valueLabels: {
      text_wide: { en: 'Text wide, rule above the booking', 'de-CH': 'Text breit, Regel über der Buchung' },
      row_line: { en: 'Both on the row line', 'de-CH': 'Beide auf der Zeile' },
    },
  },
  // --- The Vorschläge pilot on Pendenzen (owner, 21.11.2026, round 3; docs/planning/ui-pilot-build-brief.md) ---
  // Each pick of the run is the default; the other values stay (D172). The page's gear ("Ansicht anpassen") and Meine
  // Einstellungen both write these keys.
  {
    // D261 (owner's pick A "Zwei Zeilen", UI pass 03.12.2026, picked 04.12.2026): the opened bank line on Bank,
    // Pendenzen and the Übersicht card. `two_rows`: the booking text across the width with the rule field beside it,
    // under it Soll, an, Haben written out in full (they share the width by their content and wrap rather than cut),
    // then MWST and Betrag. `one_row`: the layout before, the step's name beside Soll and Haben on fixed tracks.
    key: 'lines.open_layout',
    schema: { type: 'enum', values: ['two_rows', 'one_row'] },
    default: 'two_rows',
    scope: 'person',
    area: LINES,
    label: { en: 'Opened bank line', 'de-CH': 'Geöffnete Bankzeile' },
    description: {
      en: 'An opened bank line in two rows (the booking text and the rule on top, Soll and Haben in full below), or the step, Soll and Haben in one row on fixed columns.',
      'de-CH': 'Eine geöffnete Bankzeile in zwei Zeilen (oben Buchungstext und Regel, darunter Soll und Haben ausgeschrieben), oder Schritt, Soll und Haben in einer Zeile mit festen Spalten.',
    },
    valueLabels: {
      two_rows: { en: 'Two rows', 'de-CH': 'Zwei Zeilen' },
      one_row: { en: 'One row', 'de-CH': 'Eine Zeile' },
    },
  },
  {
    // A booking with several parts (a payout's breakdown, a split): `steps` one step at a time with a last step
    // "Alle", `list` every step under the other, `statement` read like the processor's statement.
    key: 'lines.multi_view',
    schema: { type: 'enum', values: ['steps', 'list', 'statement'] },
    default: 'steps',
    scope: 'person',
    area: LINES,
    label: { en: 'A booking with several parts', 'de-CH': 'Buchung mit mehreren Teilen' },
    description: {
      en: 'How an opened booking with several parts reads: one step at a time, every step listed, or as a statement.',
      'de-CH': 'Wie eine geöffnete Buchung mit mehreren Teilen aussieht: Schritt für Schritt, alle Schritte untereinander oder als Abrechnung.',
    },
    valueLabels: {
      steps: { en: 'Step by step', 'de-CH': 'Schritt für Schritt' },
      list: { en: 'All steps listed', 'de-CH': 'Alle Schritte untereinander' },
      statement: { en: 'As a statement', 'de-CH': 'Als Abrechnung' },
    },
  },
  {
    // Step by step: which step an opened booking shows first.
    key: 'lines.multi_start',
    schema: { type: 'enum', values: ['first_with_fields', 'all'] },
    // 20.12.2026, owner: "booking rules with multiple bookings should have the all option first and as default".
    default: 'all',
    scope: 'person',
    area: LINES,
    label: { en: 'Show on opening', 'de-CH': 'Beim Öffnen zeigen' },
    description: {
      en: 'An opened booking with several steps starts at its first step with fields, or at the step that shows all of them.',
      'de-CH': 'Eine geöffnete Buchung mit mehreren Schritten beginnt beim ersten Schritt mit Feldern oder beim Schritt, der alle zeigt.',
    },
    valueLabels: {
      first_with_fields: { en: 'First step with fields', 'de-CH': 'Ersten Schritt mit Feldern' },
      all: { en: 'All', 'de-CH': 'Alle' },
    },
  },
  {
    // 20.12.2026, owner: the tab "Alle" comes first (it reverses the 21.11.2026 pick "Alle as the last step").
    key: 'lines.multi_all_place',
    schema: { type: 'enum', values: ['first', 'last'] },
    default: 'first',
    scope: 'person',
    area: LINES,
    label: { en: 'Place of the tab "All"', 'de-CH': 'Platz des Reiters «Alle»' },
    description: {
      en: 'In a booking with several steps the tab that shows all of them comes first or last.',
      'de-CH': 'Bei einer Buchung mit mehreren Schritten steht der Reiter, der alle zeigt, zuerst oder zuletzt.',
    },
    valueLabels: {
      first: { en: 'First', 'de-CH': 'Zuerst' },
      last: { en: 'Last', 'de-CH': 'Zuletzt' },
    },
  },
  {
    // 20.12.2026, owner: an empty account on an open line carries a mark (the warn edge and a glyph).
    key: 'lines.missing_mark',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    scope: 'person',
    area: LINES,
    label: { en: 'Mark a missing account', 'de-CH': 'Fehlendes Konto markieren' },
    description: {
      en: 'An open line without an account marks the empty field with a warning edge and a glyph, or leaves it dimmed.',
      'de-CH': 'Eine offene Zeile ohne Konto markiert das leere Feld mit Warnrand und Symbol, oder lässt es abgedunkelt.',
    },
    valueLabels: {
      on: { en: 'Marked', 'de-CH': 'Markiert' },
      off: { en: 'Dimmed', 'de-CH': 'Abgedunkelt' },
    },
  },
  {
    // The parts of a step: each with its own account and MWST field, or read only (the step's fields change them all).
    key: 'lines.part_fields',
    schema: { type: 'enum', values: ['fields', 'read'] },
    default: 'fields',
    scope: 'person',
    area: LINES,
    label: { en: 'Parts of a step', 'de-CH': 'Teile eines Schritts' },
    description: {
      en: 'The parts of a step each with their own account and VAT fields, or read only.',
      'de-CH': 'Die Teile eines Schritts je mit eigenem Konto- und MWST-Feld, oder nur zum Lesen.',
    },
    valueLabels: {
      fields: { en: 'With fields', 'de-CH': 'Mit Feldern' },
      read: { en: 'Read only', 'de-CH': 'Nur lesen' },
    },
  },
  {
    // The VAT share of an amount: a % mark with the figure under it, a small badge before it, or only on hover.
    key: 'lines.vat_mark',
    schema: { type: 'enum', values: ['pct', 'chip', 'hover'] },
    default: 'pct',
    scope: 'person',
    area: LINES,
    label: { en: 'VAT share', 'de-CH': 'MWST-Anteil' },
    description: {
      en: 'The VAT in an amount: a % sign with the figure under the amount, a small badge before it, or only when you point at the amount.',
      'de-CH': 'Die MWST in einem Betrag: ein %-Icon mit der Zahl unter dem Betrag, eine kleine Plakette davor, oder nur beim Zeigen auf den Betrag.',
    },
    valueLabels: {
      pct: { en: '% sign', 'de-CH': '%-Icon' },
      chip: { en: 'Badge', 'de-CH': 'Plakette' },
      hover: { en: 'On hover', 'de-CH': 'Beim Darüberfahren' },
    },
  },
  {
    // An account's name in an opened booking: once, then only its number; or every time.
    key: 'lines.account_names',
    schema: { type: 'enum', values: ['once', 'always'] },
    default: 'once',
    scope: 'person',
    area: LINES,
    label: { en: 'Account name', 'de-CH': 'Kontoname' },
    description: {
      en: 'In an opened booking an account shows its name once and then only its number, or its name every time.',
      'de-CH': 'In einer geöffneten Buchung zeigt ein Konto seinen Namen einmal und danach nur die Nummer, oder jedes Mal.',
    },
    valueLabels: {
      once: { en: 'Once, then the number', 'de-CH': 'Einmal, dann Nummer' },
      always: { en: 'Always', 'de-CH': 'Immer' },
    },
  },
  {
    // The bank line's details of an opened line (the bank's text, Valuta, IBAN, reference, Beleg and the rare icons).
    key: 'lines.details_place',
    schema: { type: 'enum', values: ['left', 'right', 'top'] },
    default: 'left',
    scope: 'person',
    area: LINES,
    label: { en: 'Bank line details', 'de-CH': 'Angaben der Bankzeile' },
    description: {
      en: 'Where an opened line shows the bank\'s text, Valuta, IBAN and Beleg: on the left under date and counterparty, on the right, or in one line on top.',
      'de-CH': 'Wo eine geöffnete Zeile Bank-Text, Valuta, IBAN und Beleg zeigt: links unter Datum und Gegenpartei, rechts, oder in einer Zeile oben.',
    },
    valueLabels: {
      left: { en: 'Left', 'de-CH': 'Links' },
      right: { en: 'Right', 'de-CH': 'Rechts' },
      top: { en: 'On top', 'de-CH': 'Oben' },
    },
  },
  {
    // The bank's message on the closed row: tidied into readable words, or exactly as the bank sent it.
    key: 'lines.bank_text',
    schema: { type: 'enum', values: ['clean', 'raw'] },
    default: 'clean',
    scope: 'person',
    area: LINES,
    label: { en: 'Bank text in the row', 'de-CH': 'Bank-Text in der Zeile' },
    description: {
      en: 'The bank\'s message on a closed Pendenzen row in readable words (no capitals, without the counterparty), or exactly as the bank sent it.',
      'de-CH': 'Die Mitteilung der Bank auf einer geschlossenen Zeile in Pendenzen in lesbaren Worten (ohne Grossbuchstaben, ohne die Gegenpartei), oder genau wie von der Bank.',
    },
    valueLabels: {
      clean: { en: 'Tidied', 'de-CH': 'Bereinigt' },
      raw: { en: 'As the bank sent it', 'de-CH': 'Wie von der Bank' },
    },
  },
  {
    // Payout member text (22.11.2026): a payout's part named by its invoice and the processor's own words for the
    // sale or fee ("V-2291 Kurs Aquarell", the pick), or by its invoice only; with neither, by its kind and day.
    key: 'lines.part_names',
    schema: { type: 'enum', values: ['text', 'kind'] },
    default: 'text',
    scope: 'person',
    area: LINES,
    label: { en: 'Payout part names', 'de-CH': 'Namen der Auszahlungsteile' },
    description: {
      en: 'How a part of a processor payout is named: by its invoice and the processor\'s text, or by its invoice only. With neither, by its kind and day.',
      'de-CH': 'Wie ein Teil einer Auszahlung heisst: nach Rechnung und dem Text des Zahlungsanbieters, oder nur nach der Rechnung. Fehlt beides, nach Art und Tag.',
    },
    valueLabels: {
      text: { en: 'Invoice and text', 'de-CH': 'Rechnung und Text' },
      kind: { en: 'Invoice, else kind and day', 'de-CH': 'Rechnung, sonst Art und Tag' },
    },
  },
];
