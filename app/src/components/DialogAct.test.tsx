import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { DialogAct } from './DialogAct';

describe('DialogAct, the act in the foot of a dialog', () => {
  it('not possible yet: it can be reached, says why on focus, and does nothing', async () => {
    const user = userEvent.setup();
    const onPress = vi.fn();
    render(<DialogAct why="Keine Position gewählt" onPress={onPress}>Stornieren</DialogAct>);
    const act = screen.getByRole('button', { name: 'Stornieren' });
    expect(act).toHaveAttribute('aria-disabled', 'true');
    await user.tab();
    expect(act).toHaveFocus();
    expect(act).toHaveAccessibleDescription('Keine Position gewählt');
    expect(screen.getByRole('tooltip')).toHaveClass('is-open');
    await user.click(act);
    await user.keyboard('{Enter}');
    expect(onPress).not.toHaveBeenCalled();
  });

  it('possible: it acts, and has no words of its own', async () => {
    const user = userEvent.setup();
    const onPress = vi.fn();
    render(<DialogAct why={null} onPress={onPress}>Stornieren</DialogAct>);
    const act = screen.getByRole('button', { name: 'Stornieren' });
    await user.click(act);
    expect(onPress).toHaveBeenCalledOnce();
    expect(act).not.toHaveAttribute('aria-disabled');
    expect(screen.getByRole('tooltip')).not.toHaveClass('is-open');
  });
});
