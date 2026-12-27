/** The steps of a page beside those of its arrangement: one line, one way back, the last one first. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DEMO, DEMO_PREF } from '../../../test-support/workspaceDemo';
import { I18nProvider } from '../../i18n';
import { useWorkspace } from './useWorkspace';

type Kit = ReturnType<typeof useWorkspace>;

function open(): () => Kit {
  let kit: Kit;
  function Page() {
    kit = useWorkspace(DEMO_PREF, DEMO);
    return <>{kit.line}</>;
  }
  render(
    <I18nProvider initialLocale="de-CH">
      <Page />
    </I18nProvider>,
  );
  return () => kit;
}
const undo = () => act(async () => void fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true }));

describe('did', () => {
  it('takes back the last step first, whichever of the two it was', async () => {
    const kit = open();
    const first = kit().now.fields[0]!;
    const back = vi.fn(async () => true);
    act(() => kit().pin(first, false));
    act(() => void kit().did('Preis geändert', back));
    expect(screen.getByText('Preis geändert')).toBeInTheDocument();
    await undo();
    expect(back).toHaveBeenCalledTimes(1);
    expect(kit().now.fields).not.toContain(first);
    await undo();
    await waitFor(() => expect(kit().now.fields[0]).toBe(first));
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('forgets a step that was refused after all, and every step of another record', async () => {
    const kit = open();
    const refused = vi.fn(async () => true);
    const other = vi.fn(async () => true);
    let drop = () => undefined as void;
    act(() => void kit().did('Eins', other));
    act(() => void (drop = kit().did('Zwei', refused)));
    act(() => drop());
    expect(screen.queryByText('Zwei')).toBeNull();
    act(() => kit().forget());
    await undo();
    expect(refused).not.toHaveBeenCalled();
    expect(other).not.toHaveBeenCalled();
  });
});
