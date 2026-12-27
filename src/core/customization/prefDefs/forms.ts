/**
 * G23 (D230): a person's OWN hidden field groups of a form, per record kind, on top of the workspace's form
 * layout (`../forms/layouts.ts`). Set from the gear of the form. The resolver honours an entry only for a group
 * that is neither locked nor holds a field the workspace requires; any other entry is ignored, never an error.
 * Per person per workspace (`workspace` scope), the D178 rail precedent: two mandates may need different forms.
 */

import type { PrefArea, PrefDef } from './types.js';

const FORMS: PrefArea = { id: 'forms', label: { en: 'Forms', 'de-CH': 'Formulare' } };

export const FORM_PREFS: readonly PrefDef[] = [
  // D315 point 4: nothing half-typed is lost when the page changes. A third way, asking before leaving, comes with the guard that asks.
  {
    key: 'forms.keep_entries',
    schema: { type: 'enum', values: ['browser', 'window'] },
    default: 'browser',
    scope: 'person',
    area: FORMS,
    label: { en: 'Entries not saved yet', 'de-CH': 'Noch nicht gespeicherte Eingaben' },
    description: {
      en: 'What you have typed into a form stays when you change the page.',
      'de-CH': 'Was du in ein Formular getippt hast, bleibt beim Wechsel der Seite erhalten.',
    },
    valueLabels: {
      browser: { en: 'Keep until saved', 'de-CH': 'Behalten, bis gespeichert' },
      window: { en: 'Keep while the window is open', 'de-CH': 'Behalten, solange das Fenster offen ist' },
    },
  },
  {
    key: 'forms.hidden_groups',
    schema: { type: 'json', root: 'object', maxBytes: 2048 },
    default: {},
    scope: 'workspace',
    area: FORMS,
    label: { en: 'Field groups you hide on a form', 'de-CH': 'Feldgruppen, die du in einem Formular ausblendest' },
    description: {
      en: 'Per form, the groups hidden for you only. Groups that hold a required field stay visible.',
      'de-CH': 'Pro Formular die Gruppen, die nur für dich ausgeblendet sind. Gruppen mit einem Pflichtfeld bleiben sichtbar.',
    },
  },
];
