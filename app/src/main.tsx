import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router-dom';

import './styles/global.css';
import { TillClientProvider } from './lib/client-context';
import { PrefsProvider } from './lib/prefs';
import { SettingsLive } from './lib/SettingsLive';
import { I18nProvider } from './i18n';
import { ThemeProvider } from './app/theme';
import { DensityProvider } from './app/density';
import { MotionLevelStamp } from './lib/motion';
import { FormatPrefsStamp } from './app/formatPrefs';
import { LocaleStamp } from './app/locale';
import { WorkspaceProvider } from './app/workspace';
import { FeedbackProvider } from './components/FeedbackProvider';
import { ErrorBoundary } from './app/ErrorBoundary';
import { captureInviteDeepLink } from './app/identity';
import { router } from './app/router';
import { AddressWaits } from './surfaces/Setup/profile/AddressWaits';

// M03 invite (N4b): capture `?invite=<token>` BEFORE the router renders. The index route redirects
// `/` to the first rail surface with a string `to` and `replace`, which drops the query string, so
// a mount-time read would always find the token already gone. The capture stashes the token for the
// not-a-member page's prefill and strips it from the URL in the same breath (token hygiene: a
// bearer-shaped token must not linger in browser history). Prefill only: nothing auto-redeems.
captureInviteDeepLink();

const root = document.getElementById('root');
if (!root) throw new Error('No #root element. index.html is the only place it should come from.');

createRoot(root).render(
  <StrictMode>
    <TillClientProvider>
      <I18nProvider>
        <WorkspaceProvider>
          {/* D178 point 7: the person's preferences live in the engine, so the theme and the density
              read them through the one preference store, which needs the client and the workspace.
              Nothing above this line paints, so the order costs no flash; the store's boot cache
              answers the stored theme before the engine does. */}
          <PrefsProvider>
            {/* D311 point 4: a setting changed in another tab or by the agent shows here without a reload. */}
            <SettingsLive />
            <ThemeProvider>
              <DensityProvider>
                {/* D178 point 14: the person's motion level, stamped on the root like the density. */}
                <MotionLevelStamp />
                {/* D195: the person's date format and amount signs, for the plain formatters. */}
                <FormatPrefsStamp />
                {/* D257 item 6: the person's language (`appearance.language`), applied at load and on change. */}
                <LocaleStamp />
                {/* The feedback context sits OUTSIDE the boundary on purpose: a render throw must not
                    take the thing that reports it with it. The boundary then wraps the router, so a
                    throw inside any surface lands on a recoverable panel instead of blanking the
                    document, which is what happens today. */}
                <FeedbackProvider>
                  <ErrorBoundary>
                    <RouterProvider router={router} />
                  </ErrorBoundary>
                  {/* An address that is not stored yet outlives its page. */}
                  <AddressWaits onOpen={(path) => void router.navigate(path)} />
                </FeedbackProvider>
              </DensityProvider>
            </ThemeProvider>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  </StrictMode>,
);
