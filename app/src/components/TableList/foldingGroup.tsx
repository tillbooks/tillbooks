/**
 * A group of a list that folds: its name with a glyph and the number of rows, its sum in one column. The head is its own
 * disclosure, not the table's, because it may also carry a link or a button, and a button may not hold one.
 */
import { useState, type ReactNode } from 'react';

import type { DataTableGroup } from '../DataTable';
import { ChevronDownGlyph, ChevronRightGlyph } from '../icons';
import './foldingGroup.css';

export interface FoldingGroup<Row> {
  key: string;
  name: string;
  glyph: ReactNode;
  rows: Row[];
  /** How many the group holds, where not every one of them is a row here. */
  count?: number;
  open: boolean;
  onToggle: () => void;
  act?: ReactNode;
  sum?: { key: string; content: ReactNode };
}

export function foldingGroup<Row>(of: FoldingGroup<Row>): DataTableGroup<Row> {
  return {
    key: of.key,
    // A row one step deeper than its head would be indented; the head carries the difference instead.
    depth: -1,
    rows: of.open ? of.rows : [],
    header: (
      <span className="fold-step">
        <button type="button" className="fold-step-toggle" aria-expanded={of.open} onClick={of.onToggle}>
          {of.open ? <ChevronDownGlyph size={16} /> : <ChevronRightGlyph size={16} />}
          {of.glyph}
          {/* The count stays with the last word: alone on a second line it read as a figure of the column above it. */}
          <span>{of.name}{'\u00a0'}<span className="fold-step-count t-num">{of.count ?? of.rows.length}</span></span>
        </button>
        {of.act}
      </span>
    ),
    ...(of.sum === undefined ? {} : { sum: of.sum }),
  };
}

/** The groups a person folded; one press turns one over. */
export function useFolded(start: readonly string[] = []): [ReadonlySet<string>, (key: string) => void] {
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set(start));
  const turn = (key: string) =>
    setFolded((was) => {
      const next = new Set(was);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  return [folded, turn];
}
