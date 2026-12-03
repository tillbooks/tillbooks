/**
 * D216 W5: "Unten" in the Bank detail position works, every one of the four positions is reachable from the area,
 * and a blocked choice is visibly disabled with its reason. Synthetic sizes only.
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';

import { I18nProvider } from '../../i18n';
import { DetailArea } from './DetailArea';
import { BOTTOM_AREA_NEEDS, DIVIDER_PX, LIST_MIN, edgeForRoom } from './useDetailLayout';

const area = (extra: Partial<Parameters<typeof DetailArea>[0]> = {}) =>
  render(
    <I18nProvider>
      <DetailArea
        id="a1"
        lineId="bt_1"
        edge="right"
        size={360}
        titleId="t1"
        facts={null}
        onDock={() => {}}
        onClose={() => {}}
        onHeaderPointerDown={() => {}}
        dragging={false}
        {...extra}
      >
        <span>Inhalt</span>
      </DetailArea>
    </I18nProvider>,
  );

describe('D216 W5: the detail position', () => {
  it('"Unten" holds in a laptop window: the area needs only its own minimum height beside the list', () => {
    expect(BOTTOM_AREA_NEEDS).toBe(200);
    // A 13-inch window leaves the workspace about 420px: the bottom used to fall back to the right there.
    expect(edgeForRoom('bottom', { width: 1100, height: 420 })).toBe('bottom');
    // Only a room that cannot give the list its minimum and the area its minimum docks right for now.
    const short = LIST_MIN.bottom + DIVIDER_PX + BOTTOM_AREA_NEEDS - 1;
    expect(edgeForRoom('bottom', { width: 1100, height: short })).toBe('right');
    expect(edgeForRoom('right', { width: 1100, height: 300 })).toBe('right');
  });

  it('all four positions as icons with their words; picking one writes it', () => {
    const onPlace = vi.fn();
    area({ position: 'right', onPlace });
    const dock = screen.getByRole('radiogroup', { name: 'Position der Details' });
    const names = within(dock).getAllByRole('radio').map((r) => r.getAttribute('aria-label'));
    expect(names).toEqual(['In der Zeile', 'Rechts', 'Unten', 'Automatisch']);
    expect(within(dock).getByRole('radio', { name: 'Rechts' })).toBeChecked();
    fireEvent.click(within(dock).getByRole('radio', { name: 'In der Zeile' }));
    expect(onPlace).toHaveBeenCalledWith('inline');
    fireEvent.click(within(dock).getByRole('radio', { name: 'Unten' }));
    expect(onPlace).toHaveBeenCalledWith('bottom');
  });

  it('a blocked "Unten" is visibly disabled, says why, and picking it changes nothing', () => {
    const onPlace = vi.fn();
    area({ position: 'right', onPlace, bottomBlocked: true });
    const bottom = screen.getByRole('radio', { name: 'Unten' });
    expect(bottom).toHaveAttribute('aria-disabled', 'true');
    expect(bottom).toHaveAccessibleDescription(/Zu wenig Höhe/);
    fireEvent.click(bottom);
    expect(onPlace).not.toHaveBeenCalled();
  });
});
