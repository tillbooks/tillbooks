/**
 * The Insights chart's colours (D303 point 9): money in blue, money out ochre, structure in neutral ink, the previous
 * year faint. A value's colour comes from ONE function, `paint`, for its mark and for its row in the legend, so the two
 * can never differ.
 *
 * Several parts of one whole (a stack, a ring) are shades of their own hue, from dark to light, evenly spread over the
 * number of parts, so no two parts share a shade. In the balance sheet the assets are neutral, what is owed is ochre
 * and the equity is blue: the pick of 20.12.2026.
 */
import type { CSSProperties } from 'react';

export type Tone = 'in' | 'out' | 'net' | 'previous';

/** How far a hue may go toward the ink (dark end) and toward the card (light end, still 2:1 against it). */
const DARK = 0.32;
const LIGHT = 0.4;
/** More than four parts start deeper, so that each step still differs from the next. */
const DEEP = 0.55;
/** A palette whose hue IS the ink has no darker end: it starts at the ink and fades further. */
const INK_PALETTES = new Set(['tinte', 'kontrast']);
const INK_LIGHT = 0.62;

/** The six hues of «Bunt», in their fixed order. */
const HUES = ['var(--ic-c0)', 'var(--ic-c1)', 'var(--ic-c2)', 'var(--ic-c3)', 'var(--ic-c4)', 'var(--ic-c5)'] as const;

const SOURCE: Readonly<Record<Tone, string>> = { in: 'var(--ic-in)', out: 'var(--ic-out)', net: 'var(--ic-net)', previous: 'var(--ic-prev)' };

/** Part `k` of `n` in its tone. One part is the tone itself. */
export function paint(palette: string, tone: Tone, k = 0, n = 1): string {
  const hue = SOURCE[tone];
  if (n <= 1) return hue;
  // «Bunt» is the palette a person takes to tell parts apart by hue; past its six it falls back to shades.
  if (palette === 'bunt' && n <= HUES.length) return HUES[k % HUES.length] ?? hue;
  const ink = INK_PALETTES.has(palette);
  const from = ink || n === 2 ? 0 : n > 4 ? -DEEP : -DARK;
  const at = from + ((ink ? INK_LIGHT : LIGHT) - from) * (k / (n - 1));
  if (Math.abs(at) < 0.005) return hue;
  const share = `${Math.round((1 - Math.abs(at)) * 100)}%`;
  return `color-mix(in srgb, ${hue} ${share}, ${at < 0 ? 'var(--t-text)' : 'var(--t-bg-elev)'})`;
}

/** A mark's or a swatch's colour, as the custom property the stylesheet reads. */
export function inked(colour: string): CSSProperties {
  return { ['--ic-ink' as string]: colour };
}

/** The sides of the balance sheet by their section: assets neutral, debt ochre, equity blue. */
const STRUCTURE: Readonly<Record<string, Tone>> = { umlaufvermoegen: 'net', anlagevermoegen: 'net', uebrige_aktiven: 'net', eigenkapital: 'in' };

export function toneOf(series: { key: string; role: Tone }): Tone {
  return STRUCTURE[series.key] ?? series.role;
}

/** The colour of every series of a stack: shades within each tone, in the order of the series. */
export function stackColours(palette: string, series: readonly { key: string; role: Tone }[]): string[] {
  const parts = series.filter((s) => s.role !== 'previous').length;
  if (palette === 'bunt') return series.map((s, k) => (s.role === 'previous' ? paint(palette, 'previous') : paint(palette, 'net', k % 6, parts <= 6 ? Math.max(2, parts) : 6)));
  const count = new Map<Tone, number>();
  for (const s of series) count.set(toneOf(s), (count.get(toneOf(s)) ?? 0) + 1);
  const seen = new Map<Tone, number>();
  return series.map((s) => {
    const tone = toneOf(s);
    const k = seen.get(tone) ?? 0;
    seen.set(tone, k + 1);
    return paint(palette, tone, k, count.get(tone) ?? 1);
  });
}
