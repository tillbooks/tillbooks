import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { MultiSelect, Select } from './Select';

const OPTIONS = [
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Bravo' },
  { value: 'c', label: 'Charlie', disabled: true },
];

describe('Select', () => {
  it('shows the selected label and opens a listbox of options on click', async () => {
    render(<Select value="b" onChange={() => {}} options={OPTIONS} ariaLabel="Letter" />);
    const trigger = screen.getByRole('combobox', { name: 'Letter' });
    expect(trigger).toHaveTextContent('Bravo');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    await userEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('option', { name: 'Alpha' })).toBeInTheDocument();
    // The selected option is marked, and it is the accent (aria-selected).
    expect(screen.getByRole('option', { name: 'Bravo' })).toHaveAttribute('aria-selected', 'true');
  });

  it('tickBefore: the list keeps a column for the tick before the words of every option', async () => {
    render(<Select value="b" onChange={() => {}} options={OPTIONS} ariaLabel="Letter" tickBefore />);
    await userEvent.click(screen.getByRole('combobox', { name: 'Letter' }));
    expect(screen.getByRole('listbox')).toHaveClass('select-pop--tick-before');
  });

  it('brings the chosen option into view once the open list has its height', async () => {
    const seen: string[] = [];
    const proto = Element.prototype as unknown as { scrollIntoView?: () => void };
    const before = proto.scrollIntoView;
    proto.scrollIntoView = function (this: HTMLElement) {
      seen.push(`${this.textContent}, list ${this.closest<HTMLElement>('[role=listbox]')?.style.maxHeight !== '' ? 'placed' : 'not placed'}`);
    };
    try {
      render(<Select value="b" onChange={() => {}} options={OPTIONS} ariaLabel="Letter" />);
      await userEvent.click(screen.getByRole('combobox', { name: 'Letter' }));
      expect(seen.at(-1)).toBe('Bravo, list placed');
    } finally {
      if (before === undefined) delete proto.scrollIntoView;
      else proto.scrollIntoView = before;
    }
  });

  it('commits the clicked option and closes', async () => {
    const onChange = vi.fn();
    render(<Select value="a" onChange={onChange} options={OPTIONS} ariaLabel="Letter" />);
    await userEvent.click(screen.getByRole('combobox', { name: 'Letter' }));
    await userEvent.click(screen.getByRole('option', { name: 'Alpha' }));
    expect(onChange).toHaveBeenCalledWith('a');
    expect(screen.queryByRole('option')).toBeNull(); // closed
  });

  it('a disabled option cannot be chosen', async () => {
    const onChange = vi.fn();
    render(<Select value="a" onChange={onChange} options={OPTIONS} ariaLabel="Letter" />);
    await userEvent.click(screen.getByRole('combobox', { name: 'Letter' }));
    await userEvent.click(screen.getByRole('option', { name: 'Charlie' }));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('drives selection from the keyboard: ArrowDown opens and moves, Enter commits', async () => {
    const onChange = vi.fn();
    render(<Select value="a" onChange={onChange} options={OPTIONS} ariaLabel="Letter" />);
    const trigger = screen.getByRole('combobox', { name: 'Letter' });
    trigger.focus();
    await userEvent.keyboard('{ArrowDown}'); // opens, active = a
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await userEvent.keyboard('{ArrowDown}'); // active = b (c is disabled and skipped)
    await userEvent.keyboard('{Enter}');
    expect(onChange).toHaveBeenCalledWith('b');
  });

  it('closes on Escape without committing', async () => {
    const onChange = vi.fn();
    render(<Select value="a" onChange={onChange} options={OPTIONS} ariaLabel="Letter" />);
    await userEvent.click(screen.getByRole('combobox', { name: 'Letter' }));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('option')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('renders a leading ungrouped option and grouped sections together', async () => {
    render(
      <Select
        value=""
        onChange={() => {}}
        options={[{ value: '', label: 'Default' }]}
        groups={[{ label: 'Team', options: [{ value: 't1', label: 'One' }] }]}
        ariaLabel="View"
      />,
    );
    await userEvent.click(screen.getByRole('combobox', { name: 'View' }));
    expect(screen.getByRole('option', { name: 'Default' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Team' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'One' })).toBeInTheDocument();
  });

  it('shows the placeholder when the value matches no option', () => {
    render(<Select value="" onChange={() => {}} options={OPTIONS} placeholder="Pick one" ariaLabel="Letter" />);
    expect(screen.getByRole('combobox', { name: 'Letter' })).toHaveTextContent('Pick one');
  });

  it('carries validation state (aria-invalid + aria-describedby)', () => {
    render(
      <>
        <Select value="a" onChange={() => {}} options={OPTIONS} ariaLabel="Letter" invalid describedBy="err" />
        <span id="err">Required</span>
      </>,
    );
    const trigger = screen.getByRole('combobox', { name: 'Letter' });
    expect(trigger).toHaveAttribute('aria-invalid', 'true');
    expect(trigger).toHaveAccessibleDescription('Required');
  });

  it('Escape on an open list is not seen by an ancestor (does not close a drawer)', async () => {
    const onAncestorEscape = vi.fn();
    render(
      <div onKeyDown={(e) => e.key === 'Escape' && onAncestorEscape()}>
        <Select value="a" onChange={() => {}} options={OPTIONS} ariaLabel="Letter" />
      </div>,
    );
    await userEvent.click(screen.getByRole('combobox', { name: 'Letter' }));
    await userEvent.keyboard('{Escape}'); // closes the list only
    expect(screen.queryByRole('option')).toBeNull();
    expect(onAncestorEscape).not.toHaveBeenCalled();
  });
});

describe('MultiSelect (the Einstellungen redesign, 18.11.2026)', () => {
  it('shows its short label, ticks several options in the order of the list, and stays open while ticking', async () => {
    const onChange = vi.fn();
    const { rerender } = render(<MultiSelect values={['b']} onChange={onChange} options={OPTIONS.slice(0, 2)} ariaLabel="Letters" displayLabel="1 von 2" />);
    const trigger = screen.getByRole('combobox', { name: 'Letters' });
    expect(trigger).toHaveTextContent('1 von 2');
    await userEvent.click(trigger);
    expect(screen.getByRole('listbox', { name: 'Letters' })).toHaveAttribute('aria-multiselectable', 'true');
    expect(screen.getByRole('option', { name: 'Bravo' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('option', { name: 'Alpha' })).toHaveAttribute('aria-selected', 'false');
    await userEvent.click(screen.getByRole('option', { name: 'Alpha' }));
    expect(onChange).toHaveBeenLastCalledWith(['a', 'b']);
    expect(screen.getByRole('listbox', { name: 'Letters' })).toBeInTheDocument();
    rerender(<MultiSelect values={['a', 'b']} onChange={onChange} options={OPTIONS.slice(0, 2)} ariaLabel="Letters" displayLabel="2 von 2" />);
    await userEvent.keyboard('{Enter}');
    expect(onChange).toHaveBeenLastCalledWith(['b']);
  });
});

describe('where the list opens (brand/DESIGN.md, Dropdowns)', () => {
  afterEach(() => vi.restoreAllMocks());
  /** The trigger 40px tall at `top` in a window 768px tall; the list `tall` px by itself. */
  const openAt = async (top: number, tall: number) => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.getAttribute('role') === 'combobox' ? new DOMRect(10, top, 200, 40) : new DOMRect(0, 0, 0, 0);
    });
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
      return this.getAttribute('role') === 'listbox' ? tall : 0;
    });
    render(<Select value="a" onChange={() => {}} options={OPTIONS} ariaLabel="Letter" />);
    await userEvent.click(screen.getByRole('combobox', { name: 'Letter' }));
    return screen.getByRole('listbox', { name: 'Letter' }).style;
  };

  it('below, inside the room that is there, also where there is more above', async () => {
    const style = await openAt(540, 900);
    expect([style.top, style.bottom, style.maxHeight]).toEqual(['584px', '', '176px']);
  });
  it('below when a short list fits, however little room there is', async () => {
    expect((await openAt(620, 90)).top).toBe('664px');
  });
  it('above only without useful room below', async () => {
    const style = await openAt(700, 900);
    expect([style.top, style.bottom]).toEqual(['', '72px']);
  });
});
