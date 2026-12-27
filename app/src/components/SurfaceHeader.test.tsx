/**
 * SurfaceHeader, the shared page header (D118 B2).
 *
 * The contract: an h1 title (optionally id'd for the surface's aria-labelledby), an optional
 * subtitle, an inline help slot, and a right-aligned actions slot. Renders regardless of state, so
 * the title stops being duplicated across a surface's early returns. axe clean in both themes.
 *
 * P6: no hairline at rest; `data-stuck` (the hairline's hook in SurfaceHeader.css) arrives only once
 * the scroll region has scrolled content under the pinned header, and leaves again at the top.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { axe } from 'jest-axe';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { ThemeProvider, type Theme } from '../app/theme';
import { I18nProvider } from '../i18n';
import { SurfaceHeader, backState, backFromState, useBackHere } from './SurfaceHeader';
import { SurfaceHelp } from './SurfaceHelp';

function renderHeader(
  props: Partial<React.ComponentProps<typeof SurfaceHeader>> = {},
  theme: Theme = 'light',
) {
  return render(
    <ThemeProvider initialTheme={theme}>
      <SurfaceHeader title="Kontakte" {...props} />
    </ThemeProvider>,
  );
}

describe('SurfaceHeader', () => {
  it('renders the title as the surface heading', () => {
    renderHeader();
    expect(screen.getByRole('heading', { level: 1, name: 'Kontakte' })).toBeInTheDocument();
  });

  it('gives the heading an id when asked, for the surface aria-labelledby', () => {
    renderHeader({ titleId: 'contacts-title' });
    expect(screen.getByRole('heading', { level: 1 })).toHaveAttribute('id', 'contacts-title');
  });

  it('D262 round 3: while a filter hides rows the count reads "n von N"; equal counts show the number alone', () => {
    const { unmount } = render(
      <I18nProvider initialLocale="de-CH">
        <SurfaceHeader title="Pendenzen" count={12} countOf={44} />
      </I18nProvider>,
    );
    expect(document.querySelector('.surface-header-count')?.textContent).toBe('12 von 44');
    unmount();
    render(
      <I18nProvider initialLocale="de-CH">
        <SurfaceHeader title="Pendenzen" count={44} countOf={44} />
      </I18nProvider>,
    );
    expect(document.querySelector('.surface-header-count')?.textContent).toBe('44');
  });

  describe('on a phone: one row, always (COMPONENTS.md 1)', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/components/SurfaceHeader.css'), 'utf8');
    const width = (el: string, of: { scrollWidth: number; clientWidth: number }) =>
      (['scrollWidth', 'clientWidth'] as const).map((side) => vi.spyOn(HTMLElement.prototype, side, 'get').mockImplementation(function (this: HTMLElement) { return this.matches(el) ? of[side] : 0; }));
    const show = (props: Partial<React.ComponentProps<typeof SurfaceHeader>>) => render(<I18nProvider initialLocale="de-CH"><SurfaceHeader title="Bestandeskorrekturen" {...props} /></I18nProvider>);
    beforeEach(() => vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width: 767px'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined })));
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it('shows the number found alone; a reader hears out of how many', () => {
      const { container } = show({ count: 1030, countOf: 2000 });
      const count = container.querySelector('.surface-header-count') as HTMLElement;
      expect(count.querySelector('[aria-hidden]')?.textContent).toBe("1'030");
      expect(count.querySelector('.visually-hidden')?.textContent).toBe("1'030 von 2'000");
    });

    it('a title that is cut says its words on hover, one that fits says nothing', async () => {
      width('.surface-header-title', { scrollWidth: 200, clientWidth: 90 });
      const { container, unmount } = show({ count: 5 });
      const name = container.querySelector('.surface-header-name') as HTMLElement;
      await userEvent.hover(name);
      expect(container.querySelector('.tooltip')).toHaveClass('is-open');
      expect(container.querySelector('.tooltip')).toHaveTextContent('Bestandeskorrekturen');
      unmount();
      vi.restoreAllMocks();
      width('.surface-header-title', { scrollWidth: 90, clientWidth: 90 });
      const fits = show({ count: 5 }).container;
      await userEvent.hover(fits.querySelector('.surface-header-name') as HTMLElement);
      expect(fits.querySelector('.tooltip')).toBeNull();
    });

    it('the count leaves the row before the title is cut; a reader still hears it, and it stands in the hover words', async () => {
      // The title asks for 90 px and has 60 beside the count, 90 without it.
      const without = (el: HTMLElement) => el.closest('[data-count-away]') !== null;
      vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.matches('.surface-header-title') ? 90 : 0; });
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.matches('.surface-header-title') ? (without(this) ? 90 : 60) : 0; });
      const { container } = show({ count: 12, countOf: 200 });
      const header = container.querySelector('.surface-header') as HTMLElement;
      expect(header).toHaveAttribute('data-count-away');
      expect(css).toMatch(/\.surface-header\[data-count-away\] \.surface-header-count \{[^}]*position: absolute;[^}]*clip-path: inset\(50%\)/);
      expect(container.querySelector('.surface-header-count .visually-hidden')?.textContent).toBe('12 von 200');
      await userEvent.hover(container.querySelector('.surface-header-name') as HTMLElement);
      expect(container.querySelector('.tooltip')?.textContent).toBe('Bestandeskorrekturen, 12 von 200');
    });

    it('a title that fits beside its count keeps it', () => {
      width('.surface-header-title', { scrollWidth: 90, clientWidth: 90 });
      expect(show({ count: 12 }).container.querySelector('.surface-header')).not.toHaveAttribute('data-count-away');
    });

    it('the name of the open view stands in the title’s place, and says its words where it is cut', () => {
      width('.view-names__words', { scrollWidth: 200, clientWidth: 40 });
      const { container } = show({ titleMenu: <button type="button"><span className="view-names__words">Kabel für Musterwil</span></button> });
      expect(container.querySelector('.tooltip')).toHaveTextContent('Kabel für Musterwil');
      expect(screen.getByRole('heading', { level: 1, name: 'Bestandeskorrekturen' })).toBeInTheDocument();
    });

    it('icons alone never leave the row: the name asks for no room when it is laid, the icons stand edge to edge', () => {
      const icons = [...css.matchAll(/\.surface-header:where\(:not\(\.surface-header--record\):has\(> \.surface-header-actions \.btn--icon\)[^{]*\)\)\)([^{]*)\{([^}]*)\}/g)].map((m) => [(m[1] ?? '').trim(), m[2] ?? ''] as const);
      const of = (part: string) => icons.find(([to]) => to === part)?.[1] ?? '';
      expect(of('.surface-header-titleline > .tooltip-wrap')).toMatch(/flex: 1 1 0;\s+max-width: max-content;/);
      expect(of('.surface-header-title')).toMatch(/text-overflow: ellipsis;\s+white-space: nowrap;/);
      expect(of('> .surface-header-actions')).toMatch(/flex: 0 0 auto;\s+flex-wrap: nowrap;\s+gap: 0;/);
    });
  });

  it('renders a fact under the title: a period, a method, a name', () => {
    renderHeader({ subtitle: '01.01. bis 31.12.2026' });
    expect(screen.getByText('01.01. bis 31.12.2026')).toBeInTheDocument();
  });

  it('a sentence about the page is no line: it opens the page’s help, or brings the (?) itself (S15)', async () => {
    const user = userEvent.setup();
    const { unmount } = render(
      <I18nProvider initialLocale="de-CH">
        <SurfaceHeader title="Kontakte" about="houseBook" help={<SurfaceHelp surface="Contacts" />} />
      </I18nProvider>,
    );
    expect(screen.queryByText(/Deine Hausregeln/)).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    await user.click(screen.getByRole('button'));
    expect(screen.getByText(/Deine Hausregeln/)).toBeInTheDocument();
    unmount();
    render(
      <I18nProvider initialLocale="de-CH">
        <SurfaceHeader title="Kontakte" about="houseBook" />
      </I18nProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Hilfe zu Kontakte' }));
    expect(screen.getByText(/Deine Hausregeln/)).toBeInTheDocument();
  });

  it('omits the subtitle when none is given', () => {
    const { container } = renderHeader();
    expect(container.querySelector('.surface-header-subtitle')).toBeNull();
  });

  it('hosts an inline help slot beside the title, outside the heading so its name stays the title (D187)', () => {
    renderHeader({ help: <button type="button">Hilfe</button> });
    const heading = screen.getByRole('heading', { level: 1 });
    const help = screen.getByRole('button', { name: 'Hilfe' });
    expect(heading).not.toContainElement(help);
    expect(heading.parentElement).toContainElement(help);
    expect(heading.textContent).not.toContain('Hilfe');
  });

  it('renders the actions slot, and omits the actions container when empty', () => {
    const { container, rerender } = renderHeader({
      actions: (
        <button type="button" className="btn btn--primary">
          Neu
        </button>
      ),
    });
    expect(screen.getByRole('button', { name: 'Neu' })).toBeInTheDocument();

    rerender(
      <ThemeProvider initialTheme="light">
        <SurfaceHeader title="Kontakte" />
      </ThemeProvider>,
    );
    expect(container.querySelector('.surface-header-actions')).toBeNull();
  });

  it.each(['light', 'dark'] as const)('has no axe violations in the %s theme', async (theme) => {
    const { container } = renderHeader(
      {
        titleId: 'contacts-title',
        subtitle: 'Alle Kunden und Lieferanten',
        actions: (
          <button type="button" className="btn btn--primary">
            Neu
          </button>
        ),
      },
      theme,
    );
    const results = await axe(container, {
      rules: { region: { enabled: false } },
    });
    expect(results).toHaveNoViolations();
  });

  describe('the scrolled-state hairline (P6)', () => {
    function renderInMain() {
      return render(
        <ThemeProvider initialTheme="light">
          <main>
            <SurfaceHeader title="Journal" />
            <p>Inhalt</p>
          </main>
        </ThemeProvider>,
      );
    }

    async function scrollMainTo(main: HTMLElement, top: number) {
      Object.defineProperty(main, 'scrollTop', { configurable: true, value: top });
      await act(async () => {
        fireEvent.scroll(main);
      });
    }

    it('carries no data-stuck at rest', () => {
      const { container } = renderInMain();
      expect(container.querySelector('.surface-header')).not.toHaveAttribute('data-stuck');
    });

    it('stamps data-stuck once main scrolls content under it, and drops it back at the top', async () => {
      const { container } = renderInMain();
      const main = container.querySelector('main') as HTMLElement;
      const header = container.querySelector('.surface-header') as HTMLElement;

      await scrollMainTo(main, 120);
      await waitFor(() => expect(header).toHaveAttribute('data-stuck'));

      await scrollMainTo(main, 0);
      await waitFor(() => expect(header).not.toHaveAttribute('data-stuck'));
    });

    it('stays unstuck while a banner above it keeps it below the pin line', async () => {
      const { container } = renderInMain();
      const main = container.querySelector('main') as HTMLElement;
      const header = container.querySelector('.surface-header') as HTMLElement;
      // Scrolled, but the header's top is still 40px below main's padding edge: it is not pinned.
      header.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 40, width: 800, height: 60 });

      await scrollMainTo(main, 8);
      // Give the frame-coalesced measure its frame before asserting the negative.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(header).not.toHaveAttribute('data-stuck');
    });

    it('renders outside a main without tracking anything', () => {
      const { container } = renderHeader();
      expect(container.querySelector('.surface-header')).not.toHaveAttribute('data-stuck');
    });
  });
});

/* D201 point 6 and D204: the back slot (fed by the navigation state) and the settings icon. */
describe('SurfaceHeader: the back chevron and the settings link (D201, D204)', () => {
  function Probe() {
    const location = useLocation();
    return <div data-testid="loc">{location.pathname}</div>;
  }
  function renderRouted(
    props: Partial<React.ComponentProps<typeof SurfaceHeader>>,
    entry: { pathname: string; state?: unknown },
  ) {
    return render(
      <ThemeProvider initialTheme="light">
        <I18nProvider>
          <MemoryRouter initialEntries={[entry]}>
            <Routes>
              <Route
                path="*"
                element={
                  <>
                    <SurfaceHeader title="Bankzeilen" {...props} />
                    <Probe />
                  </>
                }
              />
            </Routes>
          </MemoryRouter>
        </I18nProvider>
      </ThemeProvider>,
    );
  }

  it('shows no back chevron when the page was not drilled into', () => {
    renderRouted({}, { pathname: '/bank' });
    expect(screen.queryByRole('link', { name: /Zurück zu/ })).toBeNull();
  });

  it('shows the way back named after the origin when location.state.from is set, and goes there', async () => {
    renderRouted({}, { pathname: '/bank', state: backState('/overview', 'Übersicht') });
    const back = screen.getByRole('link', { name: 'Zurück zu Übersicht' });
    expect(back).toHaveTextContent('Übersicht');
    expect(back).toHaveAttribute('href', '/overview');
    await userEvent.click(back);
    expect(screen.getByTestId('loc')).toHaveTextContent('/overview');
  });

  it('ignores a malformed state, takes an explicit back over the state, and back={false} suppresses it', () => {
    const { unmount } = renderRouted({}, { pathname: '/bank', state: { from: { path: 'http://x', label: 'X' } } });
    expect(screen.queryByRole('link', { name: /Zurück zu/ })).toBeNull();
    unmount();
    const second = renderRouted({ back: { path: '/area/bank', label: 'Bank' } }, { pathname: '/bank', state: backState('/overview', 'Übersicht') });
    expect(screen.getByRole('link', { name: 'Zurück zu Bank' })).toHaveAttribute('href', '/area/bank');
    second.unmount();
    renderRouted({ back: false }, { pathname: '/bank', state: backState('/overview', 'Übersicht') });
    expect(screen.queryByRole('link', { name: /Zurück zu/ })).toBeNull();
  });

  it('renders one settings icon that opens the page settings section', async () => {
    renderRouted({ settingsHref: '/settings/bank' }, { pathname: '/bank' });
    const gear = screen.getByRole('button', { name: 'Einstellungen' });
    expect(gear).toHaveAccessibleDescription('Für diese Seite');
    await userEvent.click(gear);
    expect(screen.getByTestId('loc')).toHaveTextContent('/settings/bank');
  });

  it('has no axe violations with the back chevron and the settings icon', async () => {
    const { container } = renderRouted({ settingsHref: '/settings/bank' }, { pathname: '/bank', state: backState('/overview', 'Übersicht') });
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('SurfaceHeader: a full row never takes the notice\'s words (owner, 16.12.2026)', () => {
  // The owner saw a bare «Ja / Nein» on the Übersicht: the full-row rule hid the question «Nach neuen Versionen
  // suchen?» and «<version> installiert». On a full row the notice now takes its own line, with its words.
  const css = readFileSync(resolve(process.cwd(), 'src/components/SurfaceHeader.css'), 'utf8');
  const compactRules = [...css.matchAll(/([^{}]*data-notice-compact[^{}]*)\{([^}]*)\}/g)].map((m) => ({ selector: m[1] ?? '', body: m[2] ?? '' }));

  it('no full-row rule hides or clips a notice title', () => {
    expect(compactRules.length).toBeGreaterThan(0);
    for (const rule of compactRules) {
      expect(rule.selector).not.toMatch(/whatsnew-toast-title/);
      expect(rule.body).not.toMatch(/clip-path|display:\s*none|visibility:\s*hidden/);
    }
  });

  it('on a full row the notice takes its own full-width line after the title row', () => {
    const notice = compactRules.find((r) => /> \.surface-header-notice:not\(:empty\)\s*$/.test(r.selector.trim()));
    expect(notice?.body).toMatch(/flex:\s*0 0 100%/);
    expect(compactRules.some((r) => /flex-wrap:\s*wrap/.test(r.body))).toBe(true);
  });
});

describe('the head of a record (D324)', () => {
  const record = (name: 'heading' | 'copy' | 'none') =>
    render(
      <MemoryRouter initialEntries={['/items/item_x?tab=preise']}>
        <ThemeProvider initialTheme="light">
          <I18nProvider initialLocale="de-CH">
            <SurfaceHeader title="Dose 60 mm" titleAside="D-0060" back={{ path: '/items', label: 'Artikel' }} record={{ name, lead: <button type="button">Nächster</button> }} />
          </I18nProvider>
        </ThemeProvider>
      </MemoryRouter>,
    );

  it('is the page\'s heading where the name stands nowhere else', () => {
    record('heading');
    expect(screen.getByRole('heading', { level: 1, name: 'Dose 60 mm' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Nächster' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Artikel/ })).toHaveAttribute('href', '/items');
  });

  it.each([
    ['copy', 'true'],
    ['none', 'false'],
  ] as const)('with «%s» leaves the heading to the page and keeps its own name for the eye alone', (name, shown) => {
    record(name);
    expect(screen.queryByRole('heading')).toBeNull();
    const copy = screen.getByText('Dose 60 mm');
    expect(copy).toHaveAttribute('aria-hidden', 'true');
    expect(copy).toHaveAttribute('data-shown', shown);
  });
});

describe('a way of several pages', () => {
  const Page = ({ title, to }: { title: string; to: string }) => (
    <>
      <SurfaceHeader title={title} />
      <Link to={to} state={useBackHere(title)}>weiter</Link>
    </>
  );
  const walk = () =>
    render(
      <MemoryRouter initialEntries={['/umsatz?figure=umsatz']}>
        <ThemeProvider initialTheme="light">
          <I18nProvider initialLocale="de-CH">
            <Routes>
              <Route path="/umsatz" element={<Page title="Umsatz" to="/rechnung" />} />
              <Route path="/rechnung" element={<Page title="Rechnung" to="/journal" />} />
              <Route path="/journal" element={<Page title="Journal" to="/rechnung" />} />
            </Routes>
          </I18nProvider>
        </ThemeProvider>
      </MemoryRouter>,
    );
  const next = () => userEvent.click(screen.getByRole('link', { name: 'weiter' }));

  it('after a step back the page still knows where it was opened from', async () => {
    walk();
    await next();
    await next();
    await userEvent.click(screen.getByRole('link', { name: 'Zurück zu Rechnung' }));
    const arrow = screen.getByRole('link', { name: 'Zurück zu Umsatz' });
    expect(arrow).toHaveAttribute('href', '/umsatz?figure=umsatz');
    await userEvent.click(arrow);
    expect(screen.getByRole('heading', { name: 'Umsatz' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Zurück/ })).toBeNull();
  });

  it('two pages that link to each other remember the last five steps, not all', () => {
    let state: unknown = null;
    for (let i = 0; i < 40; i += 1) state = backState(`/p${i}`, `P${i}`, state);
    const path: string[] = [];
    for (let at = backFromState(state); at; at = at.from ?? null) path.push(at.path);
    expect(path).toEqual(['/p39', '/p38', '/p37', '/p36', '/p35']);
  });
});
