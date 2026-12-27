/**
 * O01 small notice (owner, 15.12.2026): the version a person chose to skip.
 *
 * `releases.skipped_version` (default empty): "Diese Version überspringen" on the update card writes the offered
 * version here, and the notice stays hidden for it and every older one; a higher version shows it again
 * (`hiddenBySkip`, `core/releases/updateCheck.ts`). Person scope: one person skipping leaves the others' notice.
 *
 * `releases.read_warning` (default empty, O01 §2d): the id of the publisher's warning a person has read. The id changes with
 * the text, so a changed warning is unread again. An agent never sets it for a person (`agentAccess.ts`, default deny).
 *
 * `releases.warning_place` (default `line`, the owner's pick of 25.12.2026): where a person sees a warning that touches the
 * company: `line` over every page, `overview` only above the Übersicht, `icon` only at the version in the menu.
 *
 * `releases.shown_warning` (default empty): `<version> <id>` of the warning the Studio last showed this person as touching
 * the company, so TILL can say «Behoben mit ...» after the update (`warningAftermath`, `core/releases/warningChecks.ts`).
 *
 * `releases.warning_click` (default `under`, the owner's pick of 26.12.2026): what a click on the warning line opens:
 * `under` the panel under the line, `page` its own page, `agent` the agent sheet beside the page.
 */

import type { PrefArea, PrefDef } from './types.js';

const RELEASES: PrefArea = { id: 'releases', label: { en: 'Updates', 'de-CH': 'Updates' } };

export const RELEASES_PREFS: readonly PrefDef[] = [
  {
    key: 'releases.skipped_version',
    schema: { type: 'string', maxLength: 64 },
    default: '',
    scope: 'person',
    area: RELEASES,
    label: { en: 'Skipped version', 'de-CH': 'Übersprungene Version' },
    description: {
      en: 'No update notice for this version or older ones. Empty: every newer version shows.',
      'de-CH': 'Kein Update-Hinweis für diese oder eine ältere Version. Leer: Jede neuere Version erscheint.',
    },
  },
  {
    key: 'releases.read_warning',
    schema: { type: 'string', maxLength: 64 },
    default: '',
    scope: 'person',
    area: RELEASES,
    label: { en: 'Warning read', 'de-CH': 'Gelesene Warnung' },
    description: {
      en: 'The warning about this version you have read. It counts as unread again when its text changes.',
      'de-CH': 'Die Warnung zu dieser Version, die du gelesen hast. Ändert sich ihr Text, gilt sie wieder als ungelesen.',
    },
  },
  {
    key: 'releases.warning_place',
    schema: { type: 'enum', values: ['line', 'overview', 'icon'] },
    default: 'line',
    scope: 'person',
    area: RELEASES,
    label: { en: 'Where a warning shows', 'de-CH': 'Wo eine Warnung steht' },
    description: {
      en: 'line (default): one line over every page. overview: only above the overview. icon: only at the version in the menu.',
      'de-CH': 'line (Standard): eine Zeile über jeder Seite. overview: nur über der Übersicht. icon: nur bei der Version im Menü.',
    },
    valueLabels: {
      line: { en: 'On every page', 'de-CH': 'Auf jeder Seite' },
      overview: { en: 'On the overview', 'de-CH': 'Auf der Übersicht' },
      icon: { en: 'Icon only', 'de-CH': 'Nur Zeichen' },
    },
  },
  {
    key: 'releases.shown_warning',
    schema: { type: 'string', maxLength: 96 },
    default: '',
    scope: 'person',
    area: RELEASES,
    label: { en: 'Warning last shown', 'de-CH': 'Zuletzt gezeigte Warnung' },
    description: {
      en: 'The warning TILL last showed you as touching this company. With it TILL can say when a newer version has repaired it.',
      'de-CH': 'Die Warnung, die TILL dir zuletzt als betreffend gezeigt hat. Damit kann TILL sagen, wann eine neuere Version sie behoben hat.',
    },
  },
  {
    key: 'releases.warning_click',
    schema: { type: 'enum', values: ['under', 'page', 'agent'] },
    default: 'under',
    scope: 'person',
    area: RELEASES,
    label: { en: 'A click on the warning', 'de-CH': 'Ein Klick auf die Warnung' },
    description: {
      en: 'under (default): the details open under the line. page: they open on a page of their own. agent: the agent sheet opens beside the page.',
      'de-CH': 'under (Standard): Die Einzelheiten öffnen sich unter der Zeile. page: Sie öffnen sich auf einer eigenen Seite. agent: Das Agent-Blatt öffnet sich neben der Seite.',
    },
    valueLabels: {
      under: { en: 'Opens under it', 'de-CH': 'Öffnet darunter' },
      page: { en: 'Its own page', 'de-CH': 'Eigene Seite' },
      agent: { en: 'Agent', 'de-CH': 'Agent' },
    },
  },
];
