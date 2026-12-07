/**
 * D214 point 8, the SETTINGS area: how the Einstellungen pages show a choice to one person.
 *
 * `settings.choice_style` (`icons` default | `words`): a choice whose meaning one icon carries unambiguously
 * (Farbschema: sun, moon, screen; Dichte: wide and tight rows) is an icon segment with its word on hover and
 * focus; every other choice keeps its words (Bewegung, Datumsformat, Vorzeichen). `words` brings the words
 * back for every choice. Amends D154 ("a word stays for segments") for setting choices only. Person scope,
 * like the other looks: a Treuhänder switching mandates keeps it.
 */

import type { PrefArea, PrefDef } from './types.js';

const SETTINGS: PrefArea = { id: 'settings', label: { en: 'Settings pages', 'de-CH': 'Einstellungsseiten' } };

/** D216 W1: how the Studio's searches match what a person types (the settings field, Cmd K, /search). */
const SEARCH: PrefArea = { id: 'search', label: { en: 'Search', 'de-CH': 'Suche' } };

export const SETTINGS_PREFS: readonly PrefDef[] = [
  {
    key: 'settings.choice_style',
    schema: { type: 'enum', values: ['icons', 'words'] },
    default: 'icons',
    scope: 'person',
    area: SETTINGS,
    label: { en: 'Choices', 'de-CH': 'Auswahl' },
    description: {
      en: 'A choice an icon says clearly (colour scheme, density) shows as icons with the word on hover, or every choice shows its words.',
      'de-CH': 'Eine Auswahl, die ein Symbol klar sagt (Farbschema, Dichte), zeigt Symbole mit dem Wort beim Darüberfahren, oder jede Auswahl zeigt ihre Wörter.',
    },
    valueLabels: {
      icons: { en: 'Icons', 'de-CH': 'Symbole' },
      words: { en: 'Words', 'de-CH': 'Wörter' },
    },
  },
  {
    // D216 E1 (version A, owner, 20.11.2026): a setting's name and its control close together (the controls start
    // 24px after the longest name of their column), the areas in two columns from 1200px and one below;
    // `one_column` keeps every area under the other; `full_row` keeps D214's control at the row's far end.
    // D260 point 2 (owner, 03.12.2026): one column at a readable width is the default; two columns jumped and left gaps.
    key: 'settings.layout',
    schema: { type: 'enum', values: ['two_columns', 'one_column', 'full_row'] },
    default: 'one_column',
    scope: 'person',
    area: SETTINGS,
    label: { en: 'Rows', 'de-CH': 'Zeilen' },
    description: {
      en: 'Name and control close together in two columns from 1200px, in one column, or the control at the far end of the row.',
      'de-CH': 'Name und Schalter nah beieinander in zwei Spalten ab 1200 px, in einer Spalte, oder der Schalter am Ende der Zeile.',
    },
    valueLabels: {
      two_columns: { en: 'Two columns', 'de-CH': 'Zwei Spalten' },
      one_column: { en: 'One column', 'de-CH': 'Eine Spalte' },
      full_row: { en: 'Full row', 'de-CH': 'Ganze Zeile' },
    },
  },
  {
    // D216 E1 (the orchestrator's decision on the judge's report, 20.11.2026): the Einstellungen rail as icons with
    // their words on hover where the screen is narrower than 1600px, so the two columns of settings fit beside it at
    // 1440 (`auto`); `words` always names the areas, `icons` never does.
    key: 'settings.rail',
    schema: { type: 'enum', values: ['auto', 'words', 'icons'] },
    default: 'auto',
    scope: 'person',
    area: SETTINGS,
    label: { en: 'Settings areas', 'de-CH': 'Bereiche der Einstellungen' },
    description: {
      en: 'The list of areas on the left: icons with their words on hover on a narrower screen, always words, or always icons.',
      'de-CH': 'Die Liste der Bereiche links: Symbole mit ihrem Wort beim Überfahren auf einem schmaleren Bildschirm, immer Wörter, oder immer Symbole.',
    },
    valueLabels: {
      auto: { en: 'Automatic', 'de-CH': 'Automatisch' },
      words: { en: 'Words', 'de-CH': 'Wörter' },
      icons: { en: 'Icons', 'de-CH': 'Symbole' },
    },
  },
  {
    // D216 W1 (D212 phase A): a word of five letters or more still finds what it means with one letter wrong,
    // missing, extra or swapped ("Detials", "Farbschmea"), in the settings field, Cmd K and /search; `off`
    // matches only what is typed.
    key: 'search.typo_tolerance',
    schema: { type: 'enum', values: ['one', 'off'] },
    default: 'one',
    scope: 'person',
    area: SEARCH,
    label: { en: 'Typing errors', 'de-CH': 'Tippfehler' },
    description: {
      en: 'A search word of five letters or more also finds a word one letter apart, or only what is typed.',
      'de-CH': 'Ein Suchwort ab fünf Buchstaben findet auch ein Wort mit einem Buchstaben Unterschied, oder nur genau das Getippte.',
    },
    valueLabels: {
      one: { en: 'One allowed', 'de-CH': 'Einer erlaubt' },
      off: { en: 'Exact', 'de-CH': 'Genau' },
    },
  },
  {
    // D260 point 1 (owner, 03.12.2026, Aufbau A): opening the Einstellungen swaps the side column's contents for the
    // settings navigation, in the same column, so there are never two side columns (`replace`, the default). D220's
    // `docked` (a second column beside the menu, the menu folded to its icons below 1920px) and D202's `areas_left`
    // (the areas listed on the page) stay values.
    key: 'settings.screen_model',
    schema: { type: 'enum', values: ['replace', 'docked', 'areas_left'] },
    default: 'replace',
    scope: 'person',
    area: SETTINGS,
    label: { en: 'Layout of the settings', 'de-CH': 'Aufbau' },
    description: {
      en: 'The settings take the menu\'s place in the side column, sit in a column beside the menu, or list their areas on the page itself.',
      'de-CH': 'Die Einstellungen nehmen den Platz des Menüs in der Seitenleiste ein, stehen in einer Spalte neben dem Menü, oder listen ihre Bereiche auf der Seite selbst.',
    },
    valueLabels: {
      replace: { en: 'Replaces the menu', 'de-CH': 'Ersetzt das Menü' },
      docked: { en: 'Beside the menu', 'de-CH': 'Neben dem Menü' },
      areas_left: { en: 'On the page', 'de-CH': 'Auf der Seite' },
    },
  },
  {
    // D220 point 1 (owner, round 5): Einstellungen is the last menu row below Stammdaten as well as the footer gear;
    // `gear` keeps D210's gear-only menu.
    key: 'settings.menu_entry',
    schema: { type: 'enum', values: ['row', 'gear'] },
    default: 'row',
    scope: 'person',
    area: SETTINGS,
    label: { en: 'Settings in the menu', 'de-CH': 'Einstellungen im Menü' },
    description: {
      en: 'A menu row below the master data and the gear in the footer, or the gear only.',
      'de-CH': 'Eine Zeile im Menü unter Stammdaten und das Zahnrad unten, oder nur das Zahnrad.',
    },
    valueLabels: {
      row: { en: 'Row and gear', 'de-CH': 'Zeile und Zahnrad' },
      gear: { en: 'Gear only', 'de-CH': 'Nur Zahnrad' },
    },
  },
  {
    // D220 point 4: where a search lists the person's own settings beside the workspace's, a person glyph marks the
    // own ones (no mark means the whole workspace); `word` writes "Ich", `off` shows no mark.
    key: 'settings.scope_mark',
    schema: { type: 'enum', values: ['icon', 'word', 'off'] },
    default: 'icon',
    scope: 'person',
    area: SETTINGS,
    label: { en: 'Mark for yours', 'de-CH': 'Zeichen für deine' },
    description: {
      en: 'Where your own settings stand beside the workspace settings, a person sign, the words "only for you" or nothing marks yours.',
      'de-CH': 'Wo deine eigenen Einstellungen neben denen des Mandanten stehen, markiert sie ein Personenzeichen, die Worte «nur für dich» oder nichts.',
    },
    valueLabels: {
      icon: { en: 'Sign', 'de-CH': 'Zeichen' },
      word: { en: 'Word', 'de-CH': 'Wort' },
      off: { en: 'None', 'de-CH': 'Keins' },
    },
  },
  {
    // D260 point 3 (owner, 03.12.2026): the Einstellungen by topic, named by what a person wants to change, the person's
    // and the workspace's rows side by side, each person row marked (`topics`, the default); `mine_and_workspace`
    // keeps D216's split (Meine Einstellungen, then the eleven workspace areas). A Studio presentation only: the
    // workspace areas, their keys and the agent's permission per area do not change.
    key: 'settings.grouping',
    schema: { type: 'enum', values: ['topics', 'mine_and_workspace'] },
    default: 'topics',
    scope: 'person',
    area: SETTINGS,
    label: { en: 'Grouping', 'de-CH': 'Gliederung' },
    description: {
      en: 'The settings by topic, yours and the workspace\'s side by side, or your own settings apart from the workspace\'s areas.',
      'de-CH': 'Die Einstellungen nach Thema, deine und die des Mandanten nebeneinander, oder deine eigenen getrennt von den Bereichen des Mandanten.',
    },
    valueLabels: {
      topics: { en: 'By topic', 'de-CH': 'Nach Thema' },
      mine_and_workspace: { en: 'Mine and workspace', 'de-CH': 'Meine und Mandant' },
    },
  },
  {
    // D260 point 4 (owner, 03.12.2026): typing in the settings search narrows the list of topics to those with a hit,
    // each with its count, and the rows to the hits (`filter`, the default); `results` keeps D216's results in the
    // right pane beside an unchanged list.
    key: 'settings.search_mode',
    schema: { type: 'enum', values: ['filter', 'results'] },
    default: 'filter',
    scope: 'person',
    area: SETTINGS,
    label: { en: 'Search', 'de-CH': 'Suche' },
    description: {
      en: 'The search narrows the list of topics and the rows to the hits, or shows only the hits on the right.',
      'de-CH': 'Die Suche filtert die Liste der Themen und die Zeilen auf die Treffer, oder zeigt nur die Treffer rechts.',
    },
    valueLabels: {
      filter: { en: 'Filters list and rows', 'de-CH': 'Filtert Liste und Zeilen' },
      results: { en: 'Hits on the right only', 'de-CH': 'Nur Treffer rechts' },
    },
  },
  {
    // D260 point 1: the « in the settings column's head folds it to its icons, their words on hover; the state stays
    // per person until unfolded.
    key: 'settings.nav_folded',
    schema: { type: 'boolean' },
    default: false,
    scope: 'person',
    area: SETTINGS,
    label: { en: 'Settings list folded', 'de-CH': 'Liste der Einstellungen zugeklappt' },
    description: {
      en: 'The list of topics beside the settings shows only its icons, their words on hover.',
      'de-CH': 'Die Liste der Themen neben den Einstellungen zeigt nur ihre Symbole, die Wörter beim Darüberfahren.',
    },
  },
];
