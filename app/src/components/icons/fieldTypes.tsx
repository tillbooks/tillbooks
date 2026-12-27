/**
 * What each type of an own field looks like (G00, the page «Eigene Felder»). Each stands beside its word, never alone on
 * a button.
 */
import type { ReactElement } from 'react';

import { glyphBase as base, type GlyphProps } from './base';

const TextTypeGlyph = (props: GlyphProps) => (
  <svg {...base(props)}>
    <path d="M6 7V5h12v2M12 5v14M9.5 19h5" />
  </svg>
);
const NumberTypeGlyph = (props: GlyphProps) => (
  <svg {...base(props)}>
    <path d="M5 9h15M4 15h15M10 4L8 20M16 4l-2 16" />
  </svg>
);
const MoneyTypeGlyph = (props: GlyphProps) => (
  <svg {...base(props)}>
    <circle cx="12" cy="12" r="8" />
    <path d="M10.5 16V8.5h4M9 13.5h4.5M10.5 11.5h3" />
  </svg>
);
const DateTypeGlyph = (props: GlyphProps) => (
  <svg {...base(props)}>
    <rect x="4" y="5.5" width="16" height="14" rx="2" />
    <path d="M4 10h16M8 3.5v4M16 3.5v4" />
  </svg>
);
const YesNoTypeGlyph = (props: GlyphProps) => (
  <svg {...base(props)}>
    <rect x="4.5" y="4.5" width="15" height="15" rx="2.5" />
    <path d="M8.5 12.2l2.5 2.5 4.7-5.2" />
  </svg>
);
const ChoiceTypeGlyph = (props: GlyphProps) => (
  <svg {...base(props)}>
    <path d="M9 6.5h11M9 12h11M9 17.5h11M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01" />
  </svg>
);
const ChoicesTypeGlyph = (props: GlyphProps) => (
  <svg {...base(props)}>
    <path d="M11 6.5h9M11 12h9M11 17.5h9M3.5 6.5l1.4 1.4L7.4 5M3.5 12l1.4 1.4 2.5-2.9M3.5 17.5l1.4 1.4 2.5-2.9" />
  </svg>
);
const ContactTypeGlyph = (props: GlyphProps) => (
  <svg {...base(props)}>
    <circle cx="12" cy="8" r="3.6" />
    <path d="M5 19.5c.8-3.8 3.4-5.6 7-5.6s6.2 1.8 7 5.6" />
  </svg>
);
const RecordTypeGlyph = (props: GlyphProps) => (
  <svg {...base(props)}>
    <path d="M10 5H5v14h14v-5M14 5h5v5M19 5l-8 8" />
  </svg>
);

/** By the engine's field type (`FIELD_TYPES`, `src/core/customization/fields.ts`). */
export const FIELD_TYPE_GLYPHS: Readonly<Record<string, (props: GlyphProps) => ReactElement>> = {
  text: TextTypeGlyph,
  number: NumberTypeGlyph,
  money: MoneyTypeGlyph,
  date: DateTypeGlyph,
  bool: YesNoTypeGlyph,
  select: ChoiceTypeGlyph,
  multiselect: ChoicesTypeGlyph,
  contact_ref: ContactTypeGlyph,
  entity_ref: RecordTypeGlyph,
};
