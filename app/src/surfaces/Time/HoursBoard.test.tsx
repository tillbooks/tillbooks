/**
 * UI pass 26.11.2026: the value in the flow view's lanes follows `time.board_lane_value`. Billable only (the default)
 * leaves a non-billable hour out of the lane total and the card; "all" adds every entry. One figure per currency.
 * Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { HoursBoard } from './HoursBoard';
import type { TimeEntry } from './model';

const ENTRY = (over: Partial<TimeEntry>): TimeEntry =>
  ({
    id: 'te_1',
    userId: 'studio',
    projectId: 'proj_1',
    phaseId: null,
    startedAt: '2026-07-10T09:00:00.000Z',
    endedAt: '2026-07-10T10:00:00.000Z',
    minutes: 60,
    billable: true,
    notes: null,
    status: 'approved',
    rateMinor: 15000,
    rateCurrency: 'CHF',
    rateScope: 'default',
    workDay: '2026-07-10',
    billedMinutes: 60,
    valueMinor: 15000,
    frozenBy: null,
    returnReason: null,
    ...over,
  }) as TimeEntry;

const entries = [ENTRY({ id: 'te_1' }), ENTRY({ id: 'te_2', billable: false, valueMinor: 30000 })];

function renderBoard(value?: string) {
  const store = new PrefsStore(null, null, { useCache: false });
  if (value !== undefined) store.seed('time.board_lane_value', value);
  render(
    <TillClientProvider client={new TillClient(async () => ({ status: 200, body: { ok: true } }))}>
    <WorkspaceProvider initialId="ws_test">
    <PrefsProvider store={store}>
      <I18nProvider>
        <HoursBoard entries={entries} projectCode={() => 'P-0001'} personLabel={() => 'Ich'} columns={[]} acts={{}} />
      </I18nProvider>
    </PrefsProvider>
    </WorkspaceProvider>
    </TillClientProvider>,
  );
}

describe('HoursBoard lane value', () => {
  it('counts only billable entries by default', () => {
    renderBoard();
    expect(screen.getAllByText(/150/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/450/)).not.toBeInTheDocument();
  });
  it("counts every entry on 'all'", () => {
    renderBoard('all');
    expect(screen.getAllByText(/450/).length).toBeGreaterThan(0);
  });
});
