/**
 * D178 point 7, Meine Einstellungen. It renders what the engine's `prefs_list` says, grouped by area; a
 * choice applies at once through `prefs_set`; a row offers its reset once it differs from the default and
 * each group offers a reset of the whole area; the search narrows the rows and its filtered-empty state
 * clears it; a refusal is said in words beside the row and the value goes back. The five states: the
 * skeleton while the read is in flight, the read error with a retry, the empty registry, the groups, the
 * filtered-empty search. SYNTHETIC BY CONSTRUCTION: the catalogue below is invented.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { axe } from 'jest-axe';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider, formatDate, formatMoney, resetFormatPrefs } from '../../i18n';
import { ThemeProvider } from '../../app/theme';
import { DensityProvider } from '../../app/density';
import { CardFinish } from '../../app/finish';
import { FormatPrefsStamp } from '../../app/formatPrefs';
import { MotionLevelStamp } from '../../lib/motion';
import { usePref } from '../../lib/prefs';
import { PrefsProvider, resetPrefsModuleForTests, type PrefView } from '../../lib/prefs';
import { neverSettles, watchReads } from '../../test-transport';
import { MySettings, groupPrefs, prefMatches } from './MySettings';
import { PREF_DEFS } from '../../../../src/core/customization/prefDefs/index.js';

const T = (en: string, de: string) => ({ en, 'de-CH': de });
const APPEARANCE = { id: 'appearance', label: T('Appearance', 'Darstellung') };
const PROBE = { id: 'probe', label: T('Probe', 'Probe') };

function view(p: Partial<PrefView> & Pick<PrefView, 'key' | 'schema' | 'default' | 'area' | 'label'>): PrefView {
  return {
    value: p.default,
    isDefault: true,
    stale: false,
    scope: 'person',
    description: T('A description.', 'Eine Beschreibung.'),
    valueLabels: null,
    updatedAt: null,
    ...p,
  } as PrefView;
}

const CATALOG: PrefView[] = [
  view({
    key: 'appearance.theme',
    schema: { type: 'enum', values: ['light', 'dark', 'system'] },
    default: 'system',
    area: APPEARANCE,
    label: T('Colour scheme', 'Farbschema'),
    description: T('Light, dark, or the system.', 'Hell, dunkel oder wie dein System.'),
    valueLabels: { light: T('Light', 'Hell'), dark: T('Dark', 'Dunkel'), system: T('Same as system', 'Wie das System') },
  }),
  view({
    key: 'appearance.density',
    schema: { type: 'enum', values: ['komfortabel', 'kompakt'] },
    default: 'komfortabel',
    area: APPEARANCE,
    label: T('Density', 'Dichte'),
    description: T('Room for rows.', 'Raum für Zeilen.'),
    valueLabels: { komfortabel: T('Comfortable', 'Komfortabel'), kompakt: T('Compact', 'Kompakt') },
  }),
  view({ key: 'probe.rows', schema: { type: 'integer', min: 1, max: 50 }, default: 10, area: PROBE, label: T('Rows', 'Zeilen'), scope: 'workspace' }),
  view({ key: 'probe.flag', schema: { type: 'boolean' }, default: false, area: PROBE, label: T('Flag', 'Schalter') }),
  view({
    key: 'probe.order',
    schema: { type: 'json', root: 'array', maxBytes: 256 },
    default: [],
    value: ['b', 'a'],
    isDefault: false,
    area: PROBE,
    label: T('Order', 'Reihenfolge'),
    scope: 'workspace',
  }),
];

type Call = { action: string; input: Record<string, unknown> };

/** A fake engine over a catalogue: it stores what `prefs_set` sends and clears what `prefs_reset` names. */
function engine(catalog: PrefView[] = CATALOG, opts: { refuseSet?: string; failList?: number } = {}) {
  const rows = new Map(catalog.map((p) => [p.key, { ...p }]));
  const calls: Call[] = [];
  let failures = opts.failList ?? 0;
  const transport: Transport = async (action, input): Promise<RestResponse> => {
    calls.push({ action, input });
    if (action === 'prefs_list') {
      if (failures > 0) {
        failures -= 1;
        return { status: 422, body: { ok: false, error: 'transport_error' } };
      }
      return { status: 200, body: { ok: true, prefs: [...rows.values()], areas: [] } };
    }
    if (action === 'prefs_set') {
      if (opts.refuseSet !== undefined) return { status: 422, body: { ok: false, error: opts.refuseSet } };
      const row = rows.get(input.key as string)!;
      const previous = row.value;
      rows.set(row.key, { ...row, value: input.value as PrefView['value'], isDefault: false });
      return { status: 200, body: { ok: true, key: row.key, value: input.value, previousValue: previous, isDefault: false, changed: true } };
    }
    if (action === 'prefs_reset') {
      const keys = input.key !== undefined ? [input.key as string] : [...rows.values()].filter((p) => p.area.id === input.area).map((p) => p.key);
      const reset: string[] = [];
      for (const k of keys) {
        const row = rows.get(k)!;
        if (!row.isDefault) reset.push(k);
        rows.set(k, { ...row, value: row.default, isDefault: true });
      }
      return { status: 200, body: { ok: true, reset, changed: reset.length > 0 } };
    }
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  return { transport, calls, rows };
}

function renderPage(transport: Transport, workspaceId: string | null = 'ws_test') {
  return render(
    <MemoryRouter>
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId={workspaceId}>
            <PrefsProvider>
              <MySettings />
            </PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>,
  );
}

const row = (key: string) => document.querySelector(`.setting-row[data-key="${key}"]`) as HTMLElement;

beforeEach(() => {
  resetPrefsModuleForTests();
});

describe('Meine Einstellungen (D178 point 7)', () => {
  it('LOADING: the skeleton stands while prefs_list is in flight', async () => {
    const transport = watchReads(neverSettles);
    renderPage(transport);
    await transport.started('prefs_list');
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('heading', { name: 'Meine Einstellungen' })).toBeInTheDocument();
  });

  it('a failed read says so and retries', async () => {
    const e = engine(CATALOG, { failList: 1 });
    renderPage(e.transport);
    await userEvent.click(await screen.findByRole('button', { name: 'Erneut versuchen' }));
    expect(await screen.findByRole('region', { name: 'Darstellung' })).toBeInTheDocument();
    expect(e.calls.filter((c) => c.action === 'prefs_list')).toHaveLength(2);
  });

  it('an empty registry offers the way to the workspace settings', async () => {
    renderPage(engine([]).transport);
    expect(await screen.findByText('Noch keine persönlichen Einstellungen.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Einstellungen des Arbeitsbereichs öffnen' })).toHaveAttribute('href', '/setup');
  });

  it('without a workspace, it says so instead of asking the engine', () => {
    const e = engine();
    renderPage(e.transport, null);
    expect(e.calls).toEqual([]);
  });

  it('groups by area in registry order, with each value, its scope and whether it is the default', async () => {
    renderPage(engine().transport);
    const appearance = await screen.findByRole('region', { name: 'Darstellung' });
    expect(screen.getByRole('region', { name: 'Probe' })).toBeInTheDocument();
    const theme = within(row('appearance.theme'));
    expect(theme.getByRole('radio', { name: 'Wie das System' })).toHaveAttribute('aria-checked', 'true');
    // D187 (Einstellungen A): at its default a row offers no "Standard"; the page's own line says it is
    // yours, so only a setting that holds in this workspace alone says so after its explanation.
    expect(theme.queryByRole('button', { name: 'Auf Standard zurück' })).toBeNull();
    expect(row('appearance.theme')).not.toHaveTextContent('Gilt in jedem Arbeitsbereich.');
    expect(row('probe.rows')).toHaveTextContent('Gilt nur in diesem Arbeitsbereich.');
    // A structured preference is named, not shown as JSON, and offers its reset.
    const order = within(row('probe.order'));
    // One line of state ("Angepasst" or "Standard"), never "Standard: Standard" for a json value.
    expect(order.getByText('Angepasst')).toBeInTheDocument();
    expect(order.queryByText(/^Standard:/)).toBeNull();
    expect(order.getByRole('button', { name: 'Auf Standard zurück' })).toBeInTheDocument();
    // A group with nothing changed offers no "Alle zurücksetzen".
    expect(within(appearance).queryByRole('button', { name: 'Alle zurücksetzen' })).toBeNull();
  });

  it('a choice applies at once through prefs_set, then names the default and offers the reset', async () => {
    const e = engine();
    renderPage(e.transport);
    await screen.findByRole('region', { name: 'Darstellung' });
    await userEvent.click(within(row('appearance.theme')).getByRole('radio', { name: 'Dunkel' }));
    expect(within(row('appearance.theme')).getByRole('radio', { name: 'Dunkel' })).toHaveAttribute('aria-checked', 'true');
    await waitFor(() =>
      expect(e.calls.filter((c) => c.action === 'prefs_set').map((c) => c.input)).toEqual([
        { workspaceId: 'ws_test', key: 'appearance.theme', value: 'dark' },
      ]),
    );
    const theme = within(row('appearance.theme'));
    // "Standard" appears once the value is not the default, and its tooltip names the default.
    expect(await theme.findByText('Standard: Wie das System')).toBeInTheDocument();
    await userEvent.click(theme.getByRole('button', { name: 'Auf Standard zurück' }));
    await waitFor(() => expect(theme.getByRole('radio', { name: 'Wie das System' })).toHaveAttribute('aria-checked', 'true'));
    expect(e.calls.at(-1)).toEqual({ action: 'prefs_reset', input: { workspaceId: 'ws_test', key: 'appearance.theme' } });
  });

  it('D211: offers the open-groups choice, the area figures switch and the area arrangement from the real registry', async () => {
    const d211 = PREF_DEFS.filter((d) => ['nav.group_open', 'overview.area_figures', 'area.layout'].includes(d.key)).map((d) =>
      view({
        key: d.key,
        schema: d.schema as PrefView['schema'],
        default: d.default as PrefView['default'],
        area: d.area,
        label: d.label,
        description: d.description,
        valueLabels: (d.valueLabels ?? null) as PrefView['valueLabels'],
        scope: d.scope,
      }),
    );
    expect(d211.map((p) => p.key)).toEqual(['nav.group_open', 'overview.area_figures', 'area.layout']);
    const e = engine(d211);
    renderPage(e.transport);
    await screen.findByRole('region', { name: 'Menü' });
    const groups = within(row('nav.group_open'));
    expect(groups.getByRole('radio', { name: 'Mehrere gleichzeitig' })).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(groups.getByRole('radio', { name: 'Immer nur eine' }));
    await waitFor(() =>
      expect(e.calls.filter((c) => c.action === 'prefs_set').map((c) => c.input)).toEqual([
        { workspaceId: 'ws_test', key: 'nav.group_open', value: 'one' },
      ]),
    );
    const figures = within(row('overview.area_figures'));
    expect(figures.getByRole('radio', { name: 'Angezeigt' })).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(figures.getByRole('radio', { name: 'Ausgeblendet' }));
    await waitFor(() => expect(e.calls.at(-1)).toEqual({ action: 'prefs_set', input: { workspaceId: 'ws_test', key: 'overview.area_figures', value: 'hidden' } }));
    // The arrangement is edited on the area pages; here it is one line of state in its own group.
    expect(screen.getByRole('region', { name: 'Bereichsseiten' })).toBeInTheDocument();
    expect(within(row('area.layout')).getByText('Standard')).toBeInTheDocument();
  });

  it('resets a whole group with prefs_reset { area }', async () => {
    const e = engine();
    renderPage(e.transport);
    const probe = await screen.findByRole('region', { name: 'Probe' });
    await userEvent.click(within(probe).getByRole('button', { name: 'Alle zurücksetzen' }));
    await waitFor(() => expect(within(row('probe.order')).getByText('Standard', { selector: '.my-settings-json' })).toBeInTheDocument());
    expect(e.calls.at(-1)).toEqual({ action: 'prefs_reset', input: { workspaceId: 'ws_test', area: 'probe' } });
  });

  it('a typed value applies on Enter and only when it fits; a yes/no applies at once', async () => {
    const e = engine();
    renderPage(e.transport);
    await screen.findByRole('region', { name: 'Probe' });
    const field = within(row('probe.rows')).getByRole('textbox', { name: 'Zeilen' });
    await userEvent.clear(field);
    await userEvent.type(field, '99{Enter}');
    expect(e.calls.some((c) => c.action === 'prefs_set')).toBe(false);
    expect(within(row('probe.rows')).getByText('Von 1 bis 50')).toBeInTheDocument();
    await userEvent.clear(field);
    await userEvent.type(field, '25{Enter}');
    await waitFor(() => expect(e.calls.filter((c) => c.action === 'prefs_set').map((c) => c.input.value)).toEqual([25]));
    // D260 fix round: a yes/no is the shared switch.
    await userEvent.click(within(row('probe.flag')).getByRole('switch'));
    await waitFor(() => expect(e.calls.filter((c) => c.action === 'prefs_set').map((c) => c.input.value)).toEqual([25, true]));
  });

  it('a refusal is said beside the row and the value goes back', async () => {
    renderPage(engine(CATALOG, { refuseSet: 'invalid_pref_value' }).transport);
    await screen.findByRole('region', { name: 'Darstellung' });
    await userEvent.click(within(row('appearance.density')).getByRole('radio', { name: 'Kompakt' }));
    expect(await within(row('appearance.density')).findByRole('alert')).toHaveTextContent(
      'Dieser Wert passt nicht zu dieser Einstellung. Es wurde nichts geändert.',
    );
    expect(within(row('appearance.density')).getByRole('radio', { name: 'Komfortabel' })).toHaveAttribute('aria-checked', 'true');
  });

  it('the search narrows the rows, and its filtered-empty state clears it', async () => {
    renderPage(engine().transport);
    await screen.findByRole('region', { name: 'Darstellung' });
    const search = screen.getByRole('searchbox', { name: 'Einstellungen durchsuchen' });
    await userEvent.type(search, 'dichte');
    expect(row('appearance.density')).not.toBeNull();
    expect(row('appearance.theme')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Probe' })).toBeNull();
    await userEvent.clear(search);
    await userEvent.type(search, 'xyz');
    expect(screen.getByText('Keine Einstellung passt zu «xyz».')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Filter zurücksetzen' }));
    expect(search).toHaveValue('');
    expect(row('appearance.theme')).not.toBeNull();
  });

  it('has no axe violations on the success state', async () => {
    const { container } = renderPage(engine().transport);
    await screen.findByRole('region', { name: 'Darstellung' });
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('the page model', () => {
  it('groups in registry order and matches the search in the current locale', () => {
    expect(groupPrefs(CATALOG).map((g) => [g.id, g.prefs.length])).toEqual([
      ['appearance', 2],
      ['probe', 3],
    ]);
    const density = CATALOG[1]!;
    expect(prefMatches(density, 'DICHTE', 'de-CH')).toBe(true);
    expect(prefMatches(density, 'density', 'en')).toBe(true);
    expect(prefMatches(density, 'appearance.density', 'de-CH')).toBe(true);
    expect(prefMatches(density, 'farbe', 'de-CH')).toBe(false);
  });
});

/** The engine's own defs for `keys`, as `prefs_list` answers them at their defaults (definitions, never a book). */
function fromRegistry(keys: readonly string[]): PrefView[] {
  return keys.map((key) => {
    const d = PREF_DEFS.find((x) => x.key === key);
    if (d === undefined) throw new Error(`${key} is not registered`);
    return view({
      key: d.key,
      schema: d.schema as PrefView['schema'],
      default: d.default as PrefView['default'],
      area: d.area,
      label: d.label,
      description: d.description,
      valueLabels: (d.valueLabels ?? null) as PrefView['valueLabels'],
      scope: d.scope,
    });
  });
}

const LOOKS = ['appearance.theme', 'appearance.density', 'appearance.date_format', 'appearance.amount_sign', 'appearance.motion'];

describe('Meine Einstellungen, round 3 (D214)', () => {
  it('D1: no sentence under the title; resetting a whole area is a glyph with its words on hover', async () => {
    const e = engine();
    renderPage(e.transport);
    const probe = await screen.findByRole('region', { name: 'Probe' });
    expect(screen.queryByText(/Gilt nur für dich/)).toBeNull();
    expect(document.querySelector('.surface-header-subtitle, .surface-subtitle')).toBeNull();
    const resetAll = within(probe).getByRole('button', { name: 'Alle zurücksetzen' });
    // A glyph, never the words on the page: the button holds no text of its own.
    expect(resetAll).toHaveTextContent(/^$/);
    expect(resetAll.querySelector('svg')).not.toBeNull();
    expect(resetAll).toHaveAccessibleDescription('Probe');
  });

  it('D3: Farbschema and Dichte are icons with their words as names; Bewegung, Datumsformat and Vorzeichen keep their words', async () => {
    renderPage(engine(fromRegistry(LOOKS)).transport);
    await screen.findByRole('region', { name: 'Darstellung' });
    for (const [key, names] of [
      ['appearance.theme', ['Hell', 'Dunkel', 'Wie das System']],
      ['appearance.density', ['Komfortabel', 'Kompakt']],
    ] as const) {
      for (const name of names) {
        const radio = within(row(key)).getByRole('radio', { name });
        expect(radio.querySelector('svg'), `${key} ${name}: a glyph`).not.toBeNull();
        expect(radio, `${key} ${name}: no visible word`).toHaveTextContent(/^$/);
      }
    }
    for (const [key, names] of [
      ['appearance.motion', ['Lebendig', 'Normal', 'Ruhig', 'Aus']],
      ['appearance.date_format', ['31.12.2026', '2026-12-31', '12/31/2026']],
      ['appearance.amount_sign', ['+ und −', 'Nur −']],
    ] as const) {
      for (const name of names) {
        const radio = within(row(key)).getByRole('radio', { name });
        expect(radio.querySelector('svg'), `${key} ${name}: no glyph`).toBeNull();
        expect(radio).toHaveTextContent(name);
      }
    }
  });

  it('D3: settings.choice_style = words brings every word back, and the switch applies at once on the same page', async () => {
    const e = engine(fromRegistry([...LOOKS, 'settings.choice_style']));
    renderPage(e.transport);
    await screen.findByRole('region', { name: 'Einstellungsseiten' });
    const style = within(row('settings.choice_style'));
    expect(style.getByRole('radio', { name: 'Symbole' })).toHaveAttribute('aria-checked', 'true');
    expect(within(row('appearance.theme')).getByRole('radio', { name: 'Hell' })).toHaveTextContent(/^$/);
    await userEvent.click(style.getByRole('radio', { name: 'Wörter' }));
    expect(within(row('appearance.theme')).getByRole('radio', { name: 'Hell' })).toHaveTextContent('Hell');
    expect(within(row('appearance.density')).getByRole('radio', { name: 'Kompakt' })).toHaveTextContent('Kompakt');
    expect(row('appearance.theme').querySelector('svg')).toBeNull();
    await waitFor(() => expect(e.calls.at(-1)).toEqual({ action: 'prefs_set', input: { workspaceId: 'ws_test', key: 'settings.choice_style', value: 'words' } }));
  });
});

/**
 * D4 (D214 rules): a change with a visible effect applies at once, on the page the person looks at, with no
 * reload. One test per class of preference, each mounted the way `main.tsx` mounts it:
 *  - the ROOT LOOKS (Farbschema, Dichte, Bewegung, the card finish): stamped on `<html>` by their provider;
 *  - the FORMATS (Datumsformat, Vorzeichen): handed to the plain formatters by `FormatPrefsStamp`, read by any
 *    surface on its next render, and every surface that reads a preference re-renders on the change;
 *  - the SURFACE PREFERENCES (the menu, the D214 and D215 Übersicht and Pendenzen choices): read through
 *    `usePref` from the one store, so a reader elsewhere on screen moves in the same render.
 */
describe('D4: a change applies at once, without a reload', () => {
  const ROOT_ATTRS = ['data-theme', 'data-density', 'data-motion', 'data-card-depth', 'data-card-radius', 'data-row-hover'];
  afterEach(() => {
    for (const a of ROOT_ATTRS) document.documentElement.removeAttribute(a);
    resetFormatPrefs();
  });

  /** A surface elsewhere on screen: it reads a preference (as the Übersicht, Bank and the menu do) and shows a date and an amount. */
  function Elsewhere() {
    const [layout] = usePref<string>('overview.layout');
    const [themeToggle] = usePref<string>('nav.theme_toggle');
    const [rowActions] = usePref<string>('attention.row_actions');
    return (
      <output data-testid="elsewhere">
        {[layout, themeToggle, rowActions, formatDate('2026-12-31'), formatMoney(1250, 'CHF', { signed: true })].join(' | ')}
      </output>
    );
  }

  function renderStudio(catalog: PrefView[]) {
    const e = engine(catalog);
    render(
      <MemoryRouter>
        <TillClientProvider client={new TillClient(e.transport)}>
          <I18nProvider>
            <WorkspaceProvider initialId="ws_test">
              <PrefsProvider>
                <ThemeProvider>
                  <DensityProvider>
                    <MotionLevelStamp />
                    <CardFinish />
                    <FormatPrefsStamp />
                    <Elsewhere />
                    <MySettings />
                  </DensityProvider>
                </ThemeProvider>
              </PrefsProvider>
            </WorkspaceProvider>
          </I18nProvider>
        </TillClientProvider>
      </MemoryRouter>,
    );
    return e;
  }

  it('the root looks: Farbschema, Dichte, Bewegung and the card finish move <html> in the click', async () => {
    renderStudio(fromRegistry([...LOOKS, 'appearance.card_depth', 'appearance.card_radius', 'appearance.row_hover']));
    await screen.findByRole('region', { name: 'Darstellung' });
    const root = document.documentElement;
    const cases: [string, string, string, string][] = [
      ['appearance.theme', 'Dunkel', 'data-theme', 'dark'],
      ['appearance.density', 'Kompakt', 'data-density', 'kompakt'],
      ['appearance.motion', 'Ruhig', 'data-motion', 'calm'],
      ['appearance.card_depth', 'Flach', 'data-card-depth', 'flat'],
      // D216 E2: the corners are icons, their words on hover (Eckig, not "Klein (6 px)").
      ['appearance.card_radius', 'Eckig', 'data-card-radius', 'small'],
      ['appearance.row_hover', 'Ganze Breite', 'data-row-hover', 'full'],
    ];
    for (const [key, name, attr, value] of cases) {
      expect(root.getAttribute(attr), `${key}: not yet ${value}`).not.toBe(value);
      await userEvent.click(within(row(key)).getByRole('radio', { name }));
      expect(root, `${key} applies at once`).toHaveAttribute(attr, value);
    }
  });

  it('the formats: Datumsformat and Vorzeichen reach a date and an amount on screen in the click', async () => {
    renderStudio(fromRegistry(['appearance.date_format', 'appearance.amount_sign', 'overview.layout', 'nav.theme_toggle', 'attention.row_actions']));
    await screen.findByRole('region', { name: 'Darstellung' });
    const elsewhere = screen.getByTestId('elsewhere');
    expect(elsewhere).toHaveTextContent("31.12.2026 | CHF +12.50");
    await userEvent.click(within(row('appearance.date_format')).getByRole('radio', { name: '2026-12-31' }));
    expect(elsewhere).toHaveTextContent('| 2026-12-31 |');
    await userEvent.click(within(row('appearance.amount_sign')).getByRole('radio', { name: 'Nur −' }));
    expect(elsewhere).toHaveTextContent('2026-12-31 | CHF 12.50');
  });

  it('the surface preferences: the menu and the D214 Übersicht and Pendenzen choices move their readers in the click', async () => {
    renderStudio(fromRegistry(['overview.layout', 'nav.theme_toggle', 'attention.row_actions']));
    await screen.findByRole('region', { name: 'Übersicht' });
    const elsewhere = screen.getByTestId('elsewhere');
    expect(elsewhere).toHaveTextContent(/^grid \| footer \| column \|/);
    await userEvent.click(within(row('overview.layout')).getByRole('radio', { name: 'Zwei Zonen' }));
    expect(elsewhere).toHaveTextContent(/^zones \| footer/);
    await userEvent.click(within(row('nav.theme_toggle')).getByRole('radio', { name: 'Im Statusmenü' }));
    expect(elsewhere).toHaveTextContent(/^zones \| status_menu/);
    const actions = within(row('attention.row_actions'));
    await userEvent.click(actions.getAllByRole('radio').find((r) => r.getAttribute('aria-checked') === 'false')!);
    expect(elsewhere).not.toHaveTextContent(/\| column \|/);
  });
});
