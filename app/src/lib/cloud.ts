/**
 * TILL Cloud as the Studio names it (Erste Schritte, D280, row `wo-one-launch-switch`): the website, the Studio and
 * the docs say the same about the Cloud and switch together on launch day. `CLOUD_STATUS` mirrors
 * `web/src/data/doors.ts`; `test/web/cloud-launch-switch.test.mjs` fails when the two differ.
 *
 * Before launch (`waitlist`, D263: built now, launched later) the first start's Cloud door leads to the waitlist page.
 * On launch day `live` and `CLOUD_SIGNIN_URL` turn it into «Anmelden».
 */
export type CloudStatus = 'waitlist' | 'live';

export const CLOUD_STATUS: CloudStatus = 'waitlist';
/** The Cloud's sign-in once it is live; null until then. */
export const CLOUD_SIGNIN_URL: string | null = null;
/** The waitlist page on the website, per locale. */
export const CLOUD_WAITLIST_URL = Object.freeze({ 'de-CH': 'https://tillbooks.ch/de/gehostet/', en: 'https://tillbooks.ch/en/hosted/' });
/** The self-hosting guide the server door links to (the same page as the website's server door). */
export const SELF_HOST_GUIDE_URL = 'https://docs.tillbooks.ch/self-hosting/under-an-hour';

/** A server address a person typed, as an https URL the browser may open, or null when it is not one. */
export function serverAddress(typed: string): string | null {
  const raw = typed.trim();
  if (raw === '') return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(url.hostname))) return null;
    if (!url.hostname.includes('.') && url.hostname !== 'localhost') return null;
    return url.origin + (url.pathname === '/' ? '/' : url.pathname);
  } catch {
    return null;
  }
}
