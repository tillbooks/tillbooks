/**
 * G23 (D230): a person's OWN hidden field groups of a form, per record kind, on top of the workspace's form
 * layout (`../forms/layouts.ts`). Set from the gear of the form. The resolver honours an entry only for a group
 * that is neither locked nor holds a field the workspace requires; any other entry is ignored, never an error.
 * Per person per workspace (`workspace` scope), the D178 rail precedent: two mandates may need different forms.
 */

import type { PrefArea, PrefDef } from './types.js';

const FORMS: PrefArea = { id: 'forms', label: { en: 'Forms', 'de-CH': 'Formulare' } };

export const FORM_PREFS: readonly PrefDef[] = [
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
