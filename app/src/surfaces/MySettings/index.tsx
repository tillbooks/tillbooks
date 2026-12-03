/**
 * Public entry point for Meine Einstellungen (D178 point 7), wired at `/my-settings` in `router.tsx`.
 *
 * D216 E3: one shell for both settings pages. The route renders the Einstellungen shell, which shows Meine
 * Einstellungen as its rail's first entry (the person's preferences in the settings columns). `MySettings` stays
 * the page body on its own, for its suite.
 */
import Settings from '../Settings/Settings';

export { MySettings } from './MySettings';

export default function MySettingsRoute() {
  return <Settings />;
}
