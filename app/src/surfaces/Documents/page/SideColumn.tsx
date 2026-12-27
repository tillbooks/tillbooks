/**
 * The column beside the document (P18): one tab per thing that has content, no tabs for one alone. Each unit brings its
 * own tab (what is open to bill, the prepared texts); the page adds the sheet and, on demand, the history.
 */
import type { ReactNode } from 'react';

import { Segmented } from '../../../components/Segmented';

export interface SideTab {
  key: string;
  label: string;
  count?: number;
  /** A list stands on a card; the sheet is its own paper. */
  card: boolean;
  body: ReactNode;
}

export function SideColumn({ tabs, at, onTab, label }: { tabs: SideTab[]; at: string; onTab: (key: string) => void; label: string }) {
  const shown = tabs.find((x) => x.key === at) ?? tabs[0];
  if (shown === undefined) return null;
  return (
    <aside className="beleg-side" aria-label={label} data-tab={shown.key}>
      {tabs.length > 1 && (
        <Segmented
          label={label}
          value={shown.key}
          onChange={onTab}
          options={tabs.map((x) => ({ value: x.key, label: x.label, ...(x.count === undefined ? {} : { count: x.count }) }))}
        />
      )}
      {shown.card ? <div className="beleg-card beleg-side-card">{shown.body}</div> : shown.body}
    </aside>
  );
}
