/**
 * D214 round 2 (owner, 20.11.2026): the person's CARD FINISH, stamped on the document root like the density
 * (`density.tsx` writes `data-density`). Three person preferences (`src/core/customization/prefDefs/appearance.ts`):
 *
 *  - `appearance.card_depth` (`soft` default | `flat`) as `data-card-depth`: a flat card drops `--t-shadow-card`.
 *  - `appearance.card_radius` (`large` default 14px | `medium` 10px | `small` 6px) as `data-card-radius`: the
 *    `--t-radius-card` token. Fields and buttons keep their own radius.
 *  - `appearance.row_hover` (`inset` default | `full`) as `data-row-hover`: how far a hovered row's one tint
 *    reaches (`--t-row-hover-bleed`, `--t-row-hover-radius`).
 *  - D257 item 7: `appearance.header_primary` (`outline` default | `filled`) as `data-header-primary`: whether the
 *    one primary of a page header is outlined or keeps the accent fill (`SurfaceHeader.css`).
 *
 *  - D297: `appearance.focus_style` (`rand` default | `heute` | `hauch` | `grund`) as `data-focus-style`,
 *    `appearance.hover_edge` (`neutral` default | `akzent`) as `data-hover-edge`, `appearance.row_focus`
 *    (`grund` default | `box`) as `data-row-focus`, `appearance.row_actions` (`voll` default | `bei_hover`) as
 *    `data-row-actions`: the focus and state effects, keyed in `brand/tokens/tokens.css` and `global.css`.
 *
 * The token stylesheet keys every value off the attribute (`brand/tokens/tokens.css`), so a surface picks the
 * finish up from the tokens and nothing here knows about any surface. This is the one place that writes
 * these attributes. It renders nothing.
 */
import { useEffect } from 'react';

import { usePref } from '../lib/prefs';

export const CARD_DEPTH_PREF = 'appearance.card_depth';
export const CARD_RADIUS_PREF = 'appearance.card_radius';
export const ROW_HOVER_PREF = 'appearance.row_hover';
export const HEADER_PRIMARY_PREF = 'appearance.header_primary';
export const FOCUS_STYLE_PREF = 'appearance.focus_style';
export const HOVER_EDGE_PREF = 'appearance.hover_edge';
export const ROW_FOCUS_PREF = 'appearance.row_focus';
export const ROW_ACTIONS_PREF = 'appearance.row_actions';

/** Write one attribute on the root (a render without a document does nothing). */
function stamp(name: string, value: string): void {
  if (typeof document !== 'undefined') document.documentElement.setAttribute(name, value);
}

export function CardFinish(): null {
  const [depth] = usePref<string>(CARD_DEPTH_PREF);
  const [radius] = usePref<string>(CARD_RADIUS_PREF);
  const [rowHover] = usePref<string>(ROW_HOVER_PREF);
  const [headerPrimary] = usePref<string>(HEADER_PRIMARY_PREF);
  const [focusStyle] = usePref<string>(FOCUS_STYLE_PREF);
  const [hoverEdge] = usePref<string>(HOVER_EDGE_PREF);
  const [rowFocus] = usePref<string>(ROW_FOCUS_PREF);
  const [rowActions] = usePref<string>(ROW_ACTIONS_PREF);
  useEffect(
    () => stamp('data-focus-style', focusStyle === 'heute' || focusStyle === 'hauch' || focusStyle === 'grund' ? focusStyle : 'rand'),
    [focusStyle],
  );
  useEffect(() => stamp('data-hover-edge', hoverEdge === 'akzent' ? 'akzent' : 'neutral'), [hoverEdge]);
  useEffect(() => stamp('data-row-focus', rowFocus === 'box' ? 'box' : 'grund'), [rowFocus]);
  useEffect(() => stamp('data-row-actions', rowActions === 'bei_hover' ? 'bei_hover' : 'voll'), [rowActions]);
  useEffect(() => stamp('data-card-depth', depth === 'flat' ? 'flat' : 'soft'), [depth]);
  useEffect(() => stamp('data-card-radius', radius === 'medium' || radius === 'small' ? radius : 'large'), [radius]);
  useEffect(() => stamp('data-row-hover', rowHover === 'full' ? 'full' : 'inset'), [rowHover]);
  useEffect(() => stamp('data-header-primary', headerPrimary === 'filled' ? 'filled' : 'outline'), [headerPrimary]);
  return null;
}
