/**
 * D216 W1 regression: the index hook must settle. The preference store answers a fresh array on every read, and
 * the first build kept the index in state from an effect keyed on that array: every render set state, which
 * rendered again ("Maximum update depth exceeded", 29'733 console errors in the round 4 render check).
 */
import { describe, expect, it } from 'vitest';
import { act } from '@testing-library/react';

import { useSettingsIndex } from './settings-index';
import { fakePrefsEngine, renderWithRail } from '../app/rail-test-kit';

let renders = 0;
function Probe() {
  renders += 1;
  const index = useSettingsIndex('ws_a', 'de-CH');
  return <p data-testid="n">{index.filter((e) => e.scope === 'person').length}</p>;
}

describe('useSettingsIndex (D216 W1)', () => {
  it('settles: a handful of renders once the preferences answered, the person preferences in the index', async () => {
    renders = 0;
    const view = renderWithRail(<Probe />, { workspaceId: 'ws_a', engine: fakePrefsEngine() });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(Number(view.getByTestId('n').textContent)).toBeGreaterThan(10);
    expect(renders).toBeLessThan(15);
  });
});
