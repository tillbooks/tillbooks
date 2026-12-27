/**
 * The shared Select: a modern, styled replacement for a native `<select>`.
 *
 * WHY A CUSTOM CONTROL AND NOT `<select className="field">`. CSS can style a native select's CLOSED
 * trigger, but the OPEN option list is painted by the operating system: on macOS that is the blue
 * 1990s popup the owner flagged. There is no CSS hook for it. The only way to a modern dropdown is to
 * render the list ourselves, so this is a button trigger (styled like a `.field`) plus a listbox
 * popover we own, in the Brass palette.
 *
 * WHY THE POPOVER IS PORTALED. A dropdown that renders in place is clipped by any `overflow` ancestor,
 * and two of the first consumers sit in one: the environment switcher lives in the rail
 * (`overflow: hidden`) and form selects live in scrolling drawers. So the listbox is portaled to
 * <body> and positioned against the trigger's viewport rect, and it repositions on scroll and resize. It opens BELOW:
 * near the bottom edge the page first moves up by what the list is short of (`scrollForRoom`), then the list scrolls
 * inside the room there is, and only where the page cannot give a few rows does it flip above (the rail-footer switcher).
 *
 * ACCESSIBILITY is the WAI-ARIA "select-only combobox" pattern: the trigger is `role="combobox"` with
 * `aria-haspopup="listbox"`, `aria-expanded` and `aria-activedescendant`; the popover is a
 * `role="listbox"` of `role="option"` rows. Focus never leaves the trigger, so there is no focus trap
 * to manage. Keyboard: Up/Down/Home/End move the active option (opening the list if closed),
 * Enter/Space select it, Escape closes, Tab closes and moves on, printable characters type-ahead.
 *
 * API is deliberately close to a native select (`value` / `onChange` / `options`) so a migration off
 * `<select>` is mechanical. `groups` renders optgroup-style sections; pass one of `options`/`groups`.
 *
 * `MultiSelect` (the Einstellungen redesign, 18.11.2026: the agent's areas as one control, "6 von 10") is the
 * same control choosing several values: the listbox is `aria-multiselectable`, a click or Enter/Space ticks
 * or unticks the active option and the list stays open, and the closed trigger shows `displayLabel`.
 */
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { ChevronDownGlyph } from './icons';
import { KeptGone } from './keptGone';
import { scrollForRoom } from '../lib/scrollForRoom';
import { onFontsLoaded, widestText } from '../lib/textWidth';
import { KEEP_IN_VIEW_MARGIN, useKeepInView } from '../lib/useKeepInView';
import { CheckGlyph } from './states/glyphs';

export interface SelectOption {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean;
  /** D215: a second, dim line under the label (a rule's match: "Hausbank, Geld raus"). */
  readonly hint?: string;
  /** Drawn in the open list in place of the label (a value made of two parts); the label stays its name. */
  readonly content?: React.ReactNode;
}

export interface SelectGroup {
  readonly label: string;
  readonly options: readonly SelectOption[];
}

export interface SelectProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly options?: readonly SelectOption[];
  readonly groups?: readonly SelectGroup[];
  /** Shown on the trigger when `value` matches no option. */
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly id?: string;
  readonly ariaLabel?: string;
  /** Composed onto the trigger wrapper, e.g. a width utility. */
  readonly className?: string;
  /** Form validation: marks the trigger invalid (aria-invalid) so it can carry an error state. */
  readonly invalid?: boolean;
  /** id(s) of the element(s) that describe this control (aria-describedby), e.g. an error message. */
  readonly describedBy?: string;
  /** Fired when focus leaves the trigger (e.g. to run a blur-time validation). */
  readonly onBlur?: () => void;
  /** Marks the control required (aria-required) where a form gates submit on a chosen value. */
  readonly required?: boolean;
  /** D195: the list may be wider than its trigger (a narrow table cell); in px. */
  readonly popMinWidth?: number;
  /** D195: what the closed trigger shows instead of the chosen option's label (a short form of it); the list keeps the full labels. */
  readonly displayLabel?: string;
  /** D215: a small glyph inside the closed trigger, before its value (the rule's filled star). Decorative. */
  readonly leading?: React.ReactNode;
  /** D216 X2: told when the list opens and closes (a tooltip around the field stays closed while it shows). */
  readonly onOpenChange?: (open: boolean) => void;
  /**
   * Judge round 4 (E3): the closed field is as wide as its LONGEST option, so its value is never cut while the field
   * has room and it keeps its width when the choice changes (a settings row measures it to decide its layout).
   */
  readonly fitLongest?: boolean;
  /**
   * Hub judge r5: with no value chosen, the list opens with no option highlighted (hover or the arrow keys pick one),
   * so an open "wählen" never reads as preselected. Off by default: the first option is active, as before.
   */
  readonly noActiveWhileEmpty?: boolean;
  /** The tick stands before the words, in a column of its own that is kept for every option (the lists of `ChoiceCell`). */
  readonly tickBefore?: boolean;
  /** Internal: set by `MultiSelect`, never passed by a caller of `Select`. */
  readonly multiple?: { readonly values: readonly string[]; readonly onChange: (values: string[]) => void };
}

export interface MultiSelectProps extends Omit<SelectProps, 'value' | 'onChange' | 'multiple'> {
  /** The chosen values, in any order. */
  readonly values: readonly string[];
  /** Called with the new choice, in the order of `options`. */
  readonly onChange: (values: string[]) => void;
}

/** The tallest an open list gets, the air between it and its trigger, and the room below that is still a list. */
const POP_MAX = 360;
const POP_GAP = 4;
const POP_USEFUL = 160;

const NO_CHANGE = () => undefined;

/** The shared dropdown choosing several values: opens below its trigger, ticks stay open (see the header). */
export function MultiSelect({ values, onChange, ...rest }: MultiSelectProps) {
  return <Select {...rest} value="" onChange={NO_CHANGE} multiple={{ values, onChange }} />;
}

interface PopPosition {
  readonly left: number;
  readonly width: number;
  readonly maxHeight: number;
  readonly anchor: { edge: 'top'; px: number } | { edge: 'bottom'; px: number };
}

function flatten(options?: readonly SelectOption[], groups?: readonly SelectGroup[]): SelectOption[] {
  // Ungrouped options render first (e.g. a built-in "default" row), then the groups.
  return [...(options ?? []), ...(groups ?? []).flatMap((g) => [...g.options])];
}

export function Select({
  value,
  onChange,
  options,
  groups,
  placeholder,
  disabled = false,
  id,
  ariaLabel,
  className,
  invalid = false,
  describedBy,
  onBlur,
  required = false,
  popMinWidth,
  displayLabel,
  leading,
  multiple,
  onOpenChange,
  fitLongest = false,
  noActiveWhileEmpty = false,
  tickBefore = false,
}: SelectProps) {
  const [open, setOpen] = useState(false);
  // D216 X2: the host's tooltip around the field closes while the list shows (it would cover the list).
  const reported = useRef(false);
  useEffect(() => {
    if (reported.current === open) return;
    reported.current = open;
    onOpenChange?.(open);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const [activeValue, setActiveValue] = useState<string | null>(value);
  const [pos, setPos] = useState<PopPosition | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // Placed from the trigger rect on the way in; the shared clamp is the net for both axes.
  useKeepInView(listRef, open && pos !== null, triggerRef);
  const typeaheadRef = useRef<{ buffer: string; at: number }>({ buffer: '', at: 0 });
  const reactId = useId();
  // Prefix the generated id so this control's ids (and its portaled option ids) can never equal a
  // bare React `useId()` value elsewhere. Without this, a portal that outlives a test by a tick can
  // collide with another element's `aria-describedby` target and redirect its accessible description.
  const baseId = id ?? `till-select-${reactId}`;
  const listboxId = `${baseId}-listbox`;

  const flat = useMemo(() => flatten(options, groups), [options, groups]);
  const selectable = useMemo(() => flat.filter((o) => o.disabled !== true), [flat]);
  const isChosen = (v: string) => (multiple !== undefined ? multiple.values.includes(v) : v === value);
  const selected = multiple !== undefined ? undefined : flat.find((o) => o.value === value);
  const keptGone = useContext(KeptGone);
  const gone = selected === undefined && multiple === undefined && value !== '' ? keptGone : null;
  const triggerLabel =
    multiple !== undefined
      ? (displayLabel ?? flat.filter((o) => isChosen(o.value)).map((o) => o.label).join(', ')) || (placeholder ?? '')
      : ((selected !== undefined ? (displayLabel ?? selected.label) : undefined) ?? gone ?? placeholder ?? '');
  const optionId = (v: string) => `${baseId}-opt-${flat.findIndex((o) => o.value === v)}`;

  // Position the portaled popover below the trigger, above it only without useful room below (see the header).
  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return undefined;
    }
    const list = listRef.current;
    // Its own height, unplaced and uncapped; 0 without layout (jsdom), where the tallest is assumed.
    const natural = list === null || list.scrollHeight === 0 ? POP_MAX : list.scrollHeight + list.offsetHeight - list.clientHeight;
    const wanted = Math.min(POP_MAX, natural);
    const roomBelow = (r: DOMRect) => window.innerHeight - r.bottom - POP_GAP - KEEP_IN_VIEW_MARGIN;
    const compute = () => {
      const el = triggerRef.current;
      if (el === null) return;
      const r = el.getBoundingClientRect();
      const below = roomBelow(r);
      const above = r.top - POP_GAP - KEEP_IN_VIEW_MARGIN;
      const placeBelow = below >= Math.min(wanted, POP_USEFUL) || below >= above;
      setPos({
        left: r.left,
        width: r.width,
        maxHeight: Math.max(140, Math.min(POP_MAX, placeBelow ? below : above)),
        anchor: placeBelow
          ? { edge: 'top', px: r.bottom + POP_GAP }
          : { edge: 'bottom', px: window.innerHeight - r.top + POP_GAP },
      });
    };
    const trigger = triggerRef.current;
    const room = trigger === null ? wanted : roomBelow(trigger.getBoundingClientRect());
    const giveBack = trigger !== null && room < wanted ? scrollForRoom(trigger, wanted - room, Math.min(wanted, POP_USEFUL) - room) : undefined;
    compute();
    window.addEventListener('scroll', compute, true);
    window.addEventListener('resize', compute);
    return () => {
      giveBack?.();
      window.removeEventListener('scroll', compute, true);
      window.removeEventListener('resize', compute);
    };
  }, [open]);

  // Judge round 4 (E3, `fitLongest`): measure every option's label in the value's own type, once per option set; the
  // value takes the widest as its minimum width. The probes stay out of the page: one put into it restyles all of it
  // (`lib/textWidth`). Without layout (jsdom) every width reads 0 and nothing is set.
  const valueRef = useRef<HTMLSpanElement>(null);
  const [fitWidth, setFitWidth] = useState<number | null>(null);
  const labelsKey = fitLongest && multiple === undefined ? flat.map((o) => o.label).join('\u0000') : '';
  useLayoutEffect(() => {
    const el = valueRef.current;
    if (labelsKey === '' || el === null) {
      setFitWidth(null);
      return undefined;
    }
    const measure = () => {
      const widest = widestText(el, labelsKey.split('\u0000'));
      setFitWidth(widest > 0 ? Math.ceil(widest) + 1 : null);
    };
    measure();
    // Measured before a web font arrived: measured again with it.
    return onFontsLoaded(measure);
  }, [labelsKey]);

  // Judge round 4 (all Selects): the open list is at least as wide as its longest option and never narrower than its
  // field; it stays inside the window, shifted left from the field's edge only when it would run past the right one.
  const [popLeft, setPopLeft] = useState<number | null>(null);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!open || pos === null || list === null) {
      setPopLeft(null);
      return;
    }
    const w = list.getBoundingClientRect().width;
    setPopLeft(w > 0 ? Math.max(8, Math.min(pos.left, window.innerWidth - w - 8)) : null);
  }, [open, pos]);

  // Close on outside click.
  useEffect(() => {
    if (!open) return undefined;
    const onDocument = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) === true) return;
      if (listRef.current?.contains(target) === true) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', onDocument);
    return () => document.removeEventListener('mousedown', onDocument);
  }, [open]);

  // Seed the active option from the current value each time the list opens.
  useEffect(() => {
    if (!open) return;
    const first = multiple !== undefined ? selectable.find((o) => multiple.values.includes(o.value))?.value : value;
    setActiveValue(
      first !== undefined && first !== '' && selectable.some((o) => o.value === first) ? first : noActiveWhileEmpty ? null : (selectable[0]?.value ?? null),
    );
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep the active option scrolled into view. `scrollIntoView` is guarded because jsdom (the test
  // DOM) does not implement it, and a raw call would throw.
  // Once the list has its place, and with it its height: before that there is nothing to scroll.
  const placed = pos !== null;
  useEffect(() => {
    if (!open || !placed || activeValue === null || listRef.current === null) return;
    const el = listRef.current.querySelector<HTMLElement>(`[data-value="${CSS.escape(activeValue)}"]`);
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [open, placed, activeValue]);

  const commit = useCallback(
    (v: string) => {
      if (multiple !== undefined) {
        // A tick keeps the list open: the person may choose several before leaving it.
        const next = multiple.values.includes(v) ? multiple.values.filter((x) => x !== v) : [...multiple.values, v];
        multiple.onChange(flat.map((o) => o.value).filter((x) => next.includes(x)));
        triggerRef.current?.focus();
        return;
      }
      onChange(v);
      setOpen(false);
      triggerRef.current?.focus();
    },
    [onChange, multiple, flat],
  );

  const moveActive = useCallback(
    (delta: number) => {
      if (selectable.length === 0) return;
      const currentIndex = activeValue === null ? -1 : selectable.findIndex((o) => o.value === activeValue);
      const next =
        currentIndex === -1
          ? delta > 0
            ? 0
            : selectable.length - 1
          : (currentIndex + delta + selectable.length) % selectable.length;
      setActiveValue(selectable[next].value);
    },
    [activeValue, selectable],
  );

  const typeahead = useCallback(
    (char: string) => {
      const now = Date.now();
      const state = typeaheadRef.current;
      state.buffer = now - state.at > 700 ? char : state.buffer + char;
      state.at = now;
      const match = selectable.find((o) => o.label.toLowerCase().startsWith(state.buffer.toLowerCase()));
      if (match !== undefined) setActiveValue(match.value);
    },
    [selectable],
  );

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (disabled) return;
      const key = event.key;
      if (!open) {
        if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(key)) {
          event.preventDefault();
          setOpen(true);
        } else if (key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
          setOpen(true);
          typeahead(key);
        }
        return;
      }
      switch (key) {
        case 'ArrowDown': event.preventDefault(); moveActive(1); break;
        case 'ArrowUp': event.preventDefault(); moveActive(-1); break;
        case 'Home': event.preventDefault(); if (selectable[0]) setActiveValue(selectable[0].value); break;
        case 'End': event.preventDefault(); if (selectable.length) setActiveValue(selectable[selectable.length - 1].value); break;
        case 'Enter':
        case ' ':
          event.preventDefault();
          if (activeValue !== null) commit(activeValue);
          break;
        case 'Escape':
          event.preventDefault();
          // Do NOT let this Escape reach a focus-trap ancestor (DetailDrawer / Modal): closing the
          // open listbox must not also close the drawer the Select sits in.
          event.stopPropagation();
          setOpen(false);
          break;
        case 'Tab': setOpen(false); break;
        default:
          if (key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) typeahead(key);
      }
    },
    [disabled, open, moveActive, selectable, activeValue, commit, typeahead],
  );

  const renderOption = (o: SelectOption) => (
    <div
      key={o.value}
      id={optionId(o.value)}
      role="option"
      aria-selected={isChosen(o.value)}
      aria-disabled={o.disabled === true || undefined}
      aria-label={o.content !== undefined ? o.label : undefined}
      data-value={o.value}
      data-active={o.value === activeValue || undefined}
      className="select-option"
      onMouseEnter={() => o.disabled !== true && setActiveValue(o.value)}
      onClick={() => o.disabled !== true && commit(o.value)}
    >
      {o.content !== undefined ? (
        o.content
      ) : o.hint !== undefined && o.hint !== '' ? (
        <span className="select-option-text">
          <span className="select-option-label">{o.label}</span>
          <span className="select-option-hint">{o.hint}</span>
        </span>
      ) : (
        <span className="select-option-label">{o.label}</span>
      )}
      {isChosen(o.value) && (
        // The icon set's check, not a text dingbat from a fallback font (K-37); the SVG is the flex item.
        <CheckGlyph className="select-check" size={16} />
      )}
    </div>
  );

  // The listbox sits on the top tier of the overlay scale (K-28, D137), stated here on the portaled
  // node itself so a select inside a drawer, a dialog or the feedback dialog always opens above them.
  const popStyle: React.CSSProperties =
    pos === null
      ? { position: 'fixed', top: 0, left: 0, width: 'max-content', maxWidth: 'calc(100vw - 16px)', zIndex: 'var(--t-z-listbox)' }
      : {
          position: 'fixed',
          zIndex: 'var(--t-z-listbox)',
          left: popLeft ?? (popMinWidth !== undefined && popMinWidth > pos.width ? Math.max(8, Math.min(pos.left, window.innerWidth - popMinWidth - 8)) : pos.left),
          width: 'max-content',
          minWidth: Math.max(pos.width, popMinWidth ?? 0),
          maxWidth: 'calc(100vw - 16px)',
          maxHeight: pos.maxHeight,
          ...(pos.anchor.edge === 'top' ? { top: pos.anchor.px } : { bottom: pos.anchor.px }),
        };

  return (
    <div className={`select${className !== undefined ? ` ${className}` : ''}`}>
      <button
        type="button"
        id={baseId}
        ref={triggerRef}
        className="select-trigger"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listboxId}
        aria-activedescendant={open && activeValue !== null ? optionId(activeValue) : undefined}
        aria-label={ariaLabel}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        aria-required={required || undefined}
        disabled={disabled}
        onClick={() => !disabled && setOpen((v) => !v)}
        onKeyDown={onKeyDown}
        onBlur={onBlur}
      >
        {leading !== undefined && (
          <span className="select-leading" aria-hidden="true">
            {leading}
          </span>
        )}
        <span
          ref={valueRef}
          className={`select-value${selected === undefined && multiple === undefined && gone === null ? ' select-value--placeholder' : ''}`}
          style={fitWidth !== null ? { minWidth: fitWidth } : undefined}
        >
          {triggerLabel}
        </span>
        <ChevronDownGlyph className="select-caret" size={16} />
      </button>
      {open &&
        createPortal(
          <div
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            aria-multiselectable={multiple !== undefined || undefined}
            className={tickBefore ? 'select-pop select-pop--tick-before panel' : 'select-pop panel'}
            ref={listRef}
            style={popStyle}
          >
            {(options ?? []).map(renderOption)}
            {(groups ?? []).map((g, i) => (
              <div key={`${i}:${g.label}`} role="group" aria-label={g.label !== '' ? g.label : undefined} className="select-group">
                {g.label !== '' && (
                  <div className="select-group-label" aria-hidden="true">
                    {g.label}
                  </div>
                )}
                {g.options.map(renderOption)}
              </div>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}
