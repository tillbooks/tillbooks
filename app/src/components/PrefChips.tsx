/**
 * D236 Einkauf (ek-list-columns, ek-list-nav): a row of toggle chips inside a page gear (`PageViewMenu` `lead`), one
 * chip per choice of a person's list preference. Extracted from slice D's Bestellungen gear so the Bestellungen,
 * Wareneingänge and Anforderungen lists and the Einkauf tab strip share one control: a chip turned on joins the
 * list at the END, so a column list keeps the order the person turned its members on.
 *
 * `chosenList` is the one reader: the known members of a stored list, deduplicated, in ITS order; anything that is
 * not a list of strings reads as the default. An unknown member is ignored, never an error.
 */
import { useId } from 'react';

import { usePref } from '../lib/prefs';
import './PrefChips.css';

/** The known members of a stored list, in its order, once each; the default when nothing usable is stored. */
export function chosenList(stored: unknown, all: readonly string[], defaults: readonly string[]): string[] {
  const list = Array.isArray(stored) ? stored.filter((x): x is string => typeof x === 'string') : [...defaults];
  const seen = new Set<string>();
  return list.filter((c) => all.includes(c) && !seen.has(c) && (seen.add(c), true));
}

/** The chips themselves: `on` in its order, `onChange` gets the next list (turned on appends, turned off drops). */
export function ChipToggles({
  label,
  options,
  on,
  onChange,
  prefKey,
}: {
  label: string;
  options: readonly { value: string; label: string }[];
  on: readonly string[];
  onChange: (next: string[]) => void;
  prefKey: string;
}) {
  const labelId = useId();
  return (
    <div className="page-view__choice" data-pref={prefKey}>
      <span className="page-view__label" id={labelId}>
        {label}
      </span>
      <div className="pref-chips" role="group" aria-labelledby={labelId}>
        {options.map((o) => {
          const pressed = on.includes(o.value);
          return (
            <button
              key={o.value}
              type="button"
              className="btn btn--ghost btn--sm pref-chip"
              aria-pressed={pressed}
              onClick={() => onChange(pressed ? on.filter((x) => x !== o.value) : [...on, o.value])}
            >
              {o.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** A list's column chips bound to its person preference (`purchasing.columns`, `goods_receipts.columns`, ...). */
export function ListColumnChips({
  prefKey,
  all,
  defaults,
  label,
  labelOf,
}: {
  prefKey: string;
  all: readonly string[];
  defaults: readonly string[];
  label: string;
  labelOf: (column: string) => string;
}) {
  const [stored, setStored] = usePref<string[]>(prefKey);
  return (
    <ChipToggles
      prefKey={prefKey}
      label={label}
      options={all.map((c) => ({ value: c, label: labelOf(c) }))}
      on={chosenList(stored, all, defaults)}
      onChange={(next) => void setStored(next)}
    />
  );
}
