import type { ReactNode } from 'react';

import { VOCABULARY, type VocabularyIcon } from './vocabulary';

/** The vocabulary's own glyph before a menu's words (`OverflowMenuItem.glyph`). */
export function menuGlyph(icon: VocabularyIcon): ReactNode {
  const Glyph = VOCABULARY[icon].glyph;
  return <Glyph size={16} />;
}
