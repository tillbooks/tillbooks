import type { ReactNode } from 'react';

import { markSpans } from '../../../src/core/search/marks.js';
import './markWords.css';

/**
 * D260 point 4: the searched words marked in a name, where the search itself reads them (`marks.ts`): case, accents and the
 * spelling of an umlaut do not count, so "muller" marks "Müller". Words of two letters or more.
 */
export function markWords(text: string, query: string): ReactNode {
  const spans = markSpans(text, query);
  if (spans.length === 0) return text;
  const parts: ReactNode[] = [];
  let at = 0;
  for (const [from, to] of spans) {
    parts.push(text.slice(at, from), <mark key={from} className="word-mark">{text.slice(from, to)}</mark>);
    at = to;
  }
  return [...parts, text.slice(at)];
}
