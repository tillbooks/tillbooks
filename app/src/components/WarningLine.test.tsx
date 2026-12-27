/**
 * O01 §2d, the owner's pick of 26.12.2026 («TILL repairs it by itself»): the line over every page in each of its states,
 * the panel under it, the rows that open below, «Mehr dazu», the state after the update, the three click targets and the
 * three rows on Einstellungen › Versionen. A scripted transport and a seeded status: no engine, no network, every text
 * and every figure invented.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { act, render, screen, within, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { I18nProvider } from '../i18n';
import { TillClientProvider } from '../lib/client-context';
import { TillClient, type Transport } from '../lib/client';
import { PrefsProvider, PrefsStore } from '../lib/prefs';
import { WorkspaceProvider } from '../app/workspace';
import { ALLOW_ALL, CapabilitiesContext } from '../lib/capabilities';
import { WarningPage } from '../surfaces/Warning/WarningPage';
import { VersionSettings } from '../surfaces/Settings/VersionSettings';
import {
  resetUpdateStoreForTests,
  setUpdateStore,
  registerUpdateReader,
  type RepairInstallView,
  type UpdateStatusView,
  type WarningRecordView,
  type WarningRepairedView,
  type WarningView,
} from './UpdateNotice.store';
import { VersionDialog } from './WhatsNew';
import { DensityProvider } from '../app/density';
import { RailStatusMenu } from '../app/RailStatusMenu';
import { WarningAgentSheet } from './WarningAgentSheet';
import { WARNING_PAGE_PATH, WarningLine, wholeHeight } from './WarningLine';
import { VERSION_SETTINGS_PATH, errorMailUrl, plannedClock, shortVersion, warningClickOf, warningPlaceOf, warningSay } from './warningModel';

const TEXT = 'Beispiel: Die MWST-Abrechnung rechnet den Vorsteuerabzug doppelt.';

function record(n: number, over: Partial<WarningRecordView> = {}): WarningRecordView {
  const route = `/mwst?period=2026-Q${n}`;
  return {
    id: `2026-Q${n}`,
    name: `MWST-Abrechnung ${n}. Quartal 2026`,
    value: n === 3 ? 'CHF 8’100.00' : 'CHF 4’050.00',
    details: [
      { label: 'Zeitraum', value: `Quartal ${n}, 2026` },
      { label: 'Geschuldete Steuer', value: n === 3 ? 'CHF 8’100.00' : 'CHF 4’050.00' },
    ],
    target: { route, label: 'Abrechnung öffnen' },
    after: { value: n === 3 ? 'neu gerechnet' : 'bitte prüfen', needsYou: n !== 3, target: { route, label: 'Abrechnung öffnen' } },
    ...over,
  };
}

/** A moment today, in this computer's time, so the test reads the same in every time zone. */
function today(hours: number, minutes: number): string {
  const d = new Date();
  d.setHours(hours, minutes, 0, 0);
  return d.toISOString();
}

function install(over: Partial<RepairInstallView> = {}): RepairInstallView {
  return { mode: 'quiet', kind: 'able', plannedAt: today(12, 30), state: 'planned', ...over };
}

function warning(over: Partial<WarningView> = {}): WarningView {
  return {
    version: '1.0.0-beta.11',
    id: 'a'.repeat(16),
    text: TEXT,
    sentence: TEXT,
    level: 'amber',
    security: false,
    check: 'vat_returns',
    affected: 'yes',
    count: 2,
    records: [record(3), record(2)],
    hit: '2 MWST-Abrechnungen betroffen',
    sum: 'CHF 12’150.00',
    todo: 'beta.12 rechnet beide Abrechnungen neu.',
    after: { done: '1 Abrechnung neu gerechnet', open: '1 Abrechnung bitte prüfen', lead: '1 Abrechnung bitte prüfen' },
    repair: '1.0.0-beta.12',
    install: install(),
    withheld: null,
    read: false,
    ...over,
  };
}

function status(over: Partial<UpdateStatusView> = {}): UpdateStatusView {
  return { installed: '1.0.0-beta.11', channel: 'beta', latest: '1.0.0-beta.12', newer: true, formatChange: false, releaseNotesUrl: null, command: 'npm install -g tillbooks@beta', checkedAt: '2026-12-26T08:12:00.000Z', setting: 'on', warnings: 'on', warningsUnaffected: 'off', warningsCheckedAt: '2026-12-26T08:12:00.000Z', warning: warning(), latestWarning: null, aftermath: null, ...over };
}

function repaired(over: Partial<WarningRepairedView> = {}): WarningRepairedView {
  return { sentence: TEXT, security: false, records: [record(3), record(2)], after: { done: '1 Abrechnung neu gerechnet', open: '1 Abrechnung bitte prüfen', lead: '1 Abrechnung bitte prüfen' }, withheld: null, ...over };
}

function after(over: Partial<WarningRepairedView> | null = {}): UpdateStatusView {
  return status({ installed: '1.0.0-beta.12', newer: false, warning: null, aftermath: { state: 'fixed', version: '1.0.0-beta.11', installed: '1.0.0-beta.12', repaired: over === null ? null : repaired(over) } });
}

function Where() {
  const l = useLocation();
  return <span data-testid="where">{`${l.pathname}${l.search}`}</span>;
}

function setup(answers: Record<string, unknown> = {}) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: input ?? {} });
    const next = answers[action];
    return { status: 200, body: (typeof next === 'function' ? (next as (i: Record<string, unknown>) => unknown)(input ?? {}) : (next ?? { ok: true })) as never };
  };
  return { calls, client: new TillClient(transport) };
}

interface ShowOpts {
  at?: string;
  can?: (c: string) => boolean;
  client?: TillClient;
  prefs?: Record<string, string>;
  dialog?: boolean;
  rail?: boolean;
}

async function show(st: UpdateStatusView | null, opts: ShowOpts = {}) {
  window.localStorage.clear();
  setUpdateStore({ status: st });
  const prefs = new PrefsStore(null, null, { useCache: false });
  for (const [key, value] of Object.entries(opts.prefs ?? {})) prefs.seed(key, value);
  render(
    <CapabilitiesContext.Provider value={{ ...ALLOW_ALL, can: opts.can ?? (() => true) }}>
      <TillClientProvider client={opts.client ?? setup().client}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_1">
            <PrefsProvider store={prefs}>
              <MemoryRouter initialEntries={[opts.at ?? '/bank']}>
                <WarningLine />
                <WarningAgentSheet />
                {opts.dialog === true ? <VersionDialog onClose={() => undefined} /> : null}
                {opts.rail === true ? <DensityProvider><RailStatusMenu dotOnly /></DensityProvider> : null}
                <Where />
                <Routes>
                  <Route path={WARNING_PAGE_PATH} element={<WarningPage />} />
                  <Route path={VERSION_SETTINGS_PATH} element={<VersionSettings />} />
                  <Route path="*" element={<p>Seite</p>} />
                </Routes>
              </MemoryRouter>
            </PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </CapabilitiesContext.Provider>,
  );
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return prefs;
}

const line = () => screen.getByTestId('warning-line');
const openLine = () => userEvent.click(screen.getByTestId('warning-line-open'));

beforeEach(() => resetUpdateStoreForTests());

describe('what there is to say', () => {
  it('says nothing without a warning, with the search off, with warnings off, and when the company is not touched', () => {
    expect(warningSay(null, '').kind).toBe('none');
    expect(warningSay(status({ warning: null }), '').kind).toBe('none');
    expect(warningSay(status({ setting: 'off' }), '').kind).toBe('none');
    expect(warningSay(status({ warnings: 'off' }), '').kind).toBe('none');
    expect(warningSay(status({ warning: warning({ affected: 'no', count: 0, records: [] }) }), '').kind).toBe('none');
  });

  it('cannot tell is a warning, never silence; amber for an error whatever its level, red only for a security hole', () => {
    expect(warningSay(status({ warning: warning({ affected: 'unknown', check: null, count: null, records: [], hit: null }) }), '')).toMatchObject({ kind: 'warn', maybe: true, red: false });
    expect(warningSay(status({ warning: warning({ level: 'red' }) }), '')).toMatchObject({ kind: 'warn', red: false, maybe: false, security: false });
    // A security hole is not about a figure: «vielleicht» is no question there.
    expect(warningSay(status({ warning: warning({ security: true, affected: 'unknown' }) }), '')).toMatchObject({ red: true, security: true, maybe: false });
    // A TILL from before the fields: a warning without `affected` is «cannot tell».
    expect(warningSay(status({ warning: { version: '1.0.0-beta.11', id: 'b'.repeat(16), text: TEXT } }), '')).toMatchObject({ kind: 'warn', maybe: true });
  });

  it('how the repair comes: planned, running, by hand, or none yet', () => {
    const way = (w: Partial<WarningView>) => (warningSay(status({ warning: warning(w) }), '') as { way: string }).way;
    expect(way({})).toBe('planned');
    expect(way({ install: install({ mode: 'next_start', plannedAt: null }) })).toBe('planned');
    expect(way({ install: install({ state: 'running' }) })).toBe('running');
    expect(way({ install: install({ mode: 'off', state: 'none', plannedAt: null }) })).toBe('manual');
    expect(way({ install: install({ kind: 'unable', state: 'unavailable', plannedAt: null }) })).toBe('manual');
    expect(way({ repair: null, install: install({ state: 'none', plannedAt: null }) })).toBe('none');
  });

  it('a TILL from before the repair field: a newer version is the way out only when nobody warns about it too', () => {
    const old = { version: '1.0.0-beta.11', id: 'b'.repeat(16), text: TEXT };
    expect(warningSay(status({ warning: old }), '')).toMatchObject({ repair: '1.0.0-beta.12', way: 'manual' });
    expect(warningSay(status({ warning: old, latestWarning: { version: '1.0.0-beta.12' } }), '')).toMatchObject({ repair: null, way: 'none' });
  });

  it('after the update one calm line; with the setting on, also where the company is not touched', () => {
    expect(warningSay(after(), '')).toMatchObject({ kind: 'calm', why: 'fixed' });
    expect(warningSay(status({ warningsUnaffected: 'on', warning: warning({ affected: 'no', count: 0, records: [] }) }), '')).toMatchObject({ kind: 'calm', why: 'not_here' });
  });

  it('small things: the short version, the place, the click, the clock, the address of the form', () => {
    expect(shortVersion('1.0.0-beta.11')).toBe('beta.11');
    expect(shortVersion('1.0.1')).toBe('1.0.1');
    expect([warningPlaceOf('overview'), warningPlaceOf('icon'), warningPlaceOf('x'), warningPlaceOf(undefined)]).toEqual(['overview', 'icon', 'line', 'line']);
    expect([warningClickOf('page'), warningClickOf('agent'), warningClickOf('under'), warningClickOf('x'), warningClickOf(undefined)]).toEqual(['page', 'agent', 'under', 'under', 'under']);
    const now = new Date(2026, 11, 26, 9, 0);
    expect(plannedClock(new Date(2026, 11, 26, 12, 30).toISOString(), now)).toEqual({ time: '12:30', day: null });
    expect(plannedClock(new Date(2026, 11, 27, 7, 5).toISOString(), now)).toEqual({ time: '07:05', day: '27.12.' });
    expect([plannedClock(null, now), plannedClock('kein Datum', now)]).toEqual([null, null]);
    expect(errorMailUrl('de-CH')).toBe('https://www.tillbooks.ch/de/fehler-mail');
    expect(errorMailUrl('en')).toBe('https://www.tillbooks.ch/en/error-mail');
    expect(errorMailUrl('de-CH')).not.toMatch(/[?#]/);
  });
});

describe('the line over every page', () => {
  it('new: the error, what it touches, when the repair installs itself, and «Jetzt»', async () => {
    await show(status());
    expect(line().dataset.level).toBe('amber');
    expect(line().dataset.way).toBe('planned');
    expect(line().textContent).toContain('Fehler in beta.11');
    expect(line().textContent).toContain('2 MWST-Abrechnungen betroffen, beta.12 installiert sich heute um 12:30');
    expect(screen.getByTestId('warning-line-now').textContent).toBe('Jetzt');
    expect(screen.queryByTestId('warning-line-update')).toBeNull();
    expect(screen.queryByTestId('warning-panel')).toBeNull();
  });

  it('at the next start (the setting next_start): the line says so and «Jetzt» stays', async () => {
    await show(status({ warning: warning({ install: install({ mode: 'next_start', plannedAt: null }) }) }));
    expect(line().textContent).toContain('beta.12 installiert sich beim nächsten Start');
    expect(screen.getByTestId('warning-line-now')).toBeTruthy();
  });

  it('never by itself (the setting off), and an install that cannot: the version repairs it, one click updates', async () => {
    await show(status({ warning: warning({ install: install({ mode: 'off', state: 'none', plannedAt: null }) }) }));
    expect(line().dataset.way).toBe('manual');
    expect(line().textContent).toContain('2 MWST-Abrechnungen betroffen, beta.12 behebt es');
    expect(screen.getByTestId('warning-line-update').textContent).toBe('Aktualisieren');
    expect(screen.queryByTestId('warning-line-now')).toBeNull();
  });

  it('waiting: no repair is out yet, «Korrektur folgt» and no button', async () => {
    await show(status({ newer: false, latest: '1.0.0-beta.11', warning: warning({ repair: null, install: install({ state: 'none', plannedAt: null }) }) }));
    expect(line().dataset.way).toBe('none');
    expect(line().textContent).toContain('2 MWST-Abrechnungen betroffen, Korrektur folgt');
    expect(screen.queryByTestId('warning-line-now')).toBeNull();
    expect(screen.queryByTestId('warning-line-update')).toBeNull();
  });

  it('a security hole: red, its own title, «Deine Zahlen sind richtig», and no rows behind it', async () => {
    await show(status({ warning: warning({ level: 'red', security: true, affected: 'unknown', count: null, records: [], hit: null, sum: null, todo: null, after: null }) }));
    expect(line().dataset.level).toBe('red');
    expect(line().textContent).toContain('Sicherheitslücke in beta.11');
    expect(line().textContent).toContain('Deine Zahlen sind richtig, beta.12 installiert sich heute um 12:30');
    await openLine();
    expect(screen.queryByTestId('warning-rows')).toBeNull();
    expect(screen.queryByTestId('warning-touch')).toBeNull();
    expect(screen.getByTestId('warning-todo').textContent).toBe('beta.12 schliesst die Lücke.');
  });

  it('cannot tell: «vielleicht betroffen», and the panel says TILL cannot see it by itself', async () => {
    await show(status({ warning: warning({ affected: 'unknown', check: null, count: null, records: [], hit: null, sum: null, todo: null, after: null }) }));
    expect(line().textContent).toContain('vielleicht betroffen, beta.12 installiert sich heute um 12:30');
    await openLine();
    expect(screen.queryByTestId('warning-rows')).toBeNull();
    expect(screen.getByTestId('warning-todo').textContent).toBe('TILL kann das nicht selbst erkennen. beta.12 behebt den Fehler.');
  });

  it('installing: the line shows it running and offers nothing else', async () => {
    await show(status({ warning: warning({ install: install({ state: 'running' }) }) }));
    expect(line().dataset.way).toBe('running');
    expect(within(line()).getByTestId('warning-busy').textContent).toContain('beta.12 wird installiert');
    expect(screen.queryByTestId('warning-line-now')).toBeNull();
  });

  it('«Jetzt» starts the install and reads the status again; without the right there is no «Jetzt»', async () => {
    const { calls, client } = setup({ repair_install_start: { ok: true, version: '1.0.0-beta.12', state: 'running', plannedAt: null } });
    let read = 0;
    registerUpdateReader(async () => {
      read += 1;
      setUpdateStore({ status: status({ warning: warning({ install: install({ state: 'running' }) }) }) });
    });
    await show(status(), { client });
    await userEvent.click(screen.getByTestId('warning-line-now'));
    expect(calls.filter((c) => c.action === 'repair_install_start').map((c) => c.input)).toEqual([{ workspaceId: 'ws_1' }]);
    expect(read).toBe(1);
    expect(within(line()).getByTestId('warning-busy')).toBeTruthy();
  });

  it('a person who may not change settings sees the plan and no «Jetzt»', async () => {
    await show(status(), { can: (c) => c !== 'manage_settings' });
    expect(line().textContent).toContain('installiert sich heute um 12:30');
    expect(screen.queryByTestId('warning-line-now')).toBeNull();
    await openLine();
    expect(screen.getByTestId('warning-acts').textContent).toContain('Installiert sich heute um 12:30 von selbst');
    expect(screen.queryByTestId('warning-install-now')).toBeNull();
  });

  it('«Aktualisieren» on an install that cannot do it by itself opens the version dialog and calls nothing', async () => {
    const { calls, client } = setup();
    await show(status({ warning: warning({ install: install({ kind: 'unable', state: 'unavailable', plannedAt: null }) }) }), { client });
    await userEvent.click(screen.getByTestId('warning-line-update'));
    expect(calls.filter((c) => c.action.startsWith('repair_install'))).toEqual([]);
  });

  it('«Aktualisieren» where the installer answers unavailable falls back to the version dialog', async () => {
    const { calls, client } = setup({ repair_install_start: { ok: true, version: '1.0.0-beta.12', state: 'unavailable', plannedAt: null } });
    await show(status({ warning: warning({ install: install({ mode: 'off', state: 'none', plannedAt: null }) }) }), { client, dialog: false });
    await userEvent.click(screen.getByTestId('warning-line-update'));
    expect(calls.filter((c) => c.action === 'repair_install_start')).toHaveLength(1);
    expect(screen.queryByTestId('warning-busy')).toBeNull();
  });

  it('is silent when the company is not touched', async () => {
    await show(status({ warning: warning({ affected: 'no', count: 0, records: [] }) }));
    expect(screen.queryByTestId('warning-line')).toBeNull();
  });

  it('the cross puts it away; a warning with another text is back', async () => {
    await show(status());
    await userEvent.click(screen.getByTestId('warning-line-close'));
    expect(screen.queryByTestId('warning-line')).toBeNull();
    await act(async () => setUpdateStore({ status: status({ warning: warning({ id: 'c'.repeat(16) }) }) }));
    expect(screen.getByTestId('warning-line')).toBeTruthy();
  });

  it('the place: only on the Übersicht, or only at the sign in the menu', async () => {
    await show(status(), { prefs: { 'releases.warning_place': 'overview' } });
    expect(screen.queryByTestId('warning-line')).toBeNull();
  });

  it('the place «icon» shows no line anywhere', async () => {
    await show(status(), { prefs: { 'releases.warning_place': 'icon' }, at: '/overview' });
    expect(screen.queryByTestId('warning-line')).toBeNull();
  });

  it('the place «overview» shows it on the Übersicht', async () => {
    await show(status(), { prefs: { 'releases.warning_place': 'overview' }, at: '/overview' });
    expect(screen.getByTestId('warning-line')).toBeTruthy();
  });
});

describe('the panel under the line', () => {
  it('opens on a click, closes on the next; the button of the line moves into the panel', async () => {
    await show(status());
    await openLine();
    const panel = screen.getByTestId('warning-panel');
    expect(line().dataset.open).toBe('');
    expect(screen.queryByTestId('warning-line-now')).toBeNull();
    expect(within(panel).getByTestId('warning-what').textContent).toBe(TEXT);
    expect(within(panel).getByTestId('warning-touch').textContent).toBe('2 MWST-Abrechnungen betroffen, zusammen CHF 12’150.00');
    expect(within(panel).getByTestId('warning-todo').textContent).toBe('beta.12 rechnet beide Abrechnungen neu.');
    expect(within(panel).getByTestId('warning-acts').textContent).toContain('Installiert sich heute um 12:30 von selbst');
    expect(within(panel).getByTestId('warning-install-now').textContent).toBe('Jetzt installieren');
    expect(screen.getByTestId('where').textContent).toBe('/bank');
    await openLine();
    expect(screen.queryByTestId('warning-panel')).toBeNull();
  });

  it('Escape closes it', async () => {
    await show(status());
    await openLine();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByTestId('warning-panel')).toBeNull();
  });

  it('the rows carry name and value; one opens below with its pairs and the way to the record', async () => {
    await show(status());
    await openLine();
    const rows = screen.getAllByTestId('warning-row');
    expect(rows.map((r) => r.textContent)).toEqual(['MWST-Abrechnung 3. Quartal 2026CHF 8’100.00', 'MWST-Abrechnung 2. Quartal 2026CHF 4’050.00']);
    expect(screen.queryByTestId('warning-row-detail')).toBeNull();
    await userEvent.click(rows[0]!);
    const detail = screen.getByTestId('warning-row-detail');
    expect(detail.textContent).toContain('ZeitraumQuartal 3, 2026');
    expect(detail.textContent).toContain('Geschuldete SteuerCHF 8’100.00');
    // One row open at a time: the next closes the first.
    await userEvent.click(rows[1]!);
    expect(screen.getAllByTestId('warning-row-detail')).toHaveLength(1);
    expect(screen.getByTestId('warning-row-detail').textContent).toContain('Quartal 2, 2026');
    await userEvent.click(screen.getByTestId('warning-row-go'));
    expect(screen.getByTestId('where').textContent).toBe('/mwst?period=2026-Q2');
    expect(screen.queryByTestId('warning-panel')).toBeNull();
  });

  it('a target that is no page of the Studio gets no button', async () => {
    await show(status({ warning: warning({ records: [record(3, { target: { route: 'https://example.invalid/x', label: 'Öffnen' } })] }) }));
    await openLine();
    await userEvent.click(screen.getByTestId('warning-row'));
    expect(screen.getByTestId('warning-row-detail')).toBeTruthy();
    expect(screen.queryByTestId('warning-row-go')).toBeNull();
  });

  it('records a person may not read are not shown: the sentence and the count stay', async () => {
    await show(status({ warning: warning({ affected: 'unknown', count: null, records: null, hit: null, sum: null, todo: null, withheld: 'read_vat' }) }));
    await openLine();
    expect(screen.queryByTestId('warning-rows')).toBeNull();
    expect(screen.getByTestId('warning-what').textContent).toBe(TEXT);
    expect(screen.getByTestId('warning-panel').textContent).not.toContain('8’100.00');
  });

  it('«Jetzt installieren» starts it; while it runs «Abbrechen» stops it', async () => {
    const { calls, client } = setup({ repair_install_start: { ok: true, version: '1.0.0-beta.12', state: 'running', plannedAt: null }, repair_install_cancel: { ok: true, version: '1.0.0-beta.12', state: 'planned', plannedAt: today(12, 30) } });
    let running = false;
    registerUpdateReader(async () => {
      running = !running;
      setUpdateStore({ status: status({ warning: warning({ install: install({ state: running ? 'running' : 'planned' }) }) }) });
    });
    await show(status(), { client });
    await openLine();
    await userEvent.click(screen.getByTestId('warning-install-now'));
    expect(screen.getByTestId('warning-acts').dataset.way).toBe('running');
    expect(screen.getByTestId('warning-acts').textContent).toContain('beta.12 wird installiert');
    await userEvent.click(screen.getByTestId('warning-cancel'));
    expect(calls.filter((c) => c.action.startsWith('repair_install')).map((c) => c.action)).toEqual(['repair_install_start', 'repair_install_cancel']);
    expect(screen.getByTestId('warning-acts').dataset.way).toBe('planned');
  });

  it('by hand: one primary button «Auf beta.12 aktualisieren»; waiting: none', async () => {
    await show(status({ warning: warning({ install: install({ mode: 'off', state: 'none', plannedAt: null }) }) }));
    await openLine();
    expect(screen.getByTestId('warning-update').textContent).toBe('Auf beta.12 aktualisieren');
  });

  it('waiting: the panel says the repair is in work and offers no install', async () => {
    await show(status({ warning: warning({ repair: null, todo: null, install: install({ state: 'none', plannedAt: null }) }) }));
    await openLine();
    expect(screen.getByTestId('warning-todo').textContent).toBe('Die Korrektur ist in Arbeit.');
    // The place of the acts stays, as on the picked page, and holds nothing to click.
    expect(screen.getByTestId('warning-acts').dataset.way).toBe('none');
    expect(screen.getByTestId('warning-acts').querySelector('button, a')).toBeNull();
  });

  it('«Mehr dazu»: the sentence for the own agent with its copy button, and the report on GitHub, opening outside', async () => {
    await show(status({ warning: warning({ text: 'Beispiel <a href="https://example.invalid">hier</a>', sentence: 'Beispiel <a href="https://example.invalid">hier</a>' }) }));
    await openLine();
    expect(screen.queryByTestId('warning-tech')).toBeNull();
    await userEvent.click(screen.getByTestId('warning-more'));
    const tech = screen.getByTestId('warning-tech');
    expect(tech.textContent).toContain('Für deinen eigenen Agenten');
    expect(screen.getByTestId('warning-prompt').textContent).toBe('Lies in TILL die Warnung zu 1.0.0-beta.11. Prüfe, ob meine Zahlen betroffen sind, und schlag mir die nächsten Schritte vor. Ändere nichts ohne mein Ja.');
    expect(within(tech).getByRole('button', { name: 'Kopieren' })).toBeTruthy();
    const link = screen.getByTestId('warning-github') as HTMLAnchorElement;
    expect(link.textContent).toBe('Bericht auf GitHub');
    expect(link.getAttribute('href')).toBe('https://github.com/tillbooks/tillbooks/releases/tag/v1.0.0-beta.11');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    // The text of a warning is text: no markup, and no link TILL opens.
    const panel = screen.getByTestId('warning-panel');
    expect(panel.textContent).toContain('<a href="https://example.invalid">hier</a>');
    expect([...panel.querySelectorAll('a')].some((a) => (a.getAttribute('href') ?? '').includes('example.invalid'))).toBe(false);
  });
});

/** The records of the picked page (26.12.2026), as the fixture `fixture_vat_discount` of the engine returns them. */
function pageReturn(q: 2 | 3): WarningRecordView {
  const open = q === 2;
  const route = `/mwst?period=2026-Q${q}`;
  const pairs = (now: string) => [
    { label: 'Jetzt in der Abrechnung', value: now },
    { label: 'Richtig', value: open ? 'CHF 4’775.60' : 'CHF 3’924.80' },
    { label: 'Skonto doppelt abgezogen', value: open ? '2 Zahlungen, CHF 197.75' : '2 Zahlungen, CHF 134.75' },
    { label: 'Stand', value: open ? 'Noch nicht eingereicht' : 'Eingereicht am 28.10.2026' },
  ];
  return {
    id: `vat:2026-Q${q}`,
    name: `MWST-Abrechnung ${q}. Quartal 2026`,
    value: open ? 'CHF 197.75 zu wenig' : 'CHF 134.75 zu wenig',
    details: pairs(open ? 'CHF 4’577.85' : 'CHF 3’790.05'),
    target: { route, label: 'Abrechnung öffnen' },
    after: open
      ? { value: 'Neu gerechnet', needsYou: false, target: { route, label: 'Abrechnung öffnen' }, details: pairs('CHF 4’775.60') }
      : { value: 'Eingereicht, Korrektur nötig', needsYou: true, target: { route, label: 'Korrekturabrechnung öffnen' } },
  };
}

const PAGE_AFTER = { done: '1 Abrechnung neu gerechnet', open: '1 Abrechnung ist eingereicht: Korrektur über CHF 134.75 nötig', lead: '1 Abrechnung braucht dich noch' };

function pageWarning(over: Partial<WarningView> = {}): WarningView {
  return warning({
    text: 'Skonto wird in der MWST-Abrechnung doppelt abgezogen.',
    sentence: 'Skonto wird in der MWST-Abrechnung doppelt abgezogen.',
    check: 'fixture_vat_discount',
    records: [pageReturn(2), pageReturn(3)],
    sum: 'CHF 332.50 zu wenig',
    told: 'Bei dir sind 2 Abrechnungen betroffen, zusammen CHF 332.50 zu wenig MWST.',
    todo: 'beta.12 behebt den Fehler und rechnet die offene Abrechnung neu. Die eingereichte braucht danach eine Korrekturabrechnung.',
    after: PAGE_AFTER,
    ...over,
  });
}

function template(id: string, name: string, n: number): WarningRecordView {
  const target = { route: '/documents', label: 'Rechnungen öffnen' };
  const pairs = (checked: string) => [{ label: 'Vorlage', value: name }, { label: 'Rechnungen daraus', value: String(n) }, { label: 'Geprüft', value: checked }];
  return { id, name, value: `${n} Rechnungen`, details: pairs('Noch nicht'), target, after: { value: `${n} Rechnungen`, needsYou: false, target, details: pairs('Alle Referenzen richtig') } };
}

const TEMPLATES = [template('t1', 'Rechnung mit Logo', 27), template('t2', 'Rechnung Englisch', 9), template('t3', 'Akonto', 5)];

describe('the picked page, word for word (the comparison of 26.12.2026)', () => {
  it('the look: an error is amber even when the publisher says red; every button is the quiet filled one, none outlined', async () => {
    await show(status({ warning: pageWarning({ level: 'red' }) }));
    expect(line().dataset.level).toBe('amber');
    expect(screen.getByTestId('warning-line-now').className).toContain('warn-btn');
    await openLine();
    await userEvent.click(screen.getAllByTestId('warning-row')[0] as HTMLElement);
    const wrap = line().parentElement as HTMLElement;
    // Every button in words (the cross is an icon button of its own kind).
    const buttons = [...wrap.querySelectorAll('.btn')].filter((b) => b.textContent !== '');
    expect(buttons.map((b) => b.textContent)).toEqual(['Abrechnung öffnen', 'Jetzt installieren']);
    for (const b of buttons) {
      expect(b.className).toContain('warn-btn');
      expect(b.className).not.toMatch(/btn--(secondary|primary|accent)/);
    }
  });

  it('the dim line carries the sum, the rows the check\'s own value, the opened row its four pairs', async () => {
    await show(status({ warning: pageWarning() }));
    await openLine();
    expect(screen.getByTestId('warning-touch').textContent).toBe('2 MWST-Abrechnungen betroffen, zusammen CHF 332.50 zu wenig');
    const rows = screen.getAllByTestId('warning-row');
    expect(rows.map((r) => r.textContent)).toEqual(['MWST-Abrechnung 2. Quartal 2026CHF 197.75 zu wenig', 'MWST-Abrechnung 3. Quartal 2026CHF 134.75 zu wenig']);
    await userEvent.click(rows[1] as HTMLElement);
    const detail = screen.getByTestId('warning-row-detail');
    expect([...detail.querySelectorAll('dt')].map((d) => d.textContent)).toEqual(['Jetzt in der Abrechnung', 'Richtig', 'Skonto doppelt abgezogen', 'Stand']);
    expect([...detail.querySelectorAll('dd')].map((d) => d.textContent)).toEqual(['CHF 3’790.05', 'CHF 3’924.80', '2 Zahlungen, CHF 134.75', 'Eingereicht am 28.10.2026']);
    expect(within(detail).getByTestId('warning-row-go').textContent).toBe('Abrechnung öffnen');
  });

  it('cannot tell, with things to look at: «3 eigene Vorlagen zu prüfen», the templates as rows, and what the repair checks', async () => {
    const maybe = warning({
      affected: 'unknown',
      check: 'fixture_own_templates',
      count: 3,
      records: TEMPLATES,
      hit: '3 eigene Vorlagen zu prüfen',
      sum: null,
      todo: 'TILL kann das nicht selbst erkennen. beta.12 behebt den Fehler und prüft die Rechnungen.',
    });
    await show(status({ warning: maybe }));
    expect(line().textContent).toContain('3 eigene Vorlagen zu prüfen, beta.12 installiert sich heute um 12:30');
    await openLine();
    expect(screen.getByTestId('warning-touch').textContent).toBe('3 eigene Vorlagen zu prüfen');
    const rows = screen.getAllByTestId('warning-row');
    expect(rows.map((r) => r.textContent)).toEqual(['Rechnung mit Logo27 Rechnungen', 'Rechnung Englisch9 Rechnungen', 'Akonto5 Rechnungen']);
    await userEvent.click(rows[1] as HTMLElement);
    expect(screen.getByTestId('warning-row-detail').textContent).toBe('VorlageRechnung EnglischRechnungen daraus9GeprüftNoch nichtRechnungen öffnen');
    expect(screen.getByTestId('warning-todo').textContent).toBe('TILL kann das nicht selbst erkennen. beta.12 behebt den Fehler und prüft die Rechnungen.');
  });

  it('installing: the line keeps «heute um 12:30», also when the answer that says running no longer names the moment', async () => {
    await show(status({ warning: pageWarning() }));
    // The next answer: running, and the planned moment gone. The line keeps the one it knew for this repair.
    await act(async () => setUpdateStore({ status: status({ warning: pageWarning({ install: install({ state: 'running', plannedAt: null }) }) }) }));
    expect(line().dataset.way).toBe('running');
    expect(line().textContent).toContain('2 MWST-Abrechnungen betroffen, beta.12 installiert sich heute um 12:30');
    expect(within(line()).getByTestId('warning-busy').textContent).toBe('beta.12 wird installiert');
    // Another repair: nothing is carried over.
    await act(async () => setUpdateStore({ status: status({ warning: pageWarning({ repair: '1.0.0-beta.13', install: install({ state: 'running', plannedAt: null }) }) }) }));
    expect(line().textContent).toContain('beta.13 installiert sich von selbst');
  });

  it('after the update: a tick in a circle on the line and in the panel, the amount of the correction, the open row as it reads then', async () => {
    await show(status({ installed: '1.0.0-beta.12', newer: false, warning: null, aftermath: { state: 'fixed', version: '1.0.0-beta.11', installed: '1.0.0-beta.12', repaired: repaired({ sentence: 'Skonto wird in der MWST-Abrechnung doppelt abgezogen.', records: [pageReturn(2), pageReturn(3)], after: PAGE_AFTER }) } }));
    expect(line().textContent).toContain('Behoben mit beta.12');
    expect(line().textContent).toContain('1 Abrechnung braucht dich noch');
    expect(line().querySelector('svg.warn-line-ok circle')).not.toBeNull();
    const panel = screen.getByTestId('warning-panel');
    expect(within(panel).getByTestId('warning-took-done').querySelector('svg circle')).not.toBeNull();
    expect(within(panel).getByTestId('warning-took-open').textContent).toBe('1 Abrechnung ist eingereicht: Korrektur über CHF 134.75 nötig');
    const rows = within(panel).getAllByTestId('warning-row');
    expect(rows.map((r) => r.textContent)).toEqual(['MWST-Abrechnung 2. Quartal 2026Neu gerechnet', 'MWST-Abrechnung 3. Quartal 2026Eingereicht, Korrektur nötig']);
    await userEvent.click(rows[0] as HTMLElement);
    expect([...within(panel).getByTestId('warning-row-detail').querySelectorAll('dd')].map((d) => d.textContent)).toEqual(['CHF 4’775.60', 'CHF 4’775.60', '2 Zahlungen, CHF 197.75', 'Noch nicht eingereicht']);
    await userEvent.click(rows[1] as HTMLElement);
    expect(within(panel).getByTestId('warning-row-go').textContent).toBe('Korrekturabrechnung öffnen');
  });

  it('after the update of «cannot tell»: «Rechnungen geprüft», the count checked, and «Geprüft» reads right', async () => {
    await show(status({ installed: '1.0.0-beta.12', newer: false, warning: null, aftermath: { state: 'fixed', version: '1.0.0-beta.11', installed: '1.0.0-beta.12', repaired: repaired({ records: TEMPLATES, after: { done: '41 Rechnungen geprüft, alle Referenzen richtig', open: null, lead: 'Rechnungen geprüft' } }) } }));
    expect(line().textContent).toContain('Rechnungen geprüft');
    const panel = screen.getByTestId('warning-panel');
    expect(within(panel).getByTestId('warning-took-done').textContent).toBe('41 Rechnungen geprüft, alle Referenzen richtig');
    expect(within(panel).queryByTestId('warning-took-open')).toBeNull();
    await userEvent.click(within(panel).getAllByTestId('warning-row')[2] as HTMLElement);
    expect(within(panel).getByTestId('warning-row-detail').textContent).toContain('GeprüftAlle Referenzen richtig');
  });

  it('the agent sheet says the check\'s own sentence, from the count and the sum; the main button is filled ink, not brass', async () => {
    await show(status({ warning: pageWarning({ install: install({ mode: 'off', state: 'none', plannedAt: null }) }) }), { prefs: { 'releases.warning_click': 'agent' } });
    await openLine();
    const sheet = screen.getByTestId('warning-agent');
    expect(within(sheet).getByTestId('warning-touch').textContent).toBe('Bei dir sind 2 Abrechnungen betroffen, zusammen CHF 332.50 zu wenig MWST.');
    const main = within(sheet).getByTestId('warning-update');
    expect(main.textContent).toBe('Auf beta.12 aktualisieren');
    expect(main.className).toContain('warn-btn--main');
    expect(main.className).not.toContain('btn--primary');
  });

  it('the version in the menu foot carries the warning sign while the line stands, amber, red for a security hole; put away, a dot stays', async () => {
    await show(status({ warning: pageWarning({ level: 'red' }) }), { rail: true });
    expect(screen.getByTestId('rail-warning-sign').dataset.level).toBe('amber');
    expect(document.querySelector('.rail-env-dot')).toBeNull();
    expect(document.body.textContent).toContain('Version beta.11: bekannter Fehler');
    await userEvent.click(screen.getByTestId('warning-line-close'));
    expect(screen.queryByTestId('rail-warning-sign')).toBeNull();
    expect(document.querySelector('.rail-env-dot')?.getAttribute('data-update')).toBe('warn');
    cleanup();
    await show(status({ warning: pageWarning({ security: true }) }), { rail: true });
    expect(screen.getByTestId('rail-warning-sign').dataset.level).toBe('red');
    cleanup();
    // After the update: a plain dot again.
    await show(after(), { rail: true });
    expect(screen.queryByTestId('rail-warning-sign')).toBeNull();
    expect(document.querySelector('.rail-env-dot')?.getAttribute('data-update')).toBeNull();
  });

  it('the sign at the version says which version on hover, the known error first, then the version that repaired it', async () => {
    const hint = () => document.querySelector('.rail-env-btn')?.parentElement?.querySelector('[role="tooltip"]')?.textContent;
    await show(status({ warning: pageWarning() }), { rail: true });
    expect(hint()).toMatch(/^Version beta\.\d+: bekannter Fehler$/);
    cleanup();
    await show(after(), { rail: true });
    expect(hint()).toMatch(/^Version beta\.[\d.]+$/);
  });

  it('a panel that does not fit is cut between two rows, never through one', () => {
    const rows = [{ top: 0, bottom: 40 }, { top: 50, bottom: 90 }, { top: 100, bottom: 140 }];
    expect(wholeHeight(200, 160, rows)).toBe(200);
    expect(wholeHeight(120, 160, rows)).toBe(94);
    expect(wholeHeight(94, 160, rows)).toBe(94);
  });

  it('a person without the right: the sentence and the repair, no rows, no figure', async () => {
    await show(status({ warning: pageWarning({ count: null, records: null, hit: null, sum: null, told: null, todo: null, after: null, withheld: 'read_vat' }) }));
    expect(line().textContent).toContain('betroffen, beta.12 installiert sich heute um 12:30');
    await openLine();
    const panel = screen.getByTestId('warning-panel');
    expect(within(panel).getByTestId('warning-what').textContent).toBe('Skonto wird in der MWST-Abrechnung doppelt abgezogen.');
    expect(within(panel).queryByTestId('warning-rows')).toBeNull();
    expect(within(panel).queryByTestId('warning-touch')).toBeNull();
    expect(panel.textContent).not.toContain('CHF');
    expect(within(panel).getByTestId('warning-todo').textContent).toBe('beta.12 behebt den Fehler.');
    expect(within(panel).getByTestId('warning-self').textContent).toBe('Installiert sich heute um 12:30 von selbst');
    expect(within(panel).getByTestId('warning-more')).toBeTruthy();
  });
});

describe('after the update', () => {
  it('«Behoben mit beta.12», with a tick; the panel opens once by itself and says what the repair did', async () => {
    await show(after());
    expect(line().getAttribute('role')).toBe('status');
    expect(line().dataset.kind).toBe('fixed');
    expect(line().textContent).toContain('Behoben mit beta.12');
    expect(line().textContent).toContain('1 Abrechnung bitte prüfen');
    const panel = screen.getByTestId('warning-panel');
    expect(within(panel).getByTestId('warning-took-done').textContent).toBe('1 Abrechnung neu gerechnet');
    expect(within(panel).getByTestId('warning-took-open').textContent).toBe('1 Abrechnung bitte prüfen');
    expect(within(panel).getAllByTestId('warning-row').map((r) => r.textContent)).toEqual(['MWST-Abrechnung 3. Quartal 2026neu gerechnet', 'MWST-Abrechnung 2. Quartal 2026bitte prüfen']);
    expect(within(panel).queryByTestId('warning-acts')).toBeNull();
    // Closed by the person, it stays closed: the next page does not open it again.
    await openLine();
    expect(screen.queryByTestId('warning-panel')).toBeNull();
  });

  it('nothing left to do: «Nichts mehr zu tun»; a closed hole says so and lists nothing', async () => {
    await show(after({ records: [], after: null }));
    expect(line().textContent).toContain('Nichts mehr zu tun');
  });

  it('a closed security hole: «Lücke geschlossen»', async () => {
    await show(after({ security: true, records: [], after: null }));
    expect(line().textContent).toContain('Lücke geschlossen');
    expect(screen.getByTestId('warning-took-done').textContent).toBe('Lücke geschlossen, nichts mehr zu tun');
    expect(screen.queryByTestId('warning-rows')).toBeNull();
  });

  it('a TILL that says nothing about the repair: the calm line alone, nothing opens', async () => {
    await show(after(null));
    expect(line().textContent).toContain('Behoben mit beta.12');
    expect(screen.queryByTestId('warning-line-open')).toBeNull();
    expect(screen.queryByTestId('warning-panel')).toBeNull();
  });

  it('a person without the right sees no records after the update either', async () => {
    await show(after({ records: null, after: null, withheld: 'read_vat' }));
    expect(screen.queryByTestId('warning-rows')).toBeNull();
    expect(screen.getByTestId('warning-panel').textContent).not.toContain('Quartal');
  });
});

describe('what a click opens (the person\'s own choice)', () => {
  it('«Eigene Seite»: the click leads to the page, which carries the three cards and hides the line', async () => {
    await show(status(), { prefs: { 'releases.warning_click': 'page' } });
    await openLine();
    expect(screen.getByTestId('where').textContent).toBe(WARNING_PAGE_PATH);
    expect(screen.queryByTestId('warning-line')).toBeNull();
    expect(screen.queryByTestId('warning-panel')).toBeNull();
    const page = screen.getByTestId('warning-page');
    expect(page.dataset.kind).toBe('warn');
    expect(page.textContent).toContain('Fehler in beta.11');
    expect(page.textContent).toContain('Was ist falsch');
    expect(page.textContent).toContain('Betrifft es mich');
    expect(page.textContent).toContain('Was tun');
    expect(within(page).getAllByTestId('warning-row')).toHaveLength(2);
    expect(within(page).getByTestId('warning-install-now')).toBeTruthy();
  });

  it('the page after the update, and with no known error', async () => {
    await show(after(), { at: WARNING_PAGE_PATH, prefs: { 'releases.warning_click': 'page' } });
    expect(screen.getByTestId('warning-page').dataset.kind).toBe('done');
    expect(screen.getByTestId('warning-page').textContent).toContain('Behoben mit beta.12');
  });

  it('the page with no known error says so in one line', async () => {
    await show(status({ warning: null }), { at: WARNING_PAGE_PATH });
    expect(screen.getByTestId('warning-page').dataset.kind).toBe('none');
    expect(screen.getByText('Kein bekannter Fehler in dieser Version')).toBeTruthy();
  });

  it('«Agent»: the click opens the sheet beside the page, with the question, the rows and the install', async () => {
    await show(status(), { prefs: { 'releases.warning_click': 'agent' } });
    expect(screen.queryByTestId('warning-agent')).toBeNull();
    await openLine();
    expect(screen.getByTestId('where').textContent).toBe('/bank');
    expect(screen.queryByTestId('warning-panel')).toBeNull();
    const sheet = screen.getByTestId('warning-agent');
    expect(sheet.textContent).toContain('Was ist mit dem Fehler in beta.11?');
    // Without the check's own sentence the sheet says what the panel says.
    expect(within(sheet).getByTestId('warning-touch').textContent).toBe('2 MWST-Abrechnungen betroffen, zusammen CHF 12’150.00');
    expect(within(sheet).getAllByTestId('warning-row')).toHaveLength(2);
    expect(within(sheet).getByTestId('warning-todo').textContent).toBe('beta.12 behebt es.');
    expect(within(sheet).getByTestId('warning-install-now')).toBeTruthy();
    await openLine();
    expect(screen.queryByTestId('warning-agent')).toBeNull();
  });

  it('«Agent» on a security hole asks about the security problem and lists no rows', async () => {
    await show(status({ warning: warning({ level: 'red', security: true, records: [], hit: null, sum: null, todo: null }) }), { prefs: { 'releases.warning_click': 'agent' } });
    await openLine();
    const sheet = screen.getByTestId('warning-agent');
    expect(sheet.textContent).toContain('Was ist mit dem Sicherheitsproblem in beta.11?');
    expect(within(sheet).queryByTestId('warning-rows')).toBeNull();
  });
});

describe('the version dialog', () => {
  it('carries the row to the e-mail form on the website: a link with nothing of the book in it', async () => {
    const { client } = setup({ whats_new: { ok: true, version: '1.0.0-beta.11', unseen: [], recent: [], toast: false } });
    await show(status({ warning: null }), { dialog: true, client });
    const row = screen.getByTestId('version-error-mail') as HTMLAnchorElement;
    expect(row.textContent).toContain('Bei Fehlern eine E-Mail erhalten');
    expect(row.getAttribute('href')).toBe('https://www.tillbooks.ch/de/fehler-mail');
    expect(row.getAttribute('target')).toBe('_blank');
    expect(screen.queryByTestId('version-warning')).toBeNull();
  });

  it('names the known error with the words of the line; a click opens what the line opens', async () => {
    const { client } = setup({ whats_new: { ok: true, version: '1.0.0-beta.11', unseen: [], recent: [], toast: false } });
    await show(status(), { dialog: true, client });
    const row = screen.getByTestId('version-warning');
    expect(row.textContent).toContain('Fehler in beta.11: 2 MWST-Abrechnungen betroffen');
    await userEvent.click(row);
    expect(screen.getByTestId('warning-panel')).toBeTruthy();
  });

  it('says that no warnings arrive while the search is off', async () => {
    const { client } = setup({ whats_new: { ok: true, version: '1.0.0-beta.11', unseen: [], recent: [], toast: false } });
    await show(status({ setting: 'off', warning: null }), { dialog: true, client });
    expect(screen.getByText('TILL sucht keine neuen Versionen. Warnungen kommen so auch keine an.')).toBeTruthy();
  });
});

describe('Einstellungen › Versionen', () => {
  function book(values: Record<string, string>) {
    return setup({
      settings_get: (input: Record<string, unknown>) => ({ ok: true, setting: { key: input.key, value: values[String(input.key)] } }),
      settings_set: (input: Record<string, unknown>) => {
        values[String(input.key)] = String(input.value);
        return { ok: true };
      },
    });
  }

  it('three rows in the drawn order: the install as a dropdown of three, the warnings as a switch, the click as three choices', async () => {
    const { client } = book({ 'releases.repair_install': 'quiet', 'releases.warnings': 'on' });
    await show(status(), { at: VERSION_SETTINGS_PATH, client });
    const page = screen.getByTestId('version-settings-page');
    expect([...page.querySelectorAll('[data-key]')].map((r) => r.getAttribute('data-key'))).toEqual(['releases.repair_install', 'releases.warnings', 'releases.warning_click']);
    const select = within(page).getByRole('combobox', { name: 'Korrekturen selbst installieren' });
    expect(select.textContent).toContain('In einem ruhigen Moment');
    expect(page.querySelector('select')).toBeNull();
    await userEvent.click(select);
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['In einem ruhigen Moment', 'Beim nächsten Start', 'Nie']);
    expect(within(page).getByRole('switch').getAttribute('aria-checked')).toBe('true');
    for (const word of ['Öffnet darunter', 'Eigene Seite', 'Agent']) expect(page.textContent).toContain(word);
  });

  it('the hint stands behind an «i» and shows on hover or focus, with no click; the third row has none; the switch stays beside its name on a phone', async () => {
    const { client } = book({ 'releases.repair_install': 'quiet', 'releases.warnings': 'on' });
    await show(status(), { at: VERSION_SETTINGS_PATH, client });
    const page = screen.getByTestId('version-settings-page');
    const hints = within(page).getAllByTestId('setting-row-info');
    expect(hints.map((h) => h.getAttribute('aria-label'))).toEqual([
      'Nur kleine Versionen, die Fehler oder Lücken beheben. TILL startet dafür einmal neu, wenn niemand arbeitet.',
      'Nur bei falschen Zahlen, gefährdeten Daten oder einer Sicherheitslücke.',
    ]);
    // No «?» that opens a panel on a click.
    expect(page.querySelector('.help-hint, [aria-haspopup="dialog"]')).toBeNull();
    expect(page.textContent).not.toContain('Hilfe zu');
    const first = hints[0] as HTMLElement;
    await userEvent.hover(first);
    expect(screen.getAllByRole('tooltip').some((t) => t.textContent?.includes('Nur kleine Versionen'))).toBe(true);
    const rows = [...page.querySelectorAll<HTMLElement>('[data-key]')];
    expect(rows.map((r) => r.dataset.inline)).toEqual([undefined, 'true', undefined]);
  });

  it.each([
    ['quiet', 'In einem ruhigen Moment'],
    ['next_start', 'Beim nächsten Start'],
    ['off', 'Nie'],
  ])('shows the value %s of the book', async (value, words) => {
    const { client } = book({ 'releases.repair_install': value, 'releases.warnings': 'on' });
    await show(status(), { at: VERSION_SETTINGS_PATH, client });
    expect(screen.getByRole('combobox', { name: 'Korrekturen selbst installieren' }).textContent).toContain(words);
  });

  it.each([
    ['Beim nächsten Start', 'next_start'],
    ['Nie', 'off'],
  ])('picking «%s» writes %s and shows what the book says after', async (words, value) => {
    const { calls, client } = book({ 'releases.repair_install': 'quiet', 'releases.warnings': 'on' });
    await show(status(), { at: VERSION_SETTINGS_PATH, client });
    await userEvent.click(screen.getByRole('combobox', { name: 'Korrekturen selbst installieren' }));
    await userEvent.click(screen.getByRole('option', { name: words }));
    const sets = calls.filter((c) => c.action === 'settings_set');
    expect(sets.map((c) => [c.input.key, c.input.value])).toEqual([['releases.repair_install', value]]);
    expect(screen.getByRole('combobox', { name: 'Korrekturen selbst installieren' }).textContent).toContain(words);
  });

  it('a refused write changes nothing on the screen', async () => {
    const { client } = setup({ settings_get: (input: Record<string, unknown>) => ({ ok: true, setting: { key: input.key, value: input.key === 'releases.warnings' ? 'on' : 'quiet' } }), settings_set: { ok: false, error: 'person_only' } });
    await show(status(), { at: VERSION_SETTINGS_PATH, client });
    await userEvent.click(screen.getByRole('combobox', { name: 'Korrekturen selbst installieren' }));
    await userEvent.click(screen.getByRole('option', { name: 'Nie' }));
    expect(screen.getByRole('combobox', { name: 'Korrekturen selbst installieren' }).textContent).toContain('In einem ruhigen Moment');
  });

  it('the switch turns the warnings off and on', async () => {
    const { calls, client } = book({ 'releases.repair_install': 'quiet', 'releases.warnings': 'on' });
    await show(status(), { at: VERSION_SETTINGS_PATH, client });
    await userEvent.click(screen.getByRole('switch'));
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
    await userEvent.click(screen.getByRole('switch'));
    expect(calls.filter((c) => c.action === 'settings_set').map((c) => [c.input.key, c.input.value])).toEqual([['releases.warnings', 'off'], ['releases.warnings', 'on']]);
  });

  it.each([
    ['Eigene Seite', 'page'],
    ['Agent', 'agent'],
    ['Öffnet darunter', 'under'],
  ])('the click: «%s» keeps %s for this person', async (words, value) => {
    const { client } = book({ 'releases.repair_install': 'quiet', 'releases.warnings': 'on' });
    const prefs = await show(status(), { at: VERSION_SETTINGS_PATH, client, prefs: { 'releases.warning_click': value === 'under' ? 'page' : 'under' } });
    const row = screen.getByTestId('version-settings-page').querySelector('[data-key="releases.warning_click"]') as HTMLElement;
    await userEvent.click(within(row).getByText(words));
    expect(prefs.value('releases.warning_click')).toBe(value);
  });

  it('without the right to change settings the dropdown and the switch stand locked; the own click stays free', async () => {
    const { client } = book({ 'releases.repair_install': 'quiet', 'releases.warnings': 'on' });
    await show(status(), { at: VERSION_SETTINGS_PATH, client, can: (c) => c !== 'manage_settings' });
    expect((screen.getByRole('combobox', { name: 'Korrekturen selbst installieren' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(true);
  });
});
