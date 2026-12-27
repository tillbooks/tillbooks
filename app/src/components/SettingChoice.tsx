/**
 * SettingChoice: one of a few values in a settings row, and THE rule for how it is drawn. While every option's word
 * stands whole in its own segment, it is the shared `Segmented`; when one does not (four long choices in the row's
 * control column, or the same choice in the other language), it is the shared `Select`, whose list opens below it.
 * Nothing is ever cut or printed over its neighbour, and no setting is named here: the words decide, measured where
 * they stand. More than five options are always a `Select` (Segmented's own rule).
 *
 * The measure runs before the first paint, again when the row changes its width and once the page's font is in. A row
 * that has grown since the words did not fit tries the segments again. Without layout (jsdom) everything fits.
 */
import { useLayoutEffect, useRef, useState } from 'react';

import { Segmented, type SegmentedOption } from './Segmented';
import { Select } from './Select';

/** The clear space a word keeps in its segment, both sides together, in px. */
const WORD_ROOM = 8;
const SEGMENTS_MAX = 5;

export interface SettingChoiceProps<V extends string = string> {
  options: readonly SegmentedOption<V>[];
  value: V;
  onChange: (value: V) => void;
  /** The id of the row's visible name. */
  labelledBy: string;
  /** The row's name in words, for the dropdown. */
  label: string;
  describedBy?: string;
  disabled?: boolean;
  segmentedClassName?: string;
  selectClassName?: string;
}

/** Does every word of the track stand whole inside its own segment? A segment drawn as an icon always does. */
export function wordsFit(track: HTMLElement): boolean {
  return [...track.querySelectorAll<HTMLElement>('.segmented-option:not(.segmented-option--icon)')].every((option) => {
    if (option.scrollWidth > option.clientWidth + 1) return false;
    const range = document.createRange();
    range.selectNodeContents(option);
    // jsdom has no layout, so its Range has no box to read.
    const word = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect().width : 0;
    return word === 0 || word + WORD_ROOM <= option.clientWidth;
  });
}

export function SettingChoice<V extends string = string>({
  options,
  value,
  onChange,
  labelledBy,
  label,
  describedBy,
  disabled = false,
  segmentedClassName,
  selectClassName,
}: SettingChoiceProps<V>) {
  const track = useRef<HTMLDivElement | null>(null);
  const row = useRef<HTMLElement | null>(null);
  const words = options.map((o) => `${o.icon === undefined ? '' : '*'}${o.label}`).join('\u0000');
  // The words that did not fit, and how wide the row was then.
  const [cramped, setCramped] = useState<{ words: string; width: number } | null>(null);
  const asList = options.length > SEGMENTS_MAX || cramped?.words === words;

  useLayoutEffect(() => {
    if (options.length > SEGMENTS_MAX) return undefined;
    let live = true;
    const check = () => {
      if (!live) return;
      if (track.current !== null) {
        row.current = track.current.closest<HTMLElement>('.setting-row') ?? track.current.parentElement;
        if (!wordsFit(track.current)) setCramped({ words, width: row.current?.clientWidth ?? 0 });
      } else if (row.current !== null) {
        const width = row.current.clientWidth;
        setCramped((c) => (c !== null && width > c.width ? null : c));
      }
    };
    check();
    void document.fonts?.ready.then(check);
    if (typeof ResizeObserver === 'undefined' || row.current === null) return () => { live = false; };
    const observer = new ResizeObserver(check);
    observer.observe(row.current);
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [words, asList, options.length]);

  return asList ? (
    <Select
      {...(selectClassName !== undefined ? { className: selectClassName } : {})}
      value={value}
      options={options.map((o) => ({ value: o.value, label: o.label, ...(o.disabled === true ? { disabled: true } : {}), ...(o.disabled === true && o.reason !== undefined ? { hint: o.reason } : {}) }))}
      onChange={(v) => onChange(v as V)}
      ariaLabel={label}
      {...(describedBy !== undefined ? { describedBy } : {})}
      disabled={disabled}
      fitLongest
    />
  ) : (
    <Segmented
      trackRef={track}
      {...(segmentedClassName !== undefined ? { className: segmentedClassName } : {})}
      options={options}
      value={value}
      onChange={onChange}
      labelledBy={labelledBy}
      disabled={disabled}
    />
  );
}
