/** What the head card of the MWST-Abrechnung SAYS, for the suites: read off the screen, never off a prop. */
import recorded from './company-profile.fixture.json';

/** The six steps in one sentence: «Schritt 4 von 6: im ePortal einreichen», or «Alle 6 Schritte erledigt». Empty while no strip is drawn. */
export function stepsLine(): string {
  const strip = document.querySelector('.vr-card .vr-journey');
  if (strip === null) return '';
  const steps = [...strip.querySelectorAll('.vr-step')];
  const now = steps.find((s) => s.getAttribute('aria-current') === 'step');
  if (now === undefined) return `Alle ${steps.length} Schritte erledigt`;
  const words = now.querySelector('.vr-step-words')?.cloneNode(true) as HTMLElement;
  words.querySelectorAll('.visually-hidden').forEach((el) => el.remove());
  return `Schritt ${now.getAttribute('data-step')} von ${steps.length}: ${(words.textContent ?? '').trim()}`;
}

/** The period the head card calls filed, null while it does not. */
export function filedPeriod(): string | null {
  const card = document.querySelector('.vr-card');
  const word = card?.querySelector('.vr-state')?.textContent ?? '';
  return word.includes('eingereicht') ? (card?.querySelector('.vr-head-period')?.textContent ?? '') : null;
}

/**
 * `get_company_profile` as the engine answers it, the two facts this surface reads. The one mock of it here:
 * `test/vat/studio-vat-return-fixture.test.mjs` holds the recording against the live engine, because a mock in another
 * shape hid that a EUR book was printed in CHF.
 */
export function companyProfile(facts: { baseCurrency?: string; mwstNo?: string } = {}) {
  return { ...recorded, profile: { ...recorded.profile, ...facts } };
}
