/**
 * E07 Vertrauen panel component test (spec §8): the indicator renders all three states; the limits
 * list renders IN FULL (each key snapshot-asserted, so a future tidy cannot quietly drop the iCloud
 * one); "Jetzt prüfen" reports passed and violated honestly; a refused status shows the padlock; and
 * NO banned superlative ("bulletproof", "unbreakable", "impossible", "military-grade") appears in the
 * rendered copy, because this panel's whole value is that it underclaims.
 *
 * Rendered in de-CH (the I18nProvider default), so the assertions read the de-CH catalogue directly.
 */
import { describe, it, expect } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { Trust, SETUP_DOORS, shortPath, connectionsOf, usedAt } from './Trust';
import { SyncHosting } from './SyncHosting';
import { SyncSignalProvider } from './sync-signal';
import de from './messages.de-CH.json';
import en from './messages.en.json';
import shell from '../../i18n/de-CH.json';

// M02: the sync line's copy lives in the shell locale (i18n/de-CH.json), not the Setup fragment.
const syncTrust = (shell as { sync: { trust: { publishing: string } } }).sync.trust.publishing;

type CannedHandler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | CannedHandler>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (error: string, extra: Record<string, unknown> = {}, status = 422): RestResponse => ({
  status,
  body: { ok: false, error, ...extra },
});

function fakeTransport(canned: Canned): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const whoami = (caps: string[]): RestResponse =>
  ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: caps });

const baseCanned = (): Canned => ({
  whoami: whoami(['egress.read']),
  egress_status: ok({ state: 'local', socketsOpened: 0, since: '2026-08-06T00:00:00.000Z' }),
  // M03 (V2): the data-location line reads delivery_status for the opened file's path.
  delivery_status: ok({ mode: 'up', version: '0.0.0', schemaGeneration: 6, dbPath: '/Users/x/.till/till.db' }),
});

function tree(canned: Canned) {
  return (
    <TillClientProvider client={new TillClient(fakeTransport(canned))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_1">
          <CapabilitiesProvider>
            <MemoryRouter>
              <Trust />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
}

describe('Trust (E07 Vertrauen panel)', () => {
  it('INDICATOR local: renders the local state glyph + label from egress_status', async () => {
    render(tree(baseCanned()));
    expect(await screen.findByText(de.egress.indicator.local)).toBeInTheDocument();
  });

  it('INDICATOR unknown: an unverified process renders unknown, never an optimistic local', async () => {
    render(tree({ ...baseCanned(), egress_status: ok({ state: 'unknown', socketsOpened: 0, since: null }) }));
    expect(await screen.findByText(de.egress.indicator.unknown)).toBeInTheDocument();
    expect(screen.queryByText(de.egress.indicator.local)).not.toBeInTheDocument();
  });

  it('INDICATOR violated: an observed socket renders the violated state', async () => {
    render(
      tree({
        ...baseCanned(),
        egress_status: ok({
          state: 'violated',
          socketsOpened: 1,
          since: '2026-08-06T00:00:00.000Z',
          offenders: [{ kind: 'tcp_connect', host: '203.0.113.9', target: '203.0.113.9:443' }],
        }),
      }),
    );
    // The indicator label appears (the header status); at least one instance.
    expect((await screen.findAllByText(de.egress.indicator.violated)).length).toBeGreaterThan(0);
  });

  it('LIMITS: the honest limits list renders IN FULL, iCloud/backup included (snapshot per key)', async () => {
    render(tree(baseCanned()));
    expect((await screen.findAllByText(de.egress.indicator.local)).length).toBeGreaterThan(0);
    expect(screen.getByText(de.egress.limits.title)).toBeInTheDocument();
    // Each limit key present: a future tidy cannot quietly drop one (spec §8).
    expect(screen.getByText(de.egress.limits.os)).toBeInTheDocument();
    expect(screen.getByText(de.egress.limits.machine)).toBeInTheDocument();
    expect(screen.getByText(de.egress.limits.disk)).toBeInTheDocument();
    // D96: the standing indicator's network-socket-only scope, named out loud (the on-demand
    // self-test is what covers subprocess and higher-layer vectors).
    expect(screen.getByText(de.egress.limits.sockets)).toBeInTheDocument();
    expect(screen.getByText(de.egress.limits.connections)).toBeInTheDocument();
    expect(screen.getByText(de.egress.limits.lsof)).toBeInTheDocument();
    expect(screen.getByText(de.egress.limits.trust_us)).toBeInTheDocument();
    // The one deliberate network event, named out loud.
    expect(screen.getByText(de.egress.model_download.note)).toBeInTheDocument();
    // And the scope note, first (this is about TILL, not the Mac).
    expect(screen.getByText(de.egress.scope.note)).toBeInTheDocument();
  });

  it('CHECK PASSED: pressing Jetzt prüfen on a clean run reports the draft was written wifi-off', async () => {
    render(
      tree({
        ...baseCanned(),
        egress_self_test: ok({ passed: true, state: 'local', socketsOpened: 0, offenders: [], draftId: 'maildrf_1', steps: [] }),
      }),
    );
    expect((await screen.findAllByText(de.egress.indicator.local)).length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole('button', { name: de.egress.action.run }));
    expect(await screen.findByText(de.egress.setup.passed)).toBeInTheDocument();
  });

  it('CHECK VIOLATED: a dial-out flips the panel to violated and names the offender + report path', async () => {
    render(
      tree({
        ...baseCanned(),
        egress_self_test: reject(
          'egress_violated',
          { state: 'violated', passed: false, socketsOpened: 1, offenders: [{ kind: 'tcp_connect', host: '203.0.113.9', target: '203.0.113.9:443' }] },
          422,
        ),
      }),
    );
    expect((await screen.findAllByText(de.egress.indicator.local)).length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole('button', { name: de.egress.action.run }));
    expect(await screen.findByText(de.egress.violated.report)).toBeInTheDocument();
    expect(screen.getByText(/203\.0\.113\.9/)).toBeInTheDocument();
  });

  it('PERMISSION-DENIED: a refused status renders the padlock, not a crash', async () => {
    render(tree({ ...baseCanned(), whoami: whoami([]), egress_status: reject('permission_denied', {}, 403) }));
    expect(await screen.findByText(de.egress.permissionDenied)).toBeInTheDocument();
  });

  it('NO BANNED SUPERLATIVE: the panel underclaims, so the forbidden words never appear', async () => {
    const { container } = render(tree(baseCanned()));
    expect((await screen.findAllByText(de.egress.indicator.local)).length).toBeGreaterThan(0);
    const text = container.textContent ?? '';
    for (const banned of ['bulletproof', 'unbreakable', 'impossible', 'military-grade']) {
      expect(text.toLowerCase()).not.toContain(banned);
    }
  });

  it('A11Y: the panel has no axe violations', async () => {
    const { container } = render(tree(baseCanned()));
    expect((await screen.findAllByText(de.egress.indicator.local)).length).toBeGreaterThan(0);
    expect(await axe(container)).toHaveNoViolations();
  });

  it('M02 SYNC LINE ON: the availability line shows when the ledger stream is published', async () => {
    render(tree({ ...baseCanned(), get_sync_contract: ok({ publishing: true, contractVersion: 'till-sync/1' }) }));
    expect(await screen.findByText(syncTrust)).toBeInTheDocument();
  });

  it('M02 SYNC LINE OFF: the line disappears entirely when publishing is off', async () => {
    render(tree({ ...baseCanned(), get_sync_contract: ok({ publishing: false }) }));
    expect((await screen.findAllByText(de.egress.indicator.local)).length).toBeGreaterThan(0);
    expect(screen.queryByText(syncTrust)).not.toBeInTheDocument();
  });

  it('M02 SYNC LINE ERROR-SILENT: a failed sync read renders nothing extra, the panel is unchanged', async () => {
    // No get_sync_contract handler: the read 404s, fails silent, and the line never appears.
    render(tree(baseCanned()));
    expect((await screen.findAllByText(de.egress.indicator.local)).length).toBeGreaterThan(0);
    expect(screen.queryByText(syncTrust)).not.toBeInTheDocument();
  });
});

/**
 * D152 rule 4 (the owner's pick of 03.10.2026, cognitive-load audit): the panel RESTS as one line,
 * its state, its (i) and its one action. The words it used to print at rest live in the (i) card:
 * still in the DOM (the LIMITS snapshot above keeps holding every key), reachable on hover and
 * focus, and named as the trigger's description. These pin that nothing explanatory sits on the
 * working surface and that nothing was deleted on the way into the card.
 */
describe('Trust at rest: one line, the words behind (i) (D152)', () => {
  it('the head line carries the title, the state, the (i) and Jetzt prüfen, and nothing else', async () => {
    const { container } = render(tree(baseCanned()));
    expect((await screen.findAllByText(de.egress.indicator.local)).length).toBeGreaterThan(0);
    const head = container.querySelector('.trust-head') as HTMLElement;
    expect(head).not.toBeNull();
    expect(head.querySelector('h2')?.textContent).toBe(de.egress.panel.title);
    expect(head.querySelector('.egress-indicator')).not.toBeNull();
    expect(head.querySelector('button[aria-label="' + de.egress.info.label + '"]')).not.toBeNull();
    expect(head.contains(screen.getByRole('button', { name: de.egress.action.run }))).toBe(true);
    // No paragraph of prose at rest: the panel's only <p> is the one-line location value.
    expect(Array.from(container.querySelectorAll('.trust p')).map((p) => p.className)).toEqual(['trust-location']);
  });

  it('the scope note, the wifi instruction, every limit and the model note sit in the (i) card, hidden at rest', async () => {
    render(tree(baseCanned()));
    expect((await screen.findAllByText(de.egress.indicator.local)).length).toBeGreaterThan(0);
    const trigger = screen.getByRole('button', { name: de.egress.info.label });
    const cardId = trigger.getAttribute('aria-describedby');
    expect(cardId).toBeTruthy();
    const card = document.getElementById(cardId as string) as HTMLElement;
    expect(card).toHaveAttribute('role', 'tooltip');
    // Closed at rest: the card is the shared tooltip, not open until hover or focus.
    expect(card).not.toHaveClass('is-open');
    const words = card.textContent ?? '';
    for (const sentence of [
      de.egress.scope.note,
      de.egress.setup.prompt,
      de.egress.limits.title,
      de.egress.limits.os,
      de.egress.limits.machine,
      de.egress.limits.disk,
      de.egress.limits.sockets,
      de.egress.limits.connections,
      de.egress.limits.lsof,
      de.egress.limits.trust_us,
      de.egress.model_download.note,
    ]) {
      expect(words).toContain(sentence);
    }
    // The scope note still comes FIRST (US-E07.2 Boundary), and iCloud/backup leads the limits.
    expect(words.indexOf(de.egress.scope.note)).toBe(0);
    expect(words.indexOf(de.egress.limits.os)).toBeLessThan(words.indexOf(de.egress.limits.machine));
    expect(within(card).getAllByRole('listitem')).toHaveLength(7);
  });

  it('the card opens on focus and on hover, and Escape closes it', async () => {
    render(tree(baseCanned()));
    expect((await screen.findAllByText(de.egress.indicator.local)).length).toBeGreaterThan(0);
    const trigger = screen.getByRole('button', { name: de.egress.info.label });
    const card = document.getElementById(trigger.getAttribute('aria-describedby') as string) as HTMLElement;
    act(() => trigger.focus());
    expect(card).toHaveClass('is-open');
    await userEvent.keyboard('{Escape}');
    expect(card).not.toHaveClass('is-open');
    await userEvent.hover(trigger);
    expect(card).toHaveClass('is-open');
  });

  it('Jetzt prüfen is described by the wifi instruction it needs', async () => {
    render(tree(baseCanned()));
    expect((await screen.findAllByText(de.egress.indicator.local)).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: de.egress.action.run })).toHaveAccessibleDescription(de.egress.setup.prompt);
  });
});

describe('Trust: the connections you set up, once this TILL has used one (E07)', () => {
  const used = (connections: unknown): Canned => ({
    ...baseCanned(),
    egress_status: ok({ state: 'local', socketsOpened: 0, since: '2026-12-10T06:00:00.000Z', connections }),
  });

  it('NONE USED: no list and none of its words, the panel is exactly as it was', async () => {
    render(tree(used([])));
    expect((await screen.findAllByText(de.egress.indicator.local)).length).toBeGreaterThan(0);
    expect(screen.queryByRole('list', { name: de.egress.connections.title })).not.toBeInTheDocument();
    expect(screen.queryByText(de.egress.connections.bank)).not.toBeInTheDocument();
  });

  it('A STATUS WITHOUT THE FIELD (an older engine) renders no list either', async () => {
    render(tree(baseCanned()));
    expect((await screen.findAllByText(de.egress.indicator.local)).length).toBeGreaterThan(0);
    expect(screen.queryByRole('list', { name: de.egress.connections.title })).not.toBeInTheDocument();
  });

  it('ALL THREE USED: one line each with its name, its host and its time, and the state stays local', async () => {
    render(
      tree(
        used([
          { kind: 'bank', host: 'ebics.bank.example', count: 2, firstAt: '2026-12-10T07:02:00.000Z', lastAt: '2026-12-10T07:02:09.000Z' },
          { kind: 'shop', host: 'laden.myshopify.com', count: 1, firstAt: '2026-12-10T06:40:00.000Z', lastAt: '2026-12-10T06:40:00.000Z' },
          { kind: 'settlement', host: 'feed.provider.example', count: 1, firstAt: '2026-12-10T06:30:00.000Z', lastAt: '2026-12-10T06:30:00.000Z' },
        ]),
      ),
    );
    const list = await screen.findByRole('list', { name: de.egress.connections.title });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent(de.egress.connections.bank);
    expect(rows[0]).toHaveTextContent('ebics.bank.example');
    // 07:02 UTC on 10.12.2026 is 08:02 on the Swiss wall clock.
    expect(rows[0]).toHaveTextContent('10.12.2026, 08:02');
    expect(rows[1]).toHaveTextContent(de.egress.connections.shop);
    expect(rows[1]).toHaveTextContent('laden.myshopify.com');
    expect(rows[2]).toHaveTextContent(de.egress.connections.settlement);
    expect(rows[2]).toHaveTextContent('feed.provider.example');
    // A connection you set up is not a violation: the indicator still reads local.
    expect(screen.getAllByText(de.egress.indicator.local).length).toBeGreaterThan(0);
    expect(screen.queryByText(de.egress.indicator.violated)).not.toBeInTheDocument();
  });

  it('A HOST WITHHELD (a request outside a workspace) still shows its name and time', async () => {
    render(tree(used([{ kind: 'bank', host: null, count: 1, firstAt: '2026-12-10T07:02:00.000Z', lastAt: '2026-12-10T07:02:00.000Z' }])));
    const list = await screen.findByRole('list', { name: de.egress.connections.title });
    const row = within(list).getByRole('listitem');
    expect(row).toHaveTextContent(de.egress.connections.bank);
    expect(row).toHaveTextContent('10.12.2026, 08:02');
  });

  it('A VIOLATION AND A CONNECTION are both shown: the list never softens the violated state', async () => {
    render(
      tree({
        ...baseCanned(),
        egress_status: ok({
          state: 'violated',
          socketsOpened: 1,
          since: '2026-12-10T06:00:00.000Z',
          offenders: [{ kind: 'tcp_connect', host: '203.0.113.9', target: '203.0.113.9:443' }],
          connections: [{ kind: 'bank', host: 'ebics.bank.example', count: 1, firstAt: '2026-12-10T07:02:00.000Z', lastAt: '2026-12-10T07:02:00.000Z' }],
        }),
      }),
    );
    expect((await screen.findAllByText(de.egress.indicator.violated)).length).toBeGreaterThan(0);
    expect(screen.getByRole('list', { name: de.egress.connections.title })).toBeInTheDocument();
  });

  it('connectionsOf drops what it cannot name: an unknown kind, a row without a time, a list that is not one', () => {
    expect(connectionsOf({ connections: 'bank' })).toEqual([]);
    expect(connectionsOf({})).toEqual([]);
    expect(connectionsOf(null)).toEqual([]);
    expect(
      connectionsOf({
        connections: [
          { kind: 'telemetry', host: 'x.example', lastAt: '2026-12-10T07:02:00.000Z' },
          { kind: 'bank', host: 'ebics.bank.example' },
          { kind: 'bank', host: 'ebics.bank.example', lastAt: 'gestern' },
          null,
          { kind: 'shop', host: '', lastAt: '2026-12-10T07:02:00.000Z' },
        ],
      }),
    ).toEqual([{ kind: 'shop', host: null, lastAt: '2026-12-10T07:02:00.000Z' }]);
  });

  it('usedAt writes the book day and wall-clock time in the book zone (the test book is in Zurich), across midnight too', () => {
    expect(usedAt('2026-12-10T07:02:00.000Z')).toBe('10.12.2026, 08:02');
    // 23:30 UTC in summer is already the next day in Zurich: the day comes from bookDayOf, not the UTC date.
    expect(usedAt('2026-06-30T23:30:00.000Z')).toBe('01.07.2026, 01:30');
  });

  it('BOTH LOCALES name the three connections, the list and the limit that explains it', () => {
    for (const catalogue of [de, en]) {
      for (const key of ['title', 'settlement', 'shop', 'bank'] as const) {
        expect(catalogue.egress.connections[key].length).toBeGreaterThan(0);
      }
      expect(catalogue.egress.limits.connections.length).toBeGreaterThan(0);
      expect((catalogue.egress.limits as Record<string, string>).bank).toBeUndefined();
    }
    // The limit names all three, in both languages.
    expect(de.egress.limits.connections).toMatch(/Bank/);
    expect(de.egress.limits.connections).toMatch(/Abrechnungsquelle/);
    expect(de.egress.limits.connections).toMatch(/Shopify-Shop/);
    expect(en.egress.limits.connections).toMatch(/bank/);
    expect(en.egress.limits.connections).toMatch(/settlement source/);
    expect(en.egress.limits.connections).toMatch(/Shopify store/);
    // The two limits of the list itself: a started call counts, and the 1Password tool is not in it.
    expect(en.egress.limits.connections).toMatch(/counts once it starts, even if it fails/);
    expect(de.egress.limits.connections).toMatch(/zählt, sobald er startet, auch wenn er scheitert/);
    // Who reads whom: the 1Password tool reads the token (critic, delta round: the first German said the reverse).
    expect(en.egress.limits.connections).toMatch(/token you keep in 1Password is read by the 1Password tool/);
    expect(de.egress.limits.connections).toMatch(/Liegt ein Token in 1Password, liest ihn das 1Password-Programm/);
  });

  it('A11Y: the panel with connections has no axe violations', async () => {
    const { container } = render(
      tree(used([{ kind: 'bank', host: 'ebics.bank.example', count: 1, firstAt: '2026-12-10T07:02:00.000Z', lastAt: '2026-12-10T07:02:00.000Z' }])),
    );
    await screen.findByRole('list', { name: de.egress.connections.title });
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('shortPath (the location value, kept to one line)', () => {
  it('keeps a short path whole', () => {
    expect(shortPath('/Users/x/.till/till.db')).toBe('/Users/x/.till/till.db');
  });
  it('keeps the root and the last two segments of a long path around an ellipsis', () => {
    expect(shortPath('/home/someone/ledgers/archive/2026/books/demo.db')).toBe('/home/\u2026/books/demo.db');
  });
  it('abbreviates a long Windows path with its own separator', () => {
    expect(shortPath('C:\\Users\\someone\\AppData\\Roaming\\till\\books\\till.db')).toBe('C:\\\u2026\\books\\till.db');
  });
});

describe('Trust data-location line (M03 V2)', () => {
  const J = (de as unknown as { journey: { location: Record<string, string> } }).journey.location;

  it('LOCAL: names the database path off delivery_status, with the backup and hosting links', async () => {
    const { container } = render(tree(baseCanned()));
    // At rest the line carries the value; the full sentence around it reads in the (i) card.
    expect(await screen.findByText(J.short.replace('{path}', '/Users/x/.till/till.db'))).toBeInTheDocument();
    const sentence = screen.getByText(J.local.replace('{path}', '/Users/x/.till/till.db'));
    expect(sentence.closest('[role="tooltip"]')).not.toBeNull();
    expect(container.querySelector('.trust-location')?.textContent).not.toContain(J.local.split('{path}')[1].trim());
    expect(screen.getByRole('link', { name: J.backupLink })).toHaveAttribute('href', '/operations/backups');
    expect(screen.getByRole('link', { name: J.hostingLink })).toHaveAttribute('href', '#sync-title');
  });

  it('UNKNOWN: a failed delivery_status read renders the explicit unknown with retry, never a guessed path', async () => {
    render(tree({ ...baseCanned(), delivery_status: reject('unexpected_error', {}, 500) }));
    expect(await screen.findByText(J.unknown)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: J.retry })).toBeInTheDocument();
    expect(screen.queryByText(/till\.db/)).not.toBeInTheDocument();
  });

  it('SERVED: states the instance posture instead of a local path, second link at the exit box (S5.1)', async () => {
    render(
      tree({
        ...baseCanned(),
        whoami: ok({
          actor: 'studio',
          role: 'owner',
          isMember: true,
          provisioned: true,
          memberId: 'm1',
          userId: 'u1',
          capabilities: ['egress.read'],
          subject: 'a@b.ch',
          identitySource: 'served_subject',
        }),
      }),
    );
    expect(await screen.findByText(J.served)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: J.exitLink })).toHaveAttribute('href', '#sync-exit');
    expect(screen.queryByText(/till\.db/)).not.toBeInTheDocument();
  });
});

describe('Trust + SyncHosting live coupling (M02 dial flip, no reload)', () => {
  // Both panels read the SAME get_sync_contract. This shared transport lets a flip on the SyncHosting
  // dial mutate the contract, so we can assert the Trust line reflects it without remounting: the
  // proof the SyncSignalProvider actually re-reads Trust, not just that each panel reads at mount.
  function coupledTree() {
    let publishing = false;
    const canned: Canned = {
      whoami: whoami(['egress.read', 'manage_sync']),
      egress_status: ok({ state: 'local', socketsOpened: 0, since: '2026-08-06T00:00:00.000Z' }),
      // M03: the Trust location line and the Hosting journey block read these on mount.
      delivery_status: ok({ mode: 'up', version: '0.0.0', schemaGeneration: 6, dbPath: '/Users/x/.till/till.db' }),
      get_move_state: ok({ move: null }),
      get_workspace: ok({
        workspace: { workspaceId: 'ws_1', name: 'Echt GmbH', legalForm: 'gmbh', baseCurrency: 'CHF', fiscalYearStart: '01-01', archived: false, createdAt: '2026-01-01' },
      }),
      get_sync_contract: () =>
        ok({ contractVersion: 'till-sync/1', publishing, epoch: publishing ? 'ep_1' : null, headSeq: publishing ? 1 : 0 }),
      sync_publish_enable: () => {
        publishing = true;
        return ok({ publishing: true });
      },
      sync_publish_disable: () => {
        publishing = false;
        return ok({ publishing: false });
      },
    };
    return (
      <TillClientProvider client={new TillClient(fakeTransport(canned))}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_1">
            <CapabilitiesProvider>
              <MemoryRouter>
                <SyncSignalProvider>
                  <Trust />
                  <SyncHosting />
                </SyncSignalProvider>
              </MemoryRouter>
            </CapabilitiesProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    );
  }

  it('FLIP ON: enabling the dial makes the Trust availability line appear live, no reload', async () => {
    render(coupledTree());
    // Both panels have read the OFF contract: the Trust line is absent to start.
    expect((await screen.findAllByText(de.egress.indicator.local)).length).toBeGreaterThan(0);
    expect(screen.queryByText(syncTrust)).not.toBeInTheDocument();
    // Flip the dial on. The switch enables once whoami (manage_sync) has loaded.
    const dial = await screen.findByRole('switch');
    await waitFor(() => expect(dial).toBeEnabled());
    await userEvent.click(dial);
    // The Trust line now reflects the flip, purely from the shared signal re-reading the contract.
    expect(await screen.findByText(syncTrust)).toBeInTheDocument();
  });

  it('FLIP OFF: disabling the dial removes the Trust availability line live, no reload', async () => {
    render(coupledTree());
    const dial = await screen.findByRole('switch');
    await waitFor(() => expect(dial).toBeEnabled());
    // On first, so the line is present.
    await userEvent.click(dial);
    expect(await screen.findByText(syncTrust)).toBeInTheDocument();
    // Off again: the line disappears without a remount.
    await userEvent.click(dial);
    await waitFor(() => expect(screen.queryByText(syncTrust)).not.toBeInTheDocument());
  });
});

/**
 * F-10 (J7.6): the self-test's setup refusal names each missing piece in words and links the surface
 * where it is set up; no raw engine key reaches the screen.
 */
describe('Trust: the self-test refusal names its doors (F-10, J7.6)', () => {
  it('needs_setup renders three humanised lines, each a link to its surface', async () => {
    render(
      tree({
        ...baseCanned(),
        egress_self_test: reject('needs_setup', { missing: ['mail_store', 'voice_profile', 'local_runtime'] }, 422),
      }),
    );
    expect((await screen.findAllByText(de.egress.indicator.local)).length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole('button', { name: de.egress.action.run }));
    expect(await screen.findByText(de.egress.setup.needsIntro)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Ein Postfach verbinden (Korrespondenz)' })).toHaveAttribute('href', '/correspondence');
    expect(screen.getByRole('link', { name: 'Deinen Schreibstil anlernen (Schreibstil)' })).toHaveAttribute('href', '/writing-style');
    expect(screen.getByRole('link', { name: 'Die lokale Entwurfs-Engine installieren (Schreibstil)' })).toHaveAttribute('href', '/writing-style');
    const panel = screen.getByText(de.egress.setup.needsIntro).closest('.trust-note') as HTMLElement;
    expect(panel.textContent).not.toMatch(/mail_store|voice_profile|local_runtime/);
  });

  /**
   * Critic F3 (2026-09-05): the engine pushes a FOURTH key, `draftable_thread`, on exactly the install
   * that has finished its setup and has an empty inbox, and it reached the screen raw. The finished
   * install is the case the flow never measured (the harness has no mail store), so it is pinned here.
   */
  it('the finished install with an empty inbox is told in words where a draftable thread comes from', async () => {
    render(
      tree({
        ...baseCanned(),
        egress_self_test: reject('needs_setup', { missing: ['draftable_thread'] }, 422),
      }),
    );
    expect((await screen.findAllByText(de.egress.indicator.local)).length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole('button', { name: de.egress.action.run }));
    expect(await screen.findByText(de.egress.setup.needsIntro)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Eine unbeantwortete Nachricht, auf die TILL antworten kann (Korrespondenz)' })).toHaveAttribute(
      'href',
      '/correspondence',
    );
    const panel = screen.getByText(de.egress.setup.needsIntro).closest('.trust-note') as HTMLElement;
    expect(panel.textContent).not.toMatch(/draftable_thread/);
  });

  /**
   * The drift guard behind the two tests above: EVERY key `egressSelfTest` can push into
   * `needs_setup.missing` has a door in `SETUP_DOORS` and a sentence in both locales. The vocabulary
   * is read off the engine source, so a prerequisite added there without a door here reds this test
   * instead of printing a raw key on `/trust`.
   */
  it('every needs_setup key the engine can push has a door and a sentence in both locales', () => {
    // vitest runs from `app/`; the engine source sits one level up.
    const engine = readFileSync(resolve(process.cwd(), '..', 'src', 'core', 'egress', 'egress.ts'), 'utf8');
    const keys = Array.from(engine.matchAll(/missing\.push\('([a-z_]+)'\)/g), (m) => m[1] as string);
    expect(keys.length).toBeGreaterThanOrEqual(4);
    expect(keys).toContain('draftable_thread');
    for (const key of keys) {
      expect(SETUP_DOORS[key], `door for ${key}`).toMatch(/^\//);
      expect((de.egress.setup.missing as Record<string, string>)[key], `de-CH sentence for ${key}`).toBeTruthy();
      expect((en.egress.setup.missing as Record<string, string>)[key], `en sentence for ${key}`).toBeTruthy();
    }
  });
});
