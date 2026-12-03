/**
 * D217, the FEEDBACK area: where the Studio's feedback dialog hands a report off.
 *
 * `feedback.channel` (`github` default | `email`): the dialog opens a prefilled issue on the public GitHub repo
 * (`FEEDBACK_REPO`, the owner's choice of 21.11.2026, the way pendpost does it), or the mail app with a message to
 * the fixed recipient, the G08 hand-off before D217. Both targets stay fixed (G08 §6b); only the route is a choice.
 * Person scope: the person reporting picks how they report, in every mandate.
 */

import type { PrefArea, PrefDef } from './types.js';

const FEEDBACK: PrefArea = { id: 'feedback', label: { en: 'Feedback', 'de-CH': 'Feedback' } };

export const FEEDBACK_PREFS: readonly PrefDef[] = [
  {
    key: 'feedback.channel',
    schema: { type: 'enum', values: ['github', 'email'] },
    default: 'github',
    scope: 'person',
    area: FEEDBACK,
    label: { en: 'Send feedback via', 'de-CH': 'Feedback senden über' },
    description: {
      en: 'A prefilled issue on GitHub, which is public, or an email to hello@tillbooks.ch.',
      'de-CH': 'Ein vorausgefülltes Issue auf GitHub, das öffentlich ist, oder eine E-Mail an hello@tillbooks.ch.',
    },
    valueLabels: {
      github: { en: 'GitHub', 'de-CH': 'GitHub' },
      email: { en: 'Email', 'de-CH': 'E-Mail' },
    },
  },
];
