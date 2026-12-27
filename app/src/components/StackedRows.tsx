/**
 * The rows of a list whose values are changed where they stand, on the phone (the owner's pick «In der Tabelle» of
 * 25.12.2026): the name with its three dots at the right, below it what the row says, each value beside its word and
 * wrapping, so that nothing that can be changed leaves the window. The values are the host's own cells.
 *
 * A list that is only read and opened is `ListRows` (one figure on the first line, no controls).
 */
import type { ReactNode } from 'react';

import './StackedRows.css';

export interface StackedRow {
  key: string;
  /** Before the name: a tick. */
  before?: ReactNode;
  name: ReactNode;
  /** At the right of the name: the three dots. */
  end?: ReactNode;
  /** The second line. An empty value is left out. */
  values: readonly { key: string; /** The word before the value, where the value does not say what it is. */ word?: string; value: ReactNode; /** The figure of the row. */ strong?: boolean }[];
}

const empty = (value: ReactNode): boolean => value === null || value === undefined || value === '' || value === false;

export function StackedRows({ label, rows }: { label: string; rows: readonly StackedRow[] }) {
  return (
    <ul className="stacked-rows" aria-label={label}>
      {rows.map((row) => (
        <li key={row.key} className="stacked-rows__row">
          <div className="stacked-rows__first">
            {row.before}
            <span className="stacked-rows__name">{row.name}</span>
            {row.end}
          </div>
          <div className="stacked-rows__second">
            {row.values.filter((v) => !empty(v.value)).map((v) => (
              <span key={v.key} className={v.strong === true ? 'stacked-rows__strong t-num' : undefined}>
                {v.word !== undefined && <span>{v.word}:</span>}
                {v.value}
              </span>
            ))}
          </div>
        </li>
      ))}
    </ul>
  );
}
