/**
 * Segmented: pick exactly one of 2 to 5 sibling values that shape the same view (K-11, D137).
 *
 * Zeitraum Monat / Jahr, Liste / Board, the export format: a small, closed set where every option is
 * worth seeing at once. It replaces the hand-rolled "one of N" families (`.rv-seg`, the period
 * toggles, the kind pickers) that disagreed on height, selection treatment and ARIA.
 *
 * What it settles:
 *   - **A radio group, not tabs and not toggle buttons.** `role="radiogroup"` with one `role="radio"`
 *     per value and `aria-checked`, per the APG radio group: one Tab stop (roving tabindex), the arrow
 *     keys move AND select with wraparound, Home and End jump to the ends. A value is a choice, not a
 *     view of a record; that is what `Tabs` is for.
 *   - **A neutral raise, never the accent.** The chosen segment lifts off a `--t-bg-soft` track as
 *     `--t-bg-elev` with the control shadow and a hairline. The accent stays for the nav pill, the
 *     selected row and the one primary action; a segmented control on the same screen as "Buchen"
 *     must not compete with it (the owner's exemption, D137).
 *   - **32px, equal widths.** The track is 32px in both densities (the D116 dense band) and every
 *     segment takes the same width, so the chosen one does not change the control's shape.
 *   - **Six or more values are a `Select`**, not a wider strip. The component renders what it is given;
 *     the rule is the caller's, stated here so it is read before a sixth option is added.
 *   - **An icon where one icon carries the meaning** (D214 point 8, `settings.choice_style`): an option with
 *     an `icon` draws only its glyph; its word is the segment's accessible name and its tooltip, on hover,
 *     on keyboard focus and on a long press. The caller decides which choices an icon may stand for (a
 *     sun, a moon and a screen for the colour scheme); a choice without one unambiguous glyph keeps its
 *     word. The glyph comes from `components/icons`, never a new drawing here.
 *
 * Controlled: the caller owns `value` and changes it in `onChange`.
 */
import { useId, useRef, type KeyboardEvent, type ReactNode, type Ref } from 'react';

import { Tooltip } from './Tooltip';
import './Segmented.css';

export interface SegmentedOption<V extends string = string> {
  /** The value reported to `onChange`; also the React key. */
  value: V;
  /** The visible label, already translated by the caller. With `icon`, the accessible name and the tooltip. */
  label: string;
  /** D214 point 8: the glyph that stands for the label (from `components/icons`); the word moves to hover. */
  icon?: ReactNode;
  /** D216 B1: a count after the word, muted, without brackets ("Gutschriften 3"), one style with the tabs. */
  count?: number;
  /** D195: this one segment cannot be chosen now; it stays focusable and says why in `reason` (its title). */
  disabled?: boolean;
  reason?: string;
}

export interface SegmentedProps<V extends string = string> {
  /** The 2 to 5 values, left to right. */
  options: readonly SegmentedOption<V>[];
  /** The chosen value, owned by the caller. */
  value: V;
  /** Called with the value the user picked. Not called when the chosen value is picked again. */
  onChange: (value: V) => void;
  /** The group's accessible name ("Zeitraum"). Pass this or `labelledBy`. */
  label?: string;
  /** The id of a visible element naming the group, instead of `label`. */
  labelledBy?: string;
  /** Disables every segment. */
  disabled?: boolean;
  /** An extra class on the track, for layout only (margins, alignment). */
  className?: string;
  /** The track's element, for a host that measures whether the words fit (`SettingChoice`). */
  trackRef?: Ref<HTMLDivElement>;
}

export function Segmented<V extends string = string>({
  options,
  value,
  onChange,
  label,
  labelledBy,
  disabled = false,
  className,
  trackRef,
}: SegmentedProps<V>) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const tipId = useId();
  const chosenIndex = options.findIndex((option) => option.value === value);
  // One Tab stop even when `value` names no option: the first segment takes it.
  const stopIndex = chosenIndex === -1 ? 0 : chosenIndex;

  const pick = (index: number, moveFocus: boolean) => {
    const option = options[index];
    if (option === undefined) return;
    if (option.disabled === true) {
      if (moveFocus) refs.current[index]?.focus();
      return;
    }
    if (option.value !== value) onChange(option.value);
    if (moveFocus) refs.current[index]?.focus();
  };

  const onKeyDown = (event: KeyboardEvent, index: number) => {
    const count = options.length;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        event.preventDefault();
        pick((index + 1) % count, true);
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        event.preventDefault();
        pick((index - 1 + count) % count, true);
        break;
      case 'Home':
        event.preventDefault();
        pick(0, true);
        break;
      case 'End':
        event.preventDefault();
        pick(count - 1, true);
        break;
      default:
        break;
    }
  };

  return (
    <div
      ref={trackRef}
      role="radiogroup"
      aria-label={label}
      aria-labelledby={labelledBy}
      aria-disabled={disabled || undefined}
      className={className === undefined ? 'segmented' : `segmented ${className}`}
    >
      {options.map((option, index) => {
        const checked = index === chosenIndex;
        const iconOnly = option.icon !== undefined;
        const button = (
          <button
            key={option.value}
            ref={(node) => {
              refs.current[index] = node;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-label={iconOnly ? option.label : undefined}
            tabIndex={index === stopIndex ? 0 : -1}
            disabled={disabled}
            aria-disabled={option.disabled === true ? true : undefined}
            title={option.disabled === true && !iconOnly ? option.reason : undefined}
            className={iconOnly ? 'segmented-option segmented-option--icon' : 'segmented-option'}
            onClick={() => pick(index, false)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            {iconOnly ? (
              <span className="segmented-glyph" aria-hidden="true">
                {option.icon}
              </span>
            ) : option.count !== undefined ? (
              <>
                {option.label} <span className="segmented-count t-num">{option.count}</span>
              </>
            ) : (
              option.label
            )}
          </button>
        );
        if (!iconOnly) return button;
        // The word on hover, focus and long press. The word is already the accessible name, so the description
        // is only the reason a disabled option gives (empty otherwise): a reader never hears the word twice.
        const reasonId = `${tipId}-${index}`;
        const reason = option.disabled === true && option.reason !== undefined ? option.reason : '';
        return (
          <Tooltip
            key={option.value}
            descriptionId={reasonId}
            content={
              <>
                <span className="segmented-tip-word">{option.label}</span>
                <span className="segmented-tip-reason" id={reasonId}>
                  {reason}
                </span>
              </>
            }
          >
            {button}
          </Tooltip>
        );
      })}
    </div>
  );
}
