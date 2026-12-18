/**
 * O01 small notice (owner, 15.12.2026): the version a person chose to skip.
 *
 * `releases.skipped_version` (default empty): "Diese Version überspringen" on the update card writes the offered
 * version here, and the notice stays hidden for it and every older one; a higher version shows it again
 * (`hiddenBySkip`, `core/releases/updateCheck.ts`). Person scope: one person skipping leaves the others' notice.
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
];
