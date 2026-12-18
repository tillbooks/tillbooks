/**
 * The /bank header's fetch marks (owner, 15.12.2026): one icon per EBICS bank, no visible words, the
 * state in the mark's accessible name and its card. All figures synthetic.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { FetchMarks } from './FetchMarks';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

// 15.12.2026, 13:00 in Zurich.
const NOW = new Date('2026-12-15T12:00:00.000Z');

const CHANNEL = {
  connectionId: 'ebc_1',
  state: 'active',
  lastSyncAt: '2026-12-15T06:00:20.000Z',
  syncInProgress: false,
  keystoreState: 'ready',
  numberJumps: [] as unknown[],
  autoSync: {
    mode: 'daily',
    atTime: '07:00',
    nextAt: '2026-12-16T06:00:00.000Z',
    lastAuto: { startedAt: '2026-12-15T06:00:00.000Z', finishedAt: '2026-12-15T06:00:30.000Z', ok: true, code: 'no_data', retryable: false, attempt: 1, detail: {} },
  },
  bankName: 'Alpenbank',
  activation: null,
};

function tile(channels: unknown[]) {
  return { tile: { ok: true, open: 2, needs: 1, sure: 1, noReceipt: 0, accounts: [{ bankAccountId: 'ba_1', name: 'Seeblick Geschäftskonto', currency: 'CHF', open: 2, needs: 1, sure: 1, noReceipt: 0 }], syncInProgress: false, channels, autoAvailable: true } };
}

function mount(body: Record<string, unknown>, fetchBusy = false) {
  const calls: string[] = [];
  const transport: Transport = async (action) => {
    calls.push(action);
    return action === 'dashboard_tile' ? ok(body) : { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  const view = render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider initialLocale="de-CH">
        <MemoryRouter>
          <FetchMarks workspaceId="ws_test" fetchBusy={fetchBusy} />
        </MemoryRouter>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { ...view, calls };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('FetchMarks', () => {
  it('shows one icon per bank, no visible words, the bank and its state in the name', async () => {
    const { container } = mount(tile([CHANNEL, { ...CHANNEL, connectionId: 'ebc_2', bankName: 'Seebank' }]));
    const marks = await screen.findAllByRole('button');
    expect(marks).toHaveLength(2);
    expect(marks[0]?.getAttribute('aria-label')).toMatch(/Alpenbank/);
    expect(marks[1]?.getAttribute('aria-label')).toMatch(/Seebank/);
    // Icon only: the glyph and the dot, never the name as visible text.
    expect(container.querySelectorAll('.bank-mark__glyph')).toHaveLength(2);
    expect(container.querySelector('.bank-mark__name')).toBeNull();
    expect(container.querySelector('.bank-mark--success')).not.toBeNull();
  });

  it('opens the words on hover: last fetch, nothing new, next run', async () => {
    const user = userEvent.setup();
    mount(tile([CHANNEL]));
    const mark = await screen.findByRole('button');
    await user.hover(mark);
    const card = await screen.findByRole('group');
    const text = within(card).getByText((_, el) => el?.classList.contains('bank-mark__meta') ?? false).textContent ?? '';
    expect(text).toMatch(/07:00/);
    expect(text.split(' · ').length).toBeGreaterThanOrEqual(3);
  });

  it('turns danger when the last automatic fetch failed after the last good one', async () => {
    const failed = { ...CHANNEL, autoSync: { ...CHANNEL.autoSync, lastAuto: { ...CHANNEL.autoSync.lastAuto, startedAt: '2026-12-15T07:00:00.000Z', finishedAt: '2026-12-15T07:00:30.000Z', ok: false, code: 'channel_unreachable', retryable: true } } };
    const { container } = mount(tile([failed]));
    await screen.findByRole('button');
    expect(container.querySelector('.bank-mark--danger')).not.toBeNull();
  });

  it('shows nothing without an EBICS bank, and nothing on a failed read', async () => {
    const empty = mount(tile([]));
    await waitFor(() => expect(empty.calls).toContain('dashboard_tile'));
    expect(empty.container.querySelector('[data-testid="bank-fetch-marks"]')).toBeNull();
    empty.unmount();
    const broken = mount({ tile: { ok: false } });
    await waitFor(() => expect(broken.calls).toContain('dashboard_tile'));
    expect(broken.container.querySelector('[data-testid="bank-fetch-marks"]')).toBeNull();
  });
});
