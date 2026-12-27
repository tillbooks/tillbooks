import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

import '../src/styles/global.css';
import { ThemeProvider } from '../src/app/theme';
import { WorkspaceProvider } from '../src/app/workspace';
import { I18nProvider } from '../src/i18n';
import { TillClient } from '../src/lib/client';
import { TillClientProvider } from '../src/lib/client-context';
import { PrefsProvider } from '../src/lib/prefs';
import { prefsTransport, WorkspaceDemo } from './workspaceDemo';
import './workspace-demo.css';

createRoot(document.getElementById('root')!).render(
  <MemoryRouter>
    <TillClientProvider client={new TillClient(prefsTransport(window.localStorage))}>
      <I18nProvider initialLocale="de-CH">
        <WorkspaceProvider initialId="ws_demo">
          <PrefsProvider>
            <ThemeProvider>
              <div className="frame">
                <nav className="demo-rail" aria-label="Menü">
                  TILL
                </nav>
                <main>
                  <WorkspaceDemo />
                </main>
              </div>
            </ThemeProvider>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  </MemoryRouter>,
);
