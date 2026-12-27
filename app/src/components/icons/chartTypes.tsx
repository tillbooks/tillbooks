/**
 * What each type of a chart looks like, for the control that picks one (turnover-2): columns, a line, an area, a ring,
 * a stack, one figure, a list, and rows for a chart along names. Each stands for its word, which is its accessible name.
 */
import type { ReactElement } from 'react';

import { glyphBase as base, type GlyphProps } from './base';

const BarTypeGlyph = (props: GlyphProps) => (
  <svg {...base(props)}>
    <path d="M4 20h16" />
    <path d="M7 20v-7M12 20V6M17 20v-10" strokeWidth="3.4" strokeLinecap="butt" />
  </svg>
);
const RowsTypeGlyph = (props: GlyphProps) => (
  <svg {...base(props)}>
    <path d="M4 4v16" />
    <path d="M4 7h14M4 12h9M4 17h5" strokeWidth="3.2" strokeLinecap="butt" />
  </svg>
);
const LineTypeGlyph = (props: GlyphProps) => (
  <svg {...base(props)}>
    <path d="M4 17l5-6 4 3 7-8" />
  </svg>
);
const AreaTypeGlyph = (props: GlyphProps) => (
  <svg {...base(props)}>
    <path d="M4 17l5-6 4 3 7-8v13H4z" fill="currentColor" fillOpacity=".25" />
  </svg>
);
const DonutTypeGlyph = (props: GlyphProps) => (
  <svg {...base(props)}>
    <circle cx="12" cy="12" r="7" strokeWidth="4" strokeDasharray="12.6 1.4 28.6 1.4" />
  </svg>
);
const StackTypeGlyph = (props: GlyphProps) => (
  <svg {...base(props)}>
    <path d="M4 20h16" />
    <path d="M8 20v-6M16 20v-9" strokeWidth="4.4" strokeLinecap="butt" />
    <path d="M8 12.5V9M16 9.5V4" strokeWidth="4.4" strokeLinecap="butt" opacity=".45" />
  </svg>
);
const NumberTypeGlyph = (props: GlyphProps) => (
  <svg {...base(props)}>
    <path d="M9 4L7 20M17 4l-2 16M5 9h15M4 15h15" />
  </svg>
);
const TableTypeGlyph = (props: GlyphProps) => (
  <svg {...base(props)}>
    <rect x="4" y="5" width="16" height="14" rx="2" />
    <path d="M4 10h16M4 14.5h16M10 10v9" />
  </svg>
);

export type ChartTypeName = 'bar' | 'rows' | 'line' | 'area' | 'donut' | 'stack' | 'number' | 'table';

export const CHART_TYPE_GLYPHS: Readonly<Record<ChartTypeName, (props: GlyphProps) => ReactElement>> = {
  bar: BarTypeGlyph,
  rows: RowsTypeGlyph,
  line: LineTypeGlyph,
  area: AreaTypeGlyph,
  donut: DonutTypeGlyph,
  stack: StackTypeGlyph,
  number: NumberTypeGlyph,
  table: TableTypeGlyph,
};
