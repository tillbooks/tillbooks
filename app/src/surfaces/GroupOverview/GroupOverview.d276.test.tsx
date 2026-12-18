/**
 * D276 (owner's pick A «Gleiche Zahl, gleiche Worte», 16.12.2026): the Bankzeilen tile on the Bank area page leads with
 * the figure the menu shows beside Bankzeilen, with the same words on hover and as its name («4 brauchen dich»), and
 * the open lines and the proposals small under it («17 offen · 13 mit Vorschlag»). Under `nav.bank_count = open` it
 * leads with the open lines, like the menu. SYNTHETIC BY CONSTRUCTION: every figure is invented.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { waitFor } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';

import type { RestResponse, Transport } from '../../lib/client';
import { resetPrefsModuleForTests, type PrefValue } from '../../lib/prefs';
import { resetNavPrefsForTests } from '../../app/nav-prefs';
import { fakePrefsEngine, renderWithRail, type FakePrefsEngine } from '../../app/rail-test-kit';
import { GroupOverview } from './GroupOverview';

const WS = 'ws_a';

const BANK = {
  ok: true,
  area: 'bank',
  asOf: '2026-12-16',
  figures: [
    { navId: 'bank-inbox', value: { kind: 'count', n: 17 }, sub: { code: 'proposals', n: 13 } },
    { navId: 'bank-accounts', value: { kind: 'money', minor: 0, currency: 'CHF' }, sub: { code: 'gap', n: 2, tone: 'warn' } },
  ],
  failed: [],
};

const SUMMARY = {
  ok: true,
  computedAt: '2026-12-16T10:00:00.000Z',
  visibleQueues: 2,
  total: 6,
  incomplete: false,
  queues: [
    { queueId: 'bank_lines_waiting', area: 'bank', route: '/bank', count: 4 },
    { queueId: 'bank_statement_gap', area: 'bank', route: '/bank-accounts', count: 2 },
  ],
  routes: [
    { route: '/bank', count: 4 },
    { route: '/bank-accounts', count: 2 },
  ],
  top: [],
  failed: [],
};

function engineWith(prefs: Record<string, PrefValue> = {}): FakePrefsEngine {
  const engine = fakePrefsEngine();
  for (const [key, value] of Object.entries(prefs)) engine.put(WS, key, value);
  const transport: Transport = async (action, input): Promise<RestResponse> => {
    if (action === 'area_figures') return { status: 200, body: BANK as unknown as RestResponse['body'] };
    if (action === 'attention_summary') return { status: 200, body: SUMMARY as unknown as RestResponse['body'] };
    return engine.transport(action, input);
  };
  return { ...engine, transport };
}

function renderBank(engine: FakePrefsEngine) {
  return renderWithRail(
    <Routes>
      <Route path="area/:groupId" element={<GroupOverview />} />
    </Routes>,
    { path: '/area/bank', workspaceId: WS, engine },
  );
}

const slot = () => document.querySelector<HTMLElement>('[data-slot="bank-inbox"]');

beforeEach(() => {
  window.localStorage.clear();
  resetPrefsModuleForTests();
  resetNavPrefsForTests();
});

describe('D276: the Bankzeilen tile leads with the menu\'s figure and words', () => {
  it('needs_you (the default): «4 brauchen dich», «17 offen · 13 mit Vorschlag» under it, the menu\'s words as its name', async () => {
    renderBank(engineWith());
    await waitFor(() => expect(slot()?.querySelector('.area-tile-lead')).not.toBeNull());
    const tile = slot()!;
    expect(tile.querySelector('.area-tile-figure')).toHaveTextContent('4');
    expect(tile.querySelector('.area-tile-lead__word')).toHaveTextContent('brauchen dich');
    expect(tile.querySelector('.area-tile-sub')).toHaveTextContent('17 offen · 13 mit Vorschlag');
    expect(tile.querySelector('.area-tile-lead .visually-hidden')).toHaveTextContent('4 Bankzeilen brauchen dich: ohne Konto, ohne Vorschlag');
  });

  it('open: the tile leads with the 17 open lines, like the menu, and names the 4 under it', async () => {
    renderBank(engineWith({ 'nav.bank_count': 'open' }));
    await waitFor(() => expect(slot()?.querySelector('.area-tile-lead')).not.toBeNull());
    const tile = slot()!;
    expect(tile.querySelector('.area-tile-figure')).toHaveTextContent('17');
    expect(tile.querySelector('.area-tile-lead__word')).toHaveTextContent('offen');
    expect(tile.querySelector('.area-tile-sub')).toHaveTextContent('13 mit Vorschlag · 4 brauchen dich');
    expect(tile.querySelector('.area-tile-lead .visually-hidden')).toHaveTextContent('17 Bankzeilen offen');
  });
});

describe('D276 fix: a tile\'s count word follows its count', () => {
  it('«2 Lücken», never «2 Lücke» (the plural follows the count)', async () => {
    renderBank(engineWith());
    const accounts = () => document.querySelector<HTMLElement>('[data-slot="bank-accounts"]');
    await waitFor(() => expect(accounts()?.querySelector('.area-tile-sub')).not.toBeNull());
    expect(accounts()!.querySelector('.area-tile-sub__face')).toHaveTextContent(/^2\s?Lücken$/);
  });
});
