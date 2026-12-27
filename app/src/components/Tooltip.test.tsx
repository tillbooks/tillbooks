import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { createPortal } from 'react-dom';
import userEvent from '@testing-library/user-event';

import { Tooltip, TooltipPortalContext, tooltipConsumedEscape } from './Tooltip';

describe('Tooltip', () => {
  it('with nothing to say now it has no bubble and no description, and the trigger stays the same element', async () => {
    const page = (words: string | null) => <Tooltip content={words}><button type="button">Kabel</button></Tooltip>;
    const { container, rerender } = render(page(null));
    const trigger = screen.getByRole('button', { name: 'Kabel' });
    await userEvent.hover(trigger);
    expect(container.querySelector('[role=tooltip]')).toBeNull();
    expect(trigger).not.toHaveAttribute('aria-describedby');
    rerender(page('Kabel und Leitungen'));
    expect(screen.getByRole('button', { name: 'Kabel' })).toBe(trigger);
    expect(trigger).toHaveAccessibleDescription('Kabel und Leitungen');
  });

  it('oneLine and placement: one sentence below its trigger, wider than the usual bubble', () => {
    render(<Tooltip content="Der Kunde ist gesperrt: wähle einen Grund" placement="bottom" oneLine><button type="button">Bestätigen</button></Tooltip>);
    expect(screen.getByRole('tooltip')).toHaveClass('tooltip-bottom', 'tooltip--line');
  });

  it('ties the trigger to the description via aria-describedby (not the title attribute)', () => {
    render(
      <Tooltip content="Saldo je Konto">
        <button type="button" aria-label="Hilfe">
          i
        </button>
      </Tooltip>,
    );
    const trigger = screen.getByRole('button', { name: 'Hilfe' });
    const tip = screen.getByRole('tooltip');
    expect(tip).toHaveTextContent('Saldo je Konto');
    expect(trigger).toHaveAttribute('aria-describedby', tip.id);
    expect(trigger).not.toHaveAttribute('title');
  });

  it('D180: an Escape that closed an open bubble is marked for opt-in handlers and prevents nothing', () => {
    const seen: [boolean, boolean][] = [];
    render(
      <div
        onKeyDown={(event) => {
          if (event.key === 'Escape') seen.push([event.defaultPrevented, tooltipConsumedEscape(event)]);
        }}
      >
        <Tooltip content="Hinweis">
          <button type="button" aria-label="Hilfe">
            i
          </button>
        </Tooltip>
      </div>,
    );
    const trigger = screen.getByRole('button', { name: 'Hilfe' });
    act(() => { trigger.focus(); });
    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(screen.getByRole('tooltip')).not.toHaveClass('is-open');
    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(seen).toEqual([
      [false, true],
      [false, false],
    ]);
  });

  it('D180: where the engine knows :focus-visible, only keyboard focus opens the bubble, never a script focus()', () => {
    const realCss = (globalThis as { CSS?: unknown }).CSS;
    (globalThis as { CSS?: unknown }).CSS = { supports: (q: string) => q === 'selector(:focus-visible)', escape: (v: string) => v };
    let keyboard = false;
    const realMatches = Element.prototype.matches;
    const matches = vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector: string) {
      return selector === ':focus-visible' ? keyboard : realMatches.call(this, selector);
    });
    try {
      render(
        <Tooltip content="Hinweis">
          <button type="button" aria-label="Hilfe">
            i
          </button>
        </Tooltip>,
      );
      const trigger = screen.getByRole('button', { name: 'Hilfe' });
      const tip = () => screen.getByRole('tooltip');
      act(() => { trigger.focus(); });
      expect(tip()).not.toHaveClass('is-open');
      act(() => { trigger.blur(); });
      keyboard = true;
      act(() => { trigger.focus(); });
      expect(tip()).toHaveClass('is-open');
    } finally {
      matches.mockRestore();
      (globalThis as { CSS?: unknown }).CSS = realCss;
    }
  });

  it('reveals on keyboard focus and dismisses on Escape and blur', () => {
    render(
      <Tooltip content="Hinweis">
        <button type="button" aria-label="Hilfe">
          i
        </button>
      </Tooltip>,
    );
    const trigger = screen.getByRole('button', { name: 'Hilfe' });
    const tip = screen.getByRole('tooltip');
    expect(tip).not.toHaveClass('is-open');

    act(() => { trigger.focus(); });
    expect(tip).toHaveClass('is-open');

    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(tip).not.toHaveClass('is-open');

    act(() => { trigger.focus(); });
    act(() => { trigger.blur(); });
    expect(tip).not.toHaveClass('is-open');
  });
});

describe('Tooltip long press and portals', () => {
  it('a long press inside a portalled child of the trigger does not arm the tooltip', () => {
    vi.useFakeTimers();
    try {
      render(
        <Tooltip content="Code">
          <span>
            Trigger
            {createPortal(<input aria-label="Suche im Popover" />, document.body)}
          </span>
        </Tooltip>,
      );
      const field = screen.getByRole('textbox', { name: 'Suche im Popover' });
      fireEvent.pointerDown(field, { pointerType: 'touch', clientX: 0, clientY: 0 });
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(screen.getByRole('tooltip')).not.toHaveClass('is-open');
      const menu = fireEvent.contextMenu(field);
      expect(menu).toBe(true); // not prevented: the platform's own menu stays
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Tooltip with real user-event sequences (Ruhig 3 critic round 2)', () => {
  function Probe({ onClick }: { onClick: () => void }) {
    return (
      <Tooltip content="Zahlung buchen und Beleg verknüpfen">
        <button type="button" onClick={onClick}>
          Buchen
        </button>
      </Tooltip>
    );
  }

  it('hover, click, unhover: the bubble closes when the mouse leaves, even though the click focused the button', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(<Probe onClick={onClick} />);
    const button = screen.getByRole('button', { name: 'Buchen' });
    const tip = screen.getByRole('tooltip');
    await user.hover(button);
    expect(tip).toHaveClass('is-open', 'is-hoverable');
    await user.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(button).toHaveFocus();
    expect(tip).toHaveClass('is-open', 'is-hoverable');
    await user.unhover(button);
    expect(tip).not.toHaveClass('is-open');
  });

  it('a touch tap acts and opens no bubble, though it focuses the button', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(<Probe onClick={onClick} />);
    const button = screen.getByRole('button', { name: 'Buchen' });
    await user.pointer({ keys: '[TouchA]', target: button });
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('tooltip')).not.toHaveClass('is-open');
  });

  it('keyboard focus (Tab) opens a click-through bubble, and blur closes it', async () => {
    const user = userEvent.setup();
    render(<Probe onClick={() => {}} />);
    const tip = screen.getByRole('tooltip');
    await user.tab();
    expect(screen.getByRole('button', { name: 'Buchen' })).toHaveFocus();
    expect(tip).toHaveClass('is-open');
    expect(tip).not.toHaveClass('is-hoverable');
    await user.tab();
    expect(tip).not.toHaveClass('is-open');
  });
});

/**
 * D177: in the overlay layer (TooltipPortalContext) the component places the bubble itself. jsdom has no
 * layout, so the trigger's and the bubble's boxes are given here.
 */
describe('Tooltip beside its trigger stays inside the window vertically (12.12.2026)', () => {
  const box = (x: number, y: number, w: number, h: number) => ({ x, y, left: x, top: y, width: w, height: h, right: x + w, bottom: y + h, toJSON: () => ({}) }) as DOMRect;
  function open(placement: 'top' | 'bottom', trigger: DOMRect, bubble: DOMRect) {
    window.innerWidth = 1512;
    window.innerHeight = 982;
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.getAttribute('role') === 'tooltip' ? bubble : trigger;
    });
    render(
      <Tooltip content="Ansicht anpassen" placement={placement}>
        <button type="button">Zahnrad</button>
      </Tooltip>,
    );
    act(() => screen.getByRole('button', { name: 'Zahnrad' }).focus());
    const tip = screen.getByRole('tooltip', { hidden: true });
    spy.mockRestore();
    return tip;
  }

  it('above a trigger in the top bar it would leave the window: it opens below', () => {
    const tip = open('top', box(1263, 34, 28, 28), box(1221, -10, 112, 36));
    expect(tip).toHaveClass('tooltip-bottom');
    expect(tip).not.toHaveClass('tooltip-top');
  });

  it('above a trigger with room above: it stays above', () => {
    const tip = open('top', box(600, 400, 28, 28), box(558, 356, 112, 36));
    expect(tip).toHaveClass('tooltip-top');
  });

  it('below a trigger at the bottom edge: it opens above', () => {
    const tip = open('bottom', box(600, 940, 28, 28), box(558, 976, 112, 36));
    expect(tip).toHaveClass('tooltip-top');
  });

  it('with no room on either side it keeps the asked side', () => {
    window.innerHeight = 60;
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.getAttribute('role') === 'tooltip' ? box(0, -20, 112, 36) : box(20, 24, 28, 28);
    });
    render(
      <Tooltip content="Eng">
        <button type="button">Eng</button>
      </Tooltip>,
    );
    act(() => screen.getByRole('button', { name: 'Eng' }).focus());
    expect(screen.getByRole('tooltip', { hidden: true })).toHaveClass('tooltip-top');
    spy.mockRestore();
    window.innerHeight = 982;
  });
});

describe('Tooltip in the overlay layer (D177)', () => {
  const box = (x: number, y: number, w: number, h: number) => ({ x, y, left: x, top: y, width: w, height: h, right: x + w, bottom: y + h, toJSON: () => ({}) }) as DOMRect;
  function place(placement: 'top' | 'bottom' | 'left', align: 'center' | 'start', trigger: DOMRect, bubble: DOMRect) {
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.getAttribute('role') === 'tooltip' ? bubble : trigger;
    });
    render(
      <TooltipPortalContext.Provider value={true}>
        <Tooltip content="Konto wählen" placement={placement} align={align}>
          <button type="button">Buchen</button>
        </Tooltip>
      </TooltipPortalContext.Provider>,
    );
    act(() => screen.getByRole('button', { name: 'Buchen' }).focus());
    const tip = screen.getByRole('tooltip', { hidden: true });
    spy.mockRestore();
    return tip;
  }

  it('left: beside the trigger, vertically centred, 8px off it', () => {
    const tip = place('left', 'center', box(600, 300, 80, 20), box(0, 0, 200, 36));
    expect(tip.parentElement).toBe(document.body);
    expect(tip).toHaveClass('tooltip-left');
    expect(tip.style.left).toBe('392px');
    expect(tip.style.top).toBe('292px');
  });

  it('left without room on the left: above the trigger instead', () => {
    const tip = place('left', 'center', box(40, 300, 80, 20), box(0, 0, 200, 36));
    expect(tip).toHaveClass('tooltip-top');
    expect(tip.style.top).toBe('256px');
  });

  it('bottom + start: below the trigger, its left edge at the trigger\'s, wrapping instead of sliding left', () => {
    window.innerWidth = 1440;
    const tip = place('bottom', 'start', box(1290, 340, 72, 32), box(0, 0, 220, 18));
    expect(tip).toHaveClass('tooltip-bottom');
    expect(tip.style.top).toBe('380px');
    expect(tip.style.left).toBe('1290px');
    expect(tip.style.maxWidth).toBe('142px');
  });
});

describe('Tooltip that would be cut or covered lifts into the overlay layer (12.12.2026)', () => {
  const box = (x: number, y: number, w: number, h: number) => ({ x, y, left: x, top: y, width: w, height: h, right: x + w, bottom: y + h, toJSON: () => ({}) }) as DOMRect;
  const doc = document as unknown as { elementFromPoint?: (x: number, y: number) => Element | null };

  function open(top: (x: number) => 'bubble' | 'other') {
    window.innerWidth = 1512;
    window.innerHeight = 982;
    const other = document.createElement('main');
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.getAttribute('role') === 'tooltip' ? box(154, 314, 132, 40) : box(206, 358, 28, 24);
    });
    doc.elementFromPoint = (x) => (top(x) === 'bubble' ? document.querySelector('[role="tooltip"]') : other);
    const view = render(
      <nav style={{ overflow: 'hidden' }}>
        <Tooltip content="Mehr zu Bankkonten">
          <button type="button">Mehr</button>
        </Tooltip>
      </nav>,
    );
    act(() => screen.getByRole('button', { name: 'Mehr' }).focus());
    const tip = screen.getByRole('tooltip', { hidden: true });
    spy.mockRestore();
    delete doc.elementFromPoint;
    return { tip, nav: view.container.querySelector('nav') as HTMLElement };
  }

  it('cut at the rail edge (its right corners are under the page): it stands in the overlay layer, whole', () => {
    const { tip, nav } = open((x) => (x > 256 ? 'other' : 'bubble'));
    expect(tip).toHaveClass('tooltip--portal');
    expect(tip).toHaveClass('is-open');
    expect(nav.contains(tip)).toBe(false);
    expect(tip.parentElement).toBe(document.body);
    expect(tip.style.position).toBe('fixed');
    // The trigger still names it as its description.
    expect(screen.getByRole('button', { name: 'Mehr' })).toHaveAttribute('aria-describedby', tip.id);
  });

  it('whole and on top where it stands: it stays beside its trigger', () => {
    const { tip, nav } = open(() => 'bubble');
    expect(tip).not.toHaveClass('tooltip--portal');
    expect(nav.contains(tip)).toBe(true);
  });

  it('shut again, it is back beside its trigger', () => {
    const { nav } = open((x) => (x > 256 ? 'other' : 'bubble'));
    act(() => screen.getByRole('button', { name: 'Mehr' }).blur());
    const tip = screen.getByRole('tooltip', { hidden: true });
    expect(tip).not.toHaveClass('is-open');
    expect(nav.contains(tip)).toBe(true);
  });
});


describe('Tooltip placed against an ancestor (D276 fix: a tile figure opens its words under the whole tile)', () => {
  const box = (x: number, y: number, w: number, h: number) => ({ x, y, left: x, top: y, width: w, height: h, right: x + w, bottom: y + h, toJSON: () => ({}) }) as DOMRect;
  it('opens below the anchor ancestor, not below the trigger, so the tile\'s own next line stays readable', () => {
    window.innerWidth = 1512;
    window.innerHeight = 982;
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') === 'tooltip') return box(0, 0, 220, 36);
      if (this.classList.contains('tile')) return box(900, 300, 260, 140);
      return box(916, 340, 12, 24);
    });
    render(
      <section className="tile">
        <Tooltip content="4 Bankzeilen brauchen dich" placement="bottom" align="start" anchor=".tile">
          <button type="button">4</button>
        </Tooltip>
        <p>17 offen · 13 mit Vorschlag</p>
      </section>,
    );
    act(() => screen.getByRole('button', { name: '4' }).focus());
    const tip = screen.getByRole('tooltip', { hidden: true });
    spy.mockRestore();
    expect(tip.parentElement).toBe(document.body);
    expect(tip).toHaveClass('tooltip-bottom');
    expect(tip.style.top).toBe('448px');
    expect(tip.style.left).toBe('900px');
  });
});

describe('Tooltip while something is moved', () => {
  const shut = () => expect(screen.getByRole('tooltip', { hidden: true })).not.toHaveClass('is-open');
  const shows = () => expect(screen.getByRole('tooltip', { hidden: true })).toHaveClass('is-open');
  function setup() {
    render(
      <Tooltip content="Karte verschieben">
        <button type="button">Griff</button>
      </Tooltip>,
    );
    const wrap = screen.getByRole('button', { name: 'Griff' }).parentElement as HTMLElement;
    return { wrap, button: screen.getByRole('button', { name: 'Griff' }) };
  }
  const mouse = { pointerType: 'mouse' };

  it('closes once a pressed pointer travels, and a press alone leaves it open', () => {
    const { wrap, button } = setup();
    fireEvent.pointerEnter(wrap, mouse);
    shows();
    fireEvent.pointerDown(button, { ...mouse, buttons: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(button, { ...mouse, buttons: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(button, { ...mouse, buttons: 1, clientX: 12, clientY: 11 });
    shows();
    fireEvent.pointerMove(document.body, { ...mouse, buttons: 1, clientX: 40, clientY: 60 });
    shut();
  });

  it('stays closed over every trigger the moved thing passes, and opens again after the release', () => {
    const { wrap } = setup();
    fireEvent.pointerEnter(wrap, { ...mouse, buttons: 1 });
    shut();
    fireEvent.pointerLeave(wrap, { ...mouse, buttons: 1 });
    fireEvent.pointerEnter(wrap, { ...mouse, buttons: 0 });
    shows();
  });

  it('closes when the browser starts a drag of its own', () => {
    const { wrap } = setup();
    fireEvent.pointerEnter(wrap, mouse);
    shows();
    fireEvent.dragStart(document.body);
    shut();
  });
});
