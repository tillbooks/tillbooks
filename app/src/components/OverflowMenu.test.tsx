/**
 * OverflowMenu: the WAI-ARIA menu button keyboard model (D15/C2).
 *
 * D15/C2 names roving focus, Escape to close and click-outside as the requirement, so each of them
 * is asserted here rather than assumed. Keyboard behaviour that is not tested does not stay
 * working, and the Escape-returns-focus-to-the-trigger case is the one that silently regresses.
 */
import { describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { OverflowMenu, type OverflowMenuItem } from './OverflowMenu';

function items(overrides: Partial<OverflowMenuItem>[] = []): OverflowMenuItem[] {
  const base: OverflowMenuItem[] = [
    { key: 'archive', label: 'Archivieren', onSelect: vi.fn() },
    { key: 'duplicate', label: 'Duplizieren', onSelect: vi.fn() },
    { key: 'delete', label: 'Löschen', onSelect: vi.fn(), danger: true },
  ];
  return base.map((item, i) => ({ ...item, ...(overrides[i] ?? {}) }));
}

function renderMenu(list: OverflowMenuItem[] = items()) {
  render(
    <div>
      <button type="button">before</button>
      <OverflowMenu label="Aktionen für Konto 1020" items={list} />
    </div>,
  );
  return screen.getByRole('button', { name: 'Aktionen für Konto 1020' });
}

describe('OverflowMenu', () => {
  it('gives the trigger a real accessible name and the menu-button ARIA contract', () => {
    const trigger = renderMenu();
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens on click with the correct roles and marks itself expanded', async () => {
    const trigger = renderMenu();
    await userEvent.click(trigger);

    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const menu = screen.getByRole('menu');
    expect(menu).toHaveAttribute('aria-labelledby', trigger.id);
    expect(screen.getAllByRole('menuitem')).toHaveLength(3);
  });

  it('Enter opens the menu and puts focus on the FIRST item', async () => {
    const trigger = renderMenu();
    act(() => trigger.focus());
    await userEvent.keyboard('{Enter}');

    expect(screen.getByRole('menuitem', { name: 'Archivieren' })).toHaveFocus();
  });

  it('Space opens the menu and puts focus on the first item', async () => {
    const trigger = renderMenu();
    act(() => trigger.focus());
    await userEvent.keyboard(' ');

    expect(screen.getByRole('menuitem', { name: 'Archivieren' })).toHaveFocus();
  });

  it('ArrowDown opens at the first item, ArrowUp opens at the LAST', async () => {
    const trigger = renderMenu();
    act(() => trigger.focus());
    await userEvent.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'Archivieren' })).toHaveFocus();

    await userEvent.keyboard('{Escape}');
    await userEvent.keyboard('{ArrowUp}');
    expect(screen.getByRole('menuitem', { name: 'Löschen' })).toHaveFocus();
  });

  it('arrow keys move between items and wrap at both ends', async () => {
    const trigger = renderMenu();
    await userEvent.click(trigger);

    expect(screen.getByRole('menuitem', { name: 'Archivieren' })).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'Duplizieren' })).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'Löschen' })).toHaveFocus();

    // Wraps forward from the last item back to the first.
    await userEvent.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'Archivieren' })).toHaveFocus();
    // And backward from the first to the last.
    await userEvent.keyboard('{ArrowUp}');
    expect(screen.getByRole('menuitem', { name: 'Löschen' })).toHaveFocus();
  });

  it('Home and End jump to the first and last item', async () => {
    const trigger = renderMenu();
    await userEvent.click(trigger);

    await userEvent.keyboard('{End}');
    expect(screen.getByRole('menuitem', { name: 'Löschen' })).toHaveFocus();
    await userEvent.keyboard('{Home}');
    expect(screen.getByRole('menuitem', { name: 'Archivieren' })).toHaveFocus();
  });

  it('focus is ROVING: exactly one item is tabbable at a time', async () => {
    const trigger = renderMenu();
    await userEvent.click(trigger);

    const tabbable = () =>
      screen.getAllByRole('menuitem').filter((el) => el.getAttribute('tabindex') === '0');
    expect(tabbable()).toHaveLength(1);
    expect(tabbable()[0]).toHaveAccessibleName('Archivieren');

    await userEvent.keyboard('{ArrowDown}');
    expect(tabbable()).toHaveLength(1);
    expect(tabbable()[0]).toHaveAccessibleName('Duplizieren');
  });

  it('Escape closes the menu and returns focus TO THE TRIGGER, not the body', async () => {
    const trigger = renderMenu();
    await userEvent.click(trigger);
    await userEvent.keyboard('{ArrowDown}');

    await userEvent.keyboard('{Escape}');

    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
    expect(document.body).not.toHaveFocus();
  });

  it('a pointer press outside closes the menu without stealing focus back', async () => {
    const trigger = renderMenu();
    await userEvent.click(trigger);
    expect(screen.getByRole('menu')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'before' }));

    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger).not.toHaveFocus();
  });

  it('Tab closes the menu and lets focus move on', async () => {
    const trigger = renderMenu();
    await userEvent.click(trigger);

    await userEvent.tab();

    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('selecting an item runs its action, closes, and restores focus to the trigger', async () => {
    const list = items();
    const trigger = renderMenu(list);
    await userEvent.click(trigger);

    await userEvent.click(screen.getByRole('menuitem', { name: 'Duplizieren' }));

    expect(list[1].onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it('the destructive item sits LAST and is the only one carrying the danger variant', async () => {
    const trigger = renderMenu();
    await userEvent.click(trigger);

    const menuItems = screen.getAllByRole('menuitem');
    expect(menuItems[menuItems.length - 1]).toHaveAccessibleName('Löschen');
    expect(menuItems[menuItems.length - 1]).toHaveClass('btn--danger');
    expect(menuItems[0]).not.toHaveClass('btn--danger');
  });

  it('the danger colouring exists only once the menu is open', async () => {
    const trigger = renderMenu();
    expect(document.querySelector('.btn--danger')).toBeNull();

    await userEvent.click(trigger);
    expect(document.querySelector('.btn--danger')).not.toBeNull();
  });

  it('a disabled item stays focusable but does not fire', async () => {
    const list = items([{}, { disabled: true }]);
    const trigger = renderMenu(list);
    await userEvent.click(trigger);

    await userEvent.keyboard('{ArrowDown}');
    const disabledItem = screen.getByRole('menuitem', { name: 'Duplizieren' });
    expect(disabledItem).toHaveFocus();
    expect(disabledItem).toHaveAttribute('aria-disabled', 'true');

    await userEvent.click(disabledItem);
    expect(list[1].onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toBeInTheDocument();
  });

  it('clicking the trigger a second time closes the menu', async () => {
    const trigger = renderMenu();
    await userEvent.click(trigger);
    expect(screen.getByRole('menu')).toBeInTheDocument();

    await userEvent.click(trigger);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('a menu with no items disables the trigger rather than opening an empty popup', async () => {
    const trigger = renderMenu([]);
    expect(trigger).toBeDisabled();

    await userEvent.click(trigger);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('D180: a glyph sits beside the words, hidden from assistive tech; the label stays the name', async () => {
    const trigger = renderMenu(items([{ glyph: <svg data-testid="probe-glyph" /> }]));
    await userEvent.click(trigger);
    const item = screen.getByRole('menuitem', { name: 'Archivieren' });
    const glyph = screen.getByTestId('probe-glyph');
    expect(item).toContainElement(glyph);
    expect(glyph.parentElement).toHaveAttribute('aria-hidden', 'true');
  });

  it('D180: a checked group is menuitemradio with aria-checked, and the chosen one also shows a check', async () => {
    const pick = vi.fn();
    renderMenu([
      { key: 'tile', label: 'Kachel', checked: true, onSelect: pick },
      { key: 'card', label: 'Karte oben', checked: false, onSelect: pick, danger: false },
      { key: 'bar', label: 'Schmale Leiste', checked: false, onSelect: pick, danger: false },
    ]);
    await userEvent.click(screen.getByRole('button', { name: 'Aktionen für Konto 1020' }));
    expect(screen.queryAllByRole('menuitem')).toHaveLength(0);
    const chosen = screen.getByRole('menuitemradio', { name: 'Kachel' });
    expect(chosen).toHaveAttribute('aria-checked', 'true');
    expect(chosen.querySelector('.overflow-menu-check svg')).not.toBeNull();
    const other = screen.getByRole('menuitemradio', { name: 'Schmale Leiste' });
    expect(other).toHaveAttribute('aria-checked', 'false');
    expect(other.querySelector('.overflow-menu-check svg')).toBeNull();
    await userEvent.click(other);
    expect(pick).toHaveBeenCalledTimes(1);
  });
  it('A24.29: a menu of choices opens on the chosen one; a tick beside them is a checkbox, a letter jumps to its line', async () => {
    const pick = vi.fn();
    const items: OverflowMenuItem[] = [
      { key: 'kein', label: 'kein Zugang', checked: false, onSelect: () => pick('kein') },
      { key: 'lesen', label: 'lesen', checked: true, onSelect: () => pick('lesen') },
      { key: 'export', label: 'Export', tick: 'mixed', rule: true, onSelect: () => pick('export') },
    ];
    render(<OverflowMenu items={items} label="MWST" />);
    await userEvent.tab();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('menuitemradio', { name: 'lesen' })).toHaveFocus();
    const tick = screen.getByRole('menuitemcheckbox', { name: 'Export' });
    expect(tick).toHaveAttribute('aria-checked', 'mixed');
    expect(screen.getByRole('separator')).toBeInTheDocument();
    await userEvent.keyboard('e');
    expect(tick).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(pick).toHaveBeenCalledExactlyOnceWith('export');
  });

  it('a menu with words that would leave the window ends at its trigger, else it starts there', async () => {
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect');
    const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(180);
    try {
      rect.mockReturnValue(new DOMRect(window.innerWidth - 140, 30, 106, 36));
      const { unmount } = render(<OverflowMenu items={[{ key: 'a', label: 'Leere Rolle', onSelect: vi.fn() }]} label="Neue Rolle" triggerLabel="Neue Rolle" />);
      await userEvent.click(screen.getByRole('button', { name: 'Neue Rolle' }));
      expect(screen.getByRole('menu')).toHaveStyle({ right: '34px' });
      unmount();
      rect.mockReturnValue(new DOMRect(100, 30, 106, 36));
      render(<OverflowMenu items={[{ key: 'a', label: 'Leere Rolle', onSelect: vi.fn() }]} label="Neue Rolle" triggerLabel="Neue Rolle" />);
      await userEvent.click(screen.getByRole('button', { name: 'Neue Rolle' }));
      expect(screen.getByRole('menu')).toHaveStyle({ left: '100px' });
    } finally {
      rect.mockRestore();
      width.mockRestore();
    }
  });

  it('D261: a dense menu marks its list (32px rows under a fine pointer); the default keeps the 44px list', async () => {
    const { unmount } = render(<OverflowMenu label="Mehr für Übersicht" items={items()} dense />);
    await userEvent.click(screen.getByRole('button', { name: 'Mehr für Übersicht' }));
    expect(screen.getByRole('menu')).toHaveClass('overflow-menu-list--dense');
    unmount();
    renderMenu();
    await userEvent.click(screen.getByRole('button', { name: 'Aktionen für Konto 1020' }));
    expect(screen.getByRole('menu')).not.toHaveClass('overflow-menu-list--dense');
  });
});

describe('OverflowMenu in the overlay layer', () => {
  it('D324: a dense list opens below its trigger where its own rows fit, not above it for a taller guess', async () => {
    render(<OverflowMenu label="Mehr" dense items={Array.from({ length: 6 }, (_, i) => ({ key: String(i), label: `Zeile ${i}`, onSelect: () => {} }))} />);
    const trigger = screen.getByRole('button', { name: 'Mehr' });
    // 240 px of room below: six rows of 32 px fit, six of 44 px would not.
    const bottom = window.innerHeight - 240;
    trigger.getBoundingClientRect = () => ({ left: 400, right: 436, top: bottom - 36, bottom, width: 36, height: 36, x: 400, y: bottom - 36, toJSON: () => ({}) });
    await userEvent.click(trigger);
    expect(Number.parseFloat(screen.getByRole('menu').style.top)).toBeGreaterThanOrEqual(bottom);
  });

  it('opens its list under document.body, never inside a container with overflow: hidden', async () => {
    const user = userEvent.setup();
    render(
      <div data-testid="clip" style={{ overflow: 'hidden', height: 20 }}>
        <OverflowMenu label="Mehr" items={items()} />
      </div>,
    );
    await user.click(screen.getByRole('button', { name: 'Mehr' }));
    const list = screen.getByRole('menu');
    expect(list.closest('[data-testid="clip"]')).toBeNull();
    expect(list.parentElement).toBe(document.body);
    expect(list.style.position).toBe('fixed');
  });

  it('an item with a `cause` is off, says why, and stays reachable by the keyboard', async () => {
    const list = items([{ cause: 'Kein Recht: Zahlungen buchen' }]);
    await userEvent.click(renderMenu(list));
    const item = screen.getByRole('menuitem', { name: /^Archivieren/ });
    expect(item).toHaveFocus();
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(await screen.findByText('Kein Recht: Zahlungen buchen')).toBeInTheDocument();
    await userEvent.click(item);
    expect(list[0]!.onSelect).not.toHaveBeenCalled();
  });

  it('a scroll closes the menu at its trigger, and leaves the sheet of a phone open', async () => {
    render(<OverflowMenu label="Am Knopf" items={items()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Am Knopf' }));
    act(() => {
      document.dispatchEvent(new Event('scroll'));
    });
    expect(screen.queryByRole('menu')).toBeNull();
    render(<OverflowMenu label="Als Blatt" sheet items={items()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Als Blatt' }));
    act(() => {
      document.dispatchEvent(new Event('scroll'));
    });
    expect(screen.getByRole('menu')).toHaveClass('overflow-menu-list--sheet');
  });

  describe('below (opt-in): a long list under a button at the end of its content', () => {
    const at = (el: HTMLElement, bottom: number) => {
      el.getBoundingClientRect = () => ({ left: 40, right: 240, top: bottom - 36, bottom, width: 200, height: 36, x: 40, y: bottom - 36, toJSON: () => ({}) });
    };
    const long = (): OverflowMenuItem[] => Array.from({ length: 42 }, (_, i) => ({ key: `k${i}`, label: `Recht ${i + 1}`, detail: 'Automatisch', onSelect: vi.fn() }));

    it('never opens above its trigger: it stays below, as high as the room there, and makes that room where the window ends', async () => {
      render(<OverflowMenu label="Recht hinzufügen" triggerLabel="Recht hinzufügen" below plain items={long()} />);
      const trigger = screen.getByRole('button', { name: 'Recht hinzufügen' });
      const bottom = window.innerHeight - 60;
      at(trigger, bottom);
      await userEvent.click(trigger);
      // Room is made under the trigger first; the menu opens once the page has moved.
      const root = trigger.closest('.overflow-menu') as HTMLElement;
      expect(Number.parseFloat(root.style.marginBottom)).toBeGreaterThan(0);
      const list = await screen.findByRole('menu');
      expect(list).toHaveClass('overflow-menu-list--below', 'overflow-menu-list--plain');
      // Below the trigger: a top, never a bottom.
      expect(Number.parseFloat(list.style.top)).toBe(bottom + 4);
      expect(list.style.bottom).toBe('');
      // It ends inside the window and scrolls inside.
      expect(Number.parseFloat(list.style.top) + Number.parseFloat(list.style.maxHeight)).toBeLessThanOrEqual(window.innerHeight - 8);
      expect(list.style.overflowY).toBe('auto');
      // The room stays while the menu is open, and is given back when it closes.
      expect(Number.parseFloat(root.style.marginBottom)).toBeGreaterThan(0);
      expect(screen.getAllByRole('menuitem')).toHaveLength(42);
      await userEvent.keyboard('{Escape}');
      expect(root.style.marginBottom).toBe('');
    });

    it('closes on a scroll of the page, like every menu', async () => {
      render(<OverflowMenu label="Recht hinzufügen" triggerLabel="Recht hinzufügen" below items={long()} />);
      const trigger = screen.getByRole('button', { name: 'Recht hinzufügen' });
      at(trigger, 300);
      await userEvent.click(trigger);
      expect(Number.parseFloat(screen.getByRole('menu').style.top)).toBe(304);
      act(() => void document.dispatchEvent(new Event('scroll')));
      expect(screen.queryByRole('menu')).toBeNull();
    });

    it('without the prop a menu is placed as before: no room is made, no class, no cap of its own', async () => {
      const trigger = renderMenu();
      at(trigger, window.innerHeight - 300);
      await userEvent.click(trigger);
      const list = screen.getByRole('menu');
      expect(list).not.toHaveClass('overflow-menu-list--below');
      expect(list).not.toHaveClass('overflow-menu-list--plain');
      expect((trigger.closest('.overflow-menu') as HTMLElement).style.marginBottom).toBe('');
      expect(list.style.maxHeight).toBe('');
    });
  });

  describe('plain (opt-in): a drawn value menu', () => {
    const choice = (): OverflowMenuItem[] => [
      { key: 'm', label: 'Monatlich', checked: true, onSelect: vi.fn() },
      { key: 'q', label: 'Vierteljährlich', checked: false, onSelect: vi.fn() },
    ];
    it('draws the check at the END of the chosen entry and none before the words', async () => {
      render(<OverflowMenu label="Rhythmus" triggerLabel="Monatlich" plain items={choice()} />);
      await userEvent.click(screen.getByRole('button', { name: 'Rhythmus' }));
      const [on, off] = screen.getAllByRole('menuitemradio') as [HTMLElement, HTMLElement];
      expect(on).toHaveAttribute('aria-checked', 'true');
      expect(on.lastElementChild).toHaveClass('overflow-menu-check--end');
      expect(on.lastElementChild?.querySelector('svg')).not.toBeNull();
      expect(on.firstChild?.nodeType).toBe(Node.TEXT_NODE);
      expect(off.lastElementChild?.querySelector('svg')).toBeNull();
    });

    it('without the prop the check stands before the words, as everywhere', async () => {
      render(<OverflowMenu label="Rhythmus" triggerLabel="Monatlich" items={choice()} />);
      await userEvent.click(screen.getByRole('button', { name: 'Rhythmus' }));
      const on = screen.getAllByRole('menuitemradio')[0] as HTMLElement;
      expect(on.firstElementChild).toHaveClass('overflow-menu-check');
      expect(on.querySelector('.overflow-menu-check--end')).toBeNull();
    });
  });
});
