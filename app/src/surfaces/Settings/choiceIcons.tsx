/**
 * D214 point 8, the owner's pick A: SETTING CHOICES AS ICONS WHERE ONE ICON CARRIES THE MEANING.
 *
 * Only the choices listed here may draw a glyph, and only when the person's `settings.choice_style` is
 * `icons` (the default): Farbschema (sun, moon, screen), Dichte (wide rows, tight rows) and, since D216 E2,
 * Kartenecken (three corners). Every other
 * choice keeps its words, because no single glyph says it unambiguously (Bewegung, Datumsformat,
 * Vorzeichen). `words` brings the words back everywhere. The word stays the segment's accessible name
 * and shows on hover and focus (`Segmented`'s icon option).
 *
 * A choice qualifies only when EVERY value has a glyph: a strip of two icons and one word reads as broken.
 */
import type { ReactNode } from 'react';

import {
  ComfortableRowsGlyph,
  CompactRowsGlyph,
  CornerMediumGlyph,
  CornerRoundGlyph,
  CornerSquareGlyph,
  MoonGlyph,
  ScreenGlyph,
  SunGlyph,
} from '../../components/icons';
import { usePref } from '../../lib/prefs';

/** The person preference that switches icons on and off (`icons` default | `words`). */
export const CHOICE_STYLE_PREF = 'settings.choice_style';

/** The choices an icon may stand for, per preference or setting key, one glyph per value. */
const CHOICE_ICONS: Readonly<Record<string, Readonly<Record<string, () => ReactNode>>>> = {
  'appearance.theme': {
    light: () => <SunGlyph />,
    dark: () => <MoonGlyph />,
    system: () => <ScreenGlyph />,
  },
  'appearance.density': {
    komfortabel: () => <ComfortableRowsGlyph />,
    kompakt: () => <CompactRowsGlyph />,
  },
  // D216 E2 (version A): Kartenecken as three corners, the word on hover.
  'appearance.card_radius': {
    large: () => <CornerRoundGlyph />,
    medium: () => <CornerMediumGlyph />,
    small: () => <CornerSquareGlyph />,
  },
};

/** The keys whose choices may be icons (for tests and the help text). */
export const ICON_CHOICE_KEYS: readonly string[] = Object.keys(CHOICE_ICONS);

/**
 * `options` with a glyph on each value when `style` is `icons` and `key` is an icon choice whose every value
 * has one; otherwise `options` unchanged (the words).
 */
export function withChoiceIcons<O extends { value: string; label: string }>(
  key: string,
  options: readonly O[],
  style: string,
): (O & { icon?: ReactNode })[] {
  const glyphs = CHOICE_ICONS[key];
  if (style !== 'icons' || glyphs === undefined || !options.every((o) => glyphs[o.value] !== undefined)) return [...options];
  return options.map((o) => ({ ...o, icon: (glyphs[o.value] as () => ReactNode)() }));
}

/** The person's choice style, `icons` unless they picked `words`. */
export function useChoiceStyle(): 'icons' | 'words' {
  const [style] = usePref<string>(CHOICE_STYLE_PREF);
  return style === 'words' ? 'words' : 'icons';
}
