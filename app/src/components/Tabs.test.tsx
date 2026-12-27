/**
 * Tabs, the shared WAI-ARIA tablist (D118 B2).
 *
 * The APG contract is asserted: roving tabindex (one Tab stop), arrow keys with wraparound plus
 * Home/End, `aria-selected`, each tab wired to its panel via `aria-controls` / `aria-labelledby`, and
 * inactive panels hidden but mounted. axe clean in both themes.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';

import { ThemeProvider, type Theme } from '../app/theme';
import { Tabs, type TabItem } from './Tabs';

function items(): TabItem[] {
  return [
    { id: 'address', label: 'Adresse', panel: <p>Adressfelder</p> },
    { id: 'contacts', label: 'Kontakte', panel: <p>Ansprechpersonen</p> },
    { id: 'notes', label: 'Notizen', panel: <input aria-label="Notiz" /> },
  ];
}

function Host({ theme = 'light', initial = 'address' }: { theme?: Theme; initial?: string }) {
  const [active, setActive] = useState(initial);
  return (
    <ThemeProvider initialTheme={theme}>
      <Tabs tabs={items()} activeId={active} onChange={setActive} label="Kontaktdetails" />
    </ThemeProvider>
  );
}

describe('Tabs, the ARIA contract', () => {
  it('is a labelled tablist of tabs, each wired to its panel', () => {
    render(<Host />);
    const list = screen.getByRole('tablist', { name: 'Kontaktdetails' });
    expect(list).toBeInTheDocument();

    const first = screen.getByRole('tab', { name: 'Adresse' });
    const panel = screen.getByRole('tabpanel', { name: 'Adresse' });
    expect(first).toHaveAttribute('aria-controls', panel.id);
    expect(panel).toHaveAttribute('aria-labelledby', first.id);
  });

  it('marks exactly the active tab selected and shows only its panel', () => {
    render(<Host />);
    expect(screen.getByRole('tab', { name: 'Adresse' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Kontakte' })).toHaveAttribute('aria-selected', 'false');
    // Only the active panel is exposed; the others are mounted but hidden.
    expect(screen.getByRole('tabpanel', { name: 'Adresse' })).toBeVisible();
    expect(screen.queryByRole('tabpanel', { name: 'Kontakte' })).toBeNull();
  });

  it('is a single Tab stop: only the active tab is tabbable', () => {
    render(<Host />);
    expect(screen.getByRole('tab', { name: 'Adresse' })).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('tab', { name: 'Kontakte' })).toHaveAttribute('tabindex', '-1');
    expect(screen.getByRole('tab', { name: 'Notizen' })).toHaveAttribute('tabindex', '-1');
  });

  it('selects on click', async () => {
    render(<Host />);
    await userEvent.click(screen.getByRole('tab', { name: 'Kontakte' }));
    expect(screen.getByRole('tab', { name: 'Kontakte' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel', { name: 'Kontakte' })).toBeVisible();
  });

  it('moves selection and focus with the arrow keys, wrapping at both ends', async () => {
    render(<Host />);
    screen.getByRole('tab', { name: 'Adresse' }).focus();

    await userEvent.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'Kontakte' })).toHaveFocus();
    expect(screen.getByRole('tab', { name: 'Kontakte' })).toHaveAttribute('aria-selected', 'true');

    await userEvent.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'Notizen' })).toHaveFocus();

    // Wraps forward to the first.
    await userEvent.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'Adresse' })).toHaveFocus();

    // And backward to the last.
    await userEvent.keyboard('{ArrowLeft}');
    expect(screen.getByRole('tab', { name: 'Notizen' })).toHaveFocus();
  });

  it('Home and End jump to the first and last tab', async () => {
    render(<Host initial="contacts" />);
    screen.getByRole('tab', { name: 'Kontakte' }).focus();

    await userEvent.keyboard('{End}');
    expect(screen.getByRole('tab', { name: 'Notizen' })).toHaveFocus();
    expect(screen.getByRole('tab', { name: 'Notizen' })).toHaveAttribute('aria-selected', 'true');

    await userEvent.keyboard('{Home}');
    expect(screen.getByRole('tab', { name: 'Adresse' })).toHaveFocus();
  });

  it.each(['light', 'dark'] as const)('has no axe violations in the %s theme', async (theme) => {
    const { container } = render(<Host theme={theme} />);
    const results = await axe(container, {
      rules: { region: { enabled: false }, 'page-has-heading-one': { enabled: false } },
    });
    expect(results).toHaveNoViolations();
  });
});

describe('Tabs, one shared panel rendered by the caller', () => {
  function SharedHost({ theme = 'light' }: { theme?: Theme }) {
    const [active, setActive] = useState('live');
    return (
      <ThemeProvider initialTheme={theme}>
        <Tabs
          tabs={[
            { id: 'live', label: 'Laufend' },
            { id: 'archive', label: 'Archiv' },
          ]}
          activeId={active}
          onChange={setActive}
          label="Journal"
        >
          {active === 'live' ? <p>Laufende Buchungen</p> : <p>Archivierte Buchungen</p>}
        </Tabs>
      </ThemeProvider>
    );
  }

  it('renders one tabpanel labelled by the active tab, and only the active tab controls it', async () => {
    render(<SharedHost />);
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1);
    const live = screen.getByRole('tab', { name: 'Laufend' });
    const archive = screen.getByRole('tab', { name: 'Archiv' });
    const panel = screen.getByRole('tabpanel', { name: 'Laufend' });
    expect(panel).toHaveTextContent('Laufende Buchungen');
    expect(live).toHaveAttribute('aria-controls', panel.id);
    expect(archive).not.toHaveAttribute('aria-controls');

    await userEvent.click(archive);
    const after = screen.getByRole('tabpanel', { name: 'Archiv' });
    expect(after).toHaveTextContent('Archivierte Buchungen');
    expect(archive).toHaveAttribute('aria-controls', after.id);
    expect(live).not.toHaveAttribute('aria-controls');
  });

  it.each(['light', 'dark'] as const)('has no axe violations in the %s theme', async (theme) => {
    const { container } = render(<SharedHost theme={theme} />);
    const results = await axe(container, {
      rules: { region: { enabled: false }, 'page-has-heading-one': { enabled: false } },
    });
    expect(results).toHaveNoViolations();
  });
});

describe('Tabs, vertical orientation', () => {
  it('reports aria-orientation and walks with the up and down arrows', async () => {
    function Vertical() {
      const [active, setActive] = useState('address');
      return (
        <Tabs tabs={items()} activeId={active} onChange={setActive} label="Kategorien" orientation="vertical" />
      );
    }
    const { container } = render(<Vertical />);
    expect(screen.getByRole('tablist', { name: 'Kategorien' })).toHaveAttribute('aria-orientation', 'vertical');
    expect(container.querySelector('.tabs')).toHaveClass('tabs--vertical');
    screen.getByRole('tab', { name: 'Adresse' }).focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(screen.getByRole('tab', { name: 'Kontakte' })).toHaveFocus();
    await userEvent.keyboard('{ArrowUp}');
    expect(screen.getByRole('tab', { name: 'Adresse' })).toHaveFocus();
  });

  it('keeps one Tab stop on the first tab when activeId names no tab', () => {
    render(<Tabs tabs={items()} activeId="missing" onChange={() => undefined} label="Kontaktdetails" />);
    expect(screen.getByRole('tab', { name: 'Adresse' })).toHaveAttribute('tabindex', '0');
  });
});

describe('Tabs, the stylesheet (K-11)', () => {
  const css = readFileSync(resolve(process.cwd(), 'src/components/Tabs.css'), 'utf8');

  it('sits in the control band and marks the active tab with the tinted pill', () => {
    expect(css).toMatch(/\.tabs-tab\s*\{[^}]*height:\s*var\(--t-control-h\)/);
    const active = /\.tabs-tab--active,[^{]*\{([^}]*)\}/.exec(css);
    expect(active).not.toBeNull();
    expect(active![1]).toMatch(/background:\s*var\(--t-accent-soft\)/);
    expect(active![1]).toMatch(/color:\s*var\(--t-accent\)/);
  });

  it('scrolls a horizontal strip inside itself instead of widening the page (class j)', () => {
    const rule = /\.tabs-list:not\(\.tabs--vertical > \.tabs-list\)\s*\{([^}]*)\}/.exec(css);
    expect(rule).not.toBeNull();
    expect(rule![1]).toMatch(/overflow-x:\s*auto/);
    expect(rule![1]).toMatch(/padding-top:\s*2px/);
  });

  it('draws no accent bar: no accent border and no inset accent shadow', () => {
    expect(css).not.toMatch(/border-(?:left|right|bottom)[^;]*--t-accent/);
    expect(css).not.toMatch(/inset[^;]*--t-accent/);
  });

  it('gives each tab a transparent border for the focus cue and colour-only hover transitions', () => {
    expect(css).toMatch(/\.tabs-tab\s*\{[^}]*border:\s*1px solid transparent/);
    expect(css).toMatch(/transition:[^;]*var\(--t-motion-hover\)/);
  });
});

describe('Tabs, the panel is no focus stop of its own (D197)', () => {
  it('a panel whose content holds a control is not a tab stop: Tab from the strip lands on the control', async () => {
    render(<Host initial="notes" />);
    const panel = screen.getByRole('tabpanel', { name: 'Notizen' });
    expect(panel).not.toHaveAttribute('tabindex');
    screen.getByRole('tab', { name: 'Notizen' }).focus();
    await userEvent.tab();
    expect(screen.getByRole('textbox', { name: 'Notiz' })).toHaveFocus();
  });

  it('a panel with nothing focusable keeps its stop, so a keyboard still reaches it', () => {
    render(<Host />);
    expect(screen.getByRole('tabpanel', { name: 'Adresse' })).toHaveAttribute('tabindex', '0');
  });

  it('a panel whose controls arrive later drops its stop as they land', async () => {
    function Late() {
      const [ready, setReady] = useState(false);
      return (
        <Tabs
          tabs={[{ id: 'a', label: 'Liste', panel: ready ? <button type="button">Zeile</button> : <button type="button" onClick={() => setReady(true)} hidden>laden</button> }]}
          activeId="a"
          onChange={() => undefined}
          label="Liste"
        />
      );
    }
    render(<Late />);
    const panel = screen.getByRole('tabpanel', { name: 'Liste' });
    expect(panel).not.toHaveAttribute('tabindex');
    // The shared panel model too: one panel, labelled by the active tab.
    render(
      <Tabs tabs={[{ id: 'x', label: 'Leer' }]} activeId="x" onChange={() => undefined} label="Geteilt">
        <p>Nur Text</p>
      </Tabs>,
    );
    expect(screen.getByRole('tabpanel', { name: 'Leer' })).toHaveAttribute('tabindex', '0');
  });

  it('a tab says how many records it holds, in its name too; none says nothing', () => {
    render(
      <Tabs tabs={[{ id: 'a', label: 'Personen', count: 12 }, { id: 'b', label: 'Rollen', count: 0 }]} activeId="a" onChange={() => undefined} label="Zugriff">
        <p>Liste</p>
      </Tabs>,
    );
    expect(screen.getByRole('tab', { name: 'Personen 12' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Rollen' })).toBeInTheDocument();
  });

  it('draws no focus frame on a panel: no ring, no border colour', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/components/Tabs.css'), 'utf8');
    const rule = /\.tabs-panel:focus,\s*\.tabs-panel:focus-visible\s*\{([^}]*)\}/.exec(css);
    expect(rule).not.toBeNull();
    expect(rule![1]).toMatch(/box-shadow:\s*none/);
    expect(rule![1]).not.toMatch(/--t-focus-ring|--t-focus-border/);
  });
});

describe('Tabs, no word is cut (D324)', () => {
  /** Every tab is 100 px wide, the strip as wide as the test says. */
  function sized(strip: number, run: () => Promise<void>) {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.getAttribute('role') === 'tablist' ? strip : 0;
    });
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, 0, this.getAttribute('role') === 'tab' ? 100 : 0, 0);
    });
    return run().finally(() => {
      width.mockRestore();
      rect.mockRestore();
    });
  }
  const words = ['Artikel', 'Lager', 'Verkauf', 'Kosten', 'Stammdaten'];
  function Strip({ initial = 'Artikel' }: { initial?: string }) {
    const [active, setActive] = useState(initial);
    return (
      <Tabs
        look="line"
        label="Artikel"
        tabs={words.map((w) => ({ id: w, label: w }))}
        activeId={active}
        onChange={setActive}
        end={(noRoom) => noRoom.map((id) => <button key={id} type="button" onClick={() => setActive(id)}>{`Öffnen ${id}`}</button>)}
      >
        <p>{active}</p>
      </Tabs>
    );
  }
  const out = () => screen.getAllByRole('tab', { hidden: true }).filter((x) => x.className.includes('is-out')).map((x) => x.textContent);

  it('a tab without room for its whole word leaves the strip, and the menu at its end gets it', () =>
    sized(350, async () => {
      render(<Strip />);
      expect(out()).toEqual(['Kosten', 'Stammdaten']);
      // Opened from there it stands in the strip, whole, and another one makes room.
      await userEvent.click(screen.getByRole('button', { name: 'Öffnen Stammdaten' }));
      expect(out()).toEqual(['Verkauf', 'Kosten']);
      expect(screen.getByRole('tabpanel')).toHaveTextContent('Stammdaten');
    }));

  it('the arrow keys go through what stands in the strip', () =>
    sized(350, async () => {
      render(<Strip initial="Verkauf" />);
      screen.getByRole('tab', { name: 'Verkauf' }).focus();
      await userEvent.keyboard('{ArrowRight}');
      expect(screen.getByRole('tab', { name: 'Artikel' })).toHaveAttribute('aria-selected', 'true');
    }));

  it('with room for all, all of them stand there', () =>
    sized(500, async () => {
      render(<Strip />);
      expect(out()).toEqual([]);
    }));
});
