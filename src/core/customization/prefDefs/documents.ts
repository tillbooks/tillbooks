/**
 * A10 (D311, D313), the DOCUMENTS area: how the editor of a quote, an order, an invoice or a credit note looks for one
 * person. The page's gear sets them, Meine Einstellungen finds them by their own words (D212). Defaults are the owner's
 * picks of 22.12.2026.
 *
 * The engine reads none of them: they change what a person sees, never what is stored, booked or printed. What changes
 * a draft for everyone (`documents.reprice_lines`, `documents.history_fold`) is a company setting.
 *
 * The layout itself is the first of them: `company` follows the company setting `documents.editor_layout_default`, which an
 * admin sets. It is a value of its own because a stored choice equal to the default is not kept: a person who wants the
 * page in a company that chose the classic editor must be able to say so. `paper` and `line` join once built (D311).
 *
 * Only what the page reads is here: where the open sources (`pull_in`) and the prepared texts (`text_view`) stand, and the amount
 * with VAT per line (`line_gross`), join with the part of the page that shows them.
 */
import type { PrefArea, PrefDef } from './types.js';

const DOCUMENTS: PrefArea = { id: 'documents', label: { en: 'Documents', 'de-CH': 'Belege' } };

const SHOWN = { off: { en: 'Hidden', 'de-CH': 'Ausblenden' }, on: { en: 'Shown', 'de-CH': 'Zeigen' } } as const;

export const DOCUMENTS_PREFS: readonly PrefDef[] = [
  {
    key: 'documents.editor_layout',
    schema: { type: 'enum', values: ['company', 'page', 'classic'] },
    default: 'company',
    scope: 'person',
    area: DOCUMENTS,
    label: { en: 'Document editor', 'de-CH': 'Beleg-Editor' },
    description: {
      en: 'How a draft is written: the document as a page, stored as you type, or the classic editor with its save button. Company: what an admin chose for everyone.',
      'de-CH': 'Wie ein Entwurf geschrieben wird: der Beleg als Seite, beim Tippen gespeichert, oder der bisherige Editor mit Speichern-Knopf. Firma: was eine Admin-Person für alle gewählt hat.',
    },
    valueLabels: {
      company: { en: 'Company', 'de-CH': 'Firma' },
      page: { en: 'Page', 'de-CH': 'Seite' },
      classic: { en: 'Classic', 'de-CH': 'Bisherig' },
    },
  },
  {
    key: 'documents.side_column',
    schema: { type: 'enum', values: ['by_content', 'last_used', 'closed'] },
    default: 'by_content',
    scope: 'person',
    area: DOCUMENTS,
    label: { en: 'Column beside the document', 'de-CH': 'Spalte neben dem Beleg' },
    description: {
      en: 'What the column shows when a document opens: what is open while the document is empty and the sheet otherwise, the tab used last, or nothing.',
      'de-CH': 'Was die Spalte beim Öffnen zeigt: das Offene, solange der Beleg leer ist, sonst das Blatt; den zuletzt gewählten Reiter; oder nichts.',
    },
    valueLabels: {
      by_content: { en: 'By content', 'de-CH': 'Nach Inhalt' },
      last_used: { en: 'Tab used last', 'de-CH': 'Zuletzt gewählter Reiter' },
      closed: { en: 'Closed', 'de-CH': 'Geschlossen' },
    },
  },
  {
    key: 'documents.side_tab',
    schema: { type: 'enum', values: ['sheet', 'open', 'texts'] },
    default: 'sheet',
    scope: 'person',
    area: DOCUMENTS,
    label: { en: 'Tab used last beside the document', 'de-CH': 'Zuletzt gewählter Reiter neben dem Beleg' },
    description: {
      en: 'Kept by itself with every click on a tab. It opens first when the column is set to the tab used last.',
      'de-CH': 'Merkt sich jeder Klick auf einen Reiter. Er öffnet zuerst, wenn die Spalte auf den zuletzt gewählten Reiter gestellt ist.',
    },
    valueLabels: {
      open: { en: 'Open', 'de-CH': 'Offen' },
      texts: { en: 'Texts', 'de-CH': 'Texte' },
      sheet: { en: 'Sheet', 'de-CH': 'Blatt' },
    },
  },
  {
    key: 'documents.side_sheet_wide',
    schema: { type: 'enum', values: ['beside', 'tab'] },
    default: 'beside',
    scope: 'person',
    area: DOCUMENTS,
    label: { en: 'Sheet on a wide screen', 'de-CH': 'Blatt auf breitem Bildschirm' },
    description: {
      en: 'From 1920 pixels the sheet stands beside the column, or it stays a tab of it.',
      'de-CH': 'Ab 1920 Pixeln steht das Blatt neben der Spalte, oder es bleibt ein Reiter darin.',
    },
    valueLabels: {
      beside: { en: 'Beside the column', 'de-CH': 'Neben der Spalte' },
      tab: { en: 'As a tab', 'de-CH': 'Als Reiter' },
    },
  },
  {
    key: 'documents.long_description',
    schema: { type: 'enum', values: ['folded', 'whole'] },
    default: 'folded',
    scope: 'person',
    area: DOCUMENTS,
    label: { en: 'Long description of a line', 'de-CH': 'Lange Beschreibung einer Position' },
    description: {
      en: 'At rest: four lines and the rest on a click, or always the whole text. The document always prints all of it.',
      'de-CH': 'In Ruhe: vier Zeilen und der Rest auf Klick, oder immer der ganze Text. Gedruckt wird immer alles.',
    },
    valueLabels: {
      folded: { en: 'Four lines', 'de-CH': 'Vier Zeilen' },
      whole: { en: 'Whole text', 'de-CH': 'Ganzer Text' },
    },
  },
  {
    key: 'documents.line_vat',
    schema: { type: 'enum', values: ['differs', 'always'] },
    default: 'differs',
    scope: 'person',
    area: DOCUMENTS,
    label: { en: 'VAT rate on the line', 'de-CH': 'MWST-Satz auf der Position' },
    description: {
      en: 'Shown only on a line whose rate differs from the others, or on every line.',
      'de-CH': 'Nur auf einer Position, deren Satz von den anderen abweicht, oder auf jeder.',
    },
    valueLabels: {
      differs: { en: 'Only when it differs', 'de-CH': 'Nur wenn er abweicht' },
      always: { en: 'On every line', 'de-CH': 'Auf jeder Position' },
    },
  },
  {
    key: 'documents.line_numbers',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    scope: 'person',
    area: DOCUMENTS,
    label: { en: 'Line numbers in the editor', 'de-CH': 'Positionsnummern im Editor' },
    description: {
      en: 'Shows the number of each line in the editor.',
      'de-CH': 'Zeigt im Editor die Nummer jeder Position.',
    },
    valueLabels: SHOWN,
  },
  {
    key: 'documents.missing_containers',
    schema: { type: 'enum', values: ['head', 'table'] },
    default: 'head',
    scope: 'person',
    area: DOCUMENTS,
    label: { en: 'Missing containers', 'de-CH': 'Fehlende Gebinde' },
    description: {
      en: 'Counted in the head of an invoice draft with their list below, or shown in the table where they would stand.',
      'de-CH': 'Im Kopf des Rechnungsentwurfs gezählt, mit der Liste darunter, oder in der Tabelle, wo sie stehen würden.',
    },
    valueLabels: {
      head: { en: 'In the head', 'de-CH': 'Im Kopf' },
      table: { en: 'In the table', 'de-CH': 'In der Tabelle' },
    },
  },
];
