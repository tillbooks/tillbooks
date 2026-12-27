/**
 * G00 US-G00.8 (the owner's pick of 22.12.2026, field A «Zeile in der Liste»): how a person adds and changes an own field
 * on the page «Eigene Felder». Views of one person: who may change a field, and what a name may be, is the engine's.
 */

import type { PrefArea, PrefDef } from './types.js';

const FIELDS: PrefArea = { id: 'customization', label: { en: 'Custom fields', 'de-CH': 'Eigene Felder' } };

export const FIELD_PREFS: readonly PrefDef[] = [
  {
    key: 'customization.field_create',
    schema: { type: 'enum', values: ['name_type', 'all'] },
    default: 'name_type',
    scope: 'person',
    area: FIELDS,
    label: { en: 'Add a field with', 'de-CH': 'Feld anlegen mit' },
    description: {
      en: 'Name and type: the rest is set in the opened row. All: the English name and the key are asked for at once.',
      'de-CH': 'Name und Typ: Der Rest steht in der offenen Zeile. Allen Angaben: Der englische Name und der Schlüssel werden gleich mit erfasst.',
    },
    valueLabels: {
      name_type: { en: 'Name and type', 'de-CH': 'Name und Typ' },
      all: { en: 'All details', 'de-CH': 'Allen Angaben' },
    },
  },
  {
    key: 'customization.save_mode',
    schema: { type: 'enum', values: ['at_once', 'button'] },
    default: 'at_once',
    scope: 'person',
    area: FIELDS,
    label: { en: 'Changing a field', 'de-CH': 'Feld ändern' },
    description: {
      en: 'At once: a change is stored right away and can be undone. With Save: the changes of the open field are collected and stored together.',
      'de-CH': 'Sofort: Eine Änderung ist gleich gespeichert und lässt sich rückgängig machen. Mit Speichern: Die Änderungen des offenen Feldes werden gesammelt und zusammen gespeichert.',
    },
    valueLabels: {
      at_once: { en: 'At once', 'de-CH': 'Sofort' },
      button: { en: 'With Save', 'de-CH': 'Mit Speichern' },
    },
  },
];
