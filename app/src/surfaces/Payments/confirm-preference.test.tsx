/**
 * D213 (R19): the payment confirmation is the per-person preference `payments.confirm_post`, per workspace,
 * and the old browser copy (`till-payment-confirm:<ws>`) is imported once and cleared.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';

import { CONFIRM_POST_PREF, CONFIRM_PREFERENCE_PREFIX, useConfirmPost } from './confirm-preference';
import { fakePrefsEngine, type FakePrefsEngine } from '../../app/rail-test-kit';
import { TillClientProvider } from '../../lib/client-context';
import { TillClient } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, resetPrefsModuleForTests } from '../../lib/prefs';

let suppress: () => void = () => {};
function Probe({ workspaceId }: { workspaceId: string }) {
  const c = useConfirmPost(workspaceId);
  suppress = c.suppress;
  return <span data-testid="confirm">{String(c.confirm)}</span>;
}

function mount(engine: FakePrefsEngine, workspaceId = 'ws_a') {
  return render(
    <TillClientProvider client={new TillClient(engine.transport)}>
      <WorkspaceProvider initialId={workspaceId}>
        <PrefsProvider>
          <Probe workspaceId={workspaceId} />
        </PrefsProvider>
      </WorkspaceProvider>
    </TillClientProvider>,
  );
}

describe('the payment confirmation preference (D213, R19)', () => {
  afterEach(() => {
    window.localStorage.clear();
    resetPrefsModuleForTests();
  });

  it('asks by default, and "nicht mehr anzeigen" writes the preference for this workspace only', async () => {
    const engine = fakePrefsEngine();
    mount(engine);
    await waitFor(() => expect(engine.calls.some((c) => c.action === 'prefs_list')).toBe(true));
    expect(screen.getByTestId('confirm')).toHaveTextContent('true');
    await act(async () => suppress());
    await waitFor(() => expect(engine.get('ws_a', CONFIRM_POST_PREF)).toBe(false));
    expect(screen.getByTestId('confirm')).toHaveTextContent('false');
    expect(engine.get('ws_b', CONFIRM_POST_PREF)).toBeUndefined();
    expect(window.localStorage.getItem(`${CONFIRM_PREFERENCE_PREFIX}:ws_a`)).toBeNull();
  });

  it('imports the old browser answer once and clears it', async () => {
    window.localStorage.setItem(`${CONFIRM_PREFERENCE_PREFIX}:ws_a`, 'suppressed');
    const engine = fakePrefsEngine();
    mount(engine);
    await waitFor(() => expect(engine.get('ws_a', CONFIRM_POST_PREF)).toBe(false));
    expect(window.localStorage.getItem(`${CONFIRM_PREFERENCE_PREFIX}:ws_a`)).toBeNull();
    await waitFor(() => expect(screen.getByTestId('confirm')).toHaveTextContent('false'));
  });
});
