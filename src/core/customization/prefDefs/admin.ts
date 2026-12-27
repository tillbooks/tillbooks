/**
 * D278 / D281, the Verwaltung (17.12.2026): how the member list says when someone was last active. Pure looks, per
 * person (D178); it changes nothing that posts and nothing anyone may do.
 */

import type { PrefArea, PrefDef } from './types.js';

const ADMIN: PrefArea = { id: 'admin', label: { en: 'Members', 'de-CH': 'Mitglieder' } };

export const ADMIN_PREFS: readonly PrefDef[] = [
  {
    key: 'admin.last_seen_format',
    schema: { type: 'enum', values: ['relative', 'date'] },
    default: 'relative',
    scope: 'person',
    area: ADMIN,
    label: { en: 'Last active', 'de-CH': 'Zuletzt aktiv' },
    description: {
      en: 'Relative: "5 min ago", "yesterday 17:40", then the date. Date: always the date and time.',
      'de-CH': 'Relativ: «vor 5 Min.», «gestern 17:40», danach das Datum. Datum: immer Datum und Uhrzeit.',
    },
    valueLabels: {
      relative: { en: 'Relative', 'de-CH': 'Relativ' },
      date: { en: 'Date', 'de-CH': 'Datum' },
    },
  },
  {
    // Owner, 20.12.2026: a permission on the Agent page changes with ONE click ("I cannot be clicking twice for
    // every permission update"); the D103 confirm stays available here for whoever wants the second look. The
    // grant is still explicit, attributed and revocable in place («Wieder fragen»). Not in AGENT_MAY_SET_PREFS:
    // an agent may not decide how its own permissions are granted.
    key: 'admin.agent_dial_confirm',
    schema: { type: 'boolean' },
    default: false,
    scope: 'person',
    area: ADMIN,
    label: { en: 'Ask before allowing the agent', 'de-CH': 'Vor dem Freigeben an den Agenten nachfragen' },
    description: {
      en: 'Off: «Allow automatically» changes the agent permission at once. On: a confirmation appears first.',
      'de-CH': 'Aus: «Automatisch erlauben» ändert die Berechtigung des Agenten sofort. Ein: zuerst erscheint eine Bestätigung.',
    },
  },
  // US-A24.29 and US-A24.88, the owner's pick of 23.12.2026 for «Zugriff»: stored at once with «Rückgängig» (D315), several
  // people from the bar in the list head. Views of one person; who may change what is decided by the engine either way.
  {
    key: 'admin.role_save',
    schema: { type: 'enum', values: ['at_once', 'button'] },
    default: 'at_once',
    scope: 'person',
    area: ADMIN,
    label: { en: 'Changing a role', 'de-CH': 'Rolle ändern' },
    description: {
      en: 'At once: a choice is stored right away and can be undone. With Save: the changes of the open role are collected and stored together.',
      'de-CH': 'Sofort: Eine Wahl ist gleich gespeichert und lässt sich rückgängig machen. Mit Speichern: Die Änderungen der offenen Rolle werden gesammelt und zusammen gespeichert.',
    },
    valueLabels: {
      at_once: { en: 'At once', 'de-CH': 'Sofort' },
      button: { en: 'With Save', 'de-CH': 'Mit Speichern' },
    },
  },
  {
    key: 'admin.ask_field',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'on',
    scope: 'person',
    area: ADMIN,
    label: { en: 'Question field', 'de-CH': 'Fragefeld' },
    description: {
      en: 'In the head of the list of people: "Who may record payments?" or "Anna should send documents, but not post entries". It searches the people too. Off: the search only.',
      'de-CH': 'Im Kopf der Personenliste: «Wer darf Zahlungen erfassen?» oder «Anna soll Belege versenden, aber nicht buchen». Es sucht auch Personen. Aus: nur die Suche.',
    },
    valueLabels: {
      off: { en: 'Off', 'de-CH': 'Aus' },
      on: { en: 'On', 'de-CH': 'Ein' },
    },
  },
  {
    key: 'admin.bulk_bar',
    schema: { type: 'enum', values: ['head', 'foot', 'off'] },
    default: 'head',
    scope: 'person',
    area: ADMIN,
    label: { en: 'Several people', 'de-CH': 'Mehrere Personen' },
    description: {
      en: 'Where the choices for several ticked people stand: in the head of the list, at its foot, or nowhere (no ticks; each person in their own row).',
      'de-CH': 'Wo die Wahl für mehrere gewählte Personen steht: im Kopf der Liste, am Fuss oder nirgends (keine Häkchen; jede Person in ihrer Zeile).',
    },
    valueLabels: {
      head: { en: 'Head', 'de-CH': 'Kopf' },
      foot: { en: 'Foot', 'de-CH': 'Fuss' },
      off: { en: 'Off', 'de-CH': 'Aus' },
    },
  },
  // US-A24.90, the owner's pick B of 23.12.2026: the roles side by side. Which roles is kept per book, their ids are the book's.
  {
    key: 'admin.roles_view',
    schema: { type: 'enum', values: ['list', 'compare'] },
    default: 'list',
    scope: 'person',
    area: ADMIN,
    label: { en: 'View of the roles', 'de-CH': 'Ansicht der Rollen' },
    description: {
      en: 'List: one line per role, a role opens below it. Comparison: the chosen roles side by side, one line per area.',
      'de-CH': 'Liste: eine Zeile pro Rolle, die Rolle öffnet sich darunter. Vergleich: die gewählten Rollen nebeneinander, eine Zeile pro Bereich.',
    },
    valueLabels: {
      list: { en: 'List', 'de-CH': 'Liste' },
      compare: { en: 'Comparison', 'de-CH': 'Vergleich' },
    },
  },
  {
    key: 'admin.compare_differences',
    schema: { type: 'boolean' },
    default: false,
    scope: 'person',
    area: ADMIN,
    label: { en: 'Compare roles: only differences', 'de-CH': 'Rollen vergleichen: nur Unterschiede' },
    description: {
      en: 'On: the comparison shows the areas in which the roles differ. Off: every area.',
      'de-CH': 'Ein: Der Vergleich zeigt die Bereiche, in denen sich die Rollen unterscheiden. Aus: alle Bereiche.',
    },
  },
  {
    key: 'admin.compare_roles',
    schema: { type: 'json', root: 'array', maxBytes: 1024 },
    default: [],
    scope: 'workspace',
    area: ADMIN,
    label: { en: 'Compared roles', 'de-CH': 'Verglichene Rollen' },
    description: {
      en: 'Which roles stand side by side in the comparison, two to six. Until you choose: the three roles most people have, a role with a conflict first.',
      'de-CH': 'Welche Rollen im Vergleich nebeneinander stehen, zwei bis sechs. Bis du wählst: die drei Rollen, die am meisten Personen haben, eine Rolle mit Konflikt zuerst.',
    },
  },
  {
    key: 'admin.show_email',
    schema: { type: 'boolean' },
    default: true,
    scope: 'person',
    area: ADMIN,
    label: { en: 'Email column', 'de-CH': 'Spalte E-Mail' },
    description: {
      en: "On: the list of people shows each person's email in a column of its own.",
      'de-CH': 'Ein: Die Personenliste zeigt die E-Mail in einer eigenen Spalte.',
    },
  },
  {
    key: 'admin.show_last_active',
    schema: { type: 'boolean' },
    default: true,
    scope: 'person',
    area: ADMIN,
    label: { en: 'Last active column', 'de-CH': 'Spalte Zuletzt aktiv' },
    description: {
      en: 'On: the list of people shows when each person was last active.',
      'de-CH': 'Ein: Die Personenliste zeigt, wann jede Person zuletzt aktiv war.',
    },
  },
];

/**
 * G23 US-G23.20 (D278.3): this person closed the notice that points to the Team profile in this workspace
 * (`access.profile_hint`, `core/access/profileHint.ts`). Layer 2, per person and workspace, written by the notice's
 * close icon through `prefs_set`; switching it back to false shows the notice again while it is due.
 */
const ACCESS: PrefArea = { id: 'access', label: { en: 'Access', 'de-CH': 'Zugriff' } };

export const ACCESS_PREFS: readonly PrefDef[] = [
  {
    key: 'access.profile_hint_seen',
    schema: { type: 'boolean' },
    default: false,
    scope: 'workspace',
    area: ACCESS,
    label: { en: 'Team profile notice closed', 'de-CH': 'Hinweis auf das Profil Team geschlossen' },
    description: {
      en: 'On: you closed the notice that points to the Team profile in this book. Off: it shows again while a second person works here and no profile is applied.',
      'de-CH': 'Ein: Du hast den Hinweis auf das Profil Team in diesem Buch geschlossen. Aus: Er erscheint wieder, solange eine zweite Person hier arbeitet und kein Profil übernommen ist.',
    },
  },
];
