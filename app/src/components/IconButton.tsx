/**
 * The one icon-only button of the Studio (Ruhig 3, D154).
 *
 * It takes a key of the closed vocabulary and nothing else, so a glyph that is not in DESIGN.md's
 * "Icon vocabulary" cannot stand alone, and a money commit or a destructive act cannot become a glyph:
 * neither has a key. The vocabulary name ("Anhängen") is the accessible name and the tooltip's first
 * line; `context` ("Beleg zu dieser Buchung") is the tooltip's second line and the button's
 * description, so a screen reader hears "Anhängen, Beleg zu dieser Buchung" and never the name twice.
 *
 * The tooltip is the shared `Tooltip`: it opens on hover, on keyboard focus and on a 450ms long press
 * on touch (which then does not also click), and closes on Escape, blur or pointer leave.
 *
 * The gear never has one (owner, 24.12.2026: "the gear icon should never have a tooltip"): `NEVER_A_TOOLTIP`, here and
 * nowhere else. Its name and its context are still read by a screen reader. Guard: `gear-tooltip-convention.test.tsx`.
 *
 * What everybody knows at its usual place has none either (owner, the same day: "remove unnecessary tooltips"): the cross
 * that closes or clears, the magnifier, back and on (`KNOWN`). Where such a glyph does something its picture does not say
 * (a cross that takes something away, a step that names where it leads), the page says `quiet={false}`. The census with
 * every case: `docs/planning/lane-rulings/studio-calm.md`.
 */
import { useId, type ButtonHTMLAttributes, type ComponentType, type ReactNode } from 'react';

import { VOCABULARY, type VocabularyIcon } from './icons/vocabulary';
import type { IconSize } from './icons/base';
import { Tooltip } from './Tooltip';
import './IconButton.css';

type NativeButton = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'children' | 'aria-label' | 'aria-labelledby' | 'aria-describedby' | 'title' | 'type'
>;

export interface IconButtonProps extends NativeButton {
  /** The vocabulary key. Its name becomes the accessible name. */
  icon: VocabularyIcon;
  /** What the act applies to, in a few words: the tooltip's second line and the description. An Info (i)
   *  may carry rich content (a figure in its money format, a short list): plain content only, never a
   *  link or a button (a tooltip holds no interactive content). D187. */
  context: ReactNode;
  /**
   * The accessible name and the tooltip's first line, when the act is more specific than the
   * vocabulary word: the check that saves a named view says "Ansicht speichern", not "Fertig" (D180).
   * The glyph and its meaning stay the vocabulary's; omit it everywhere else.
   */
  name?: string;
  /** Another drawing, where the same act stands in the same window as a button with its words and its glyph. The meaning stays the vocabulary's. */
  glyph?: ComponentType<{ size?: number }>;
  /** Glyph size; DESIGN.md allows 16, 20 and 24. */
  size?: IconSize;
  /** Where the tooltip sits. Defaults to above. */
  placement?: 'top' | 'bottom' | 'left';
  /** `submit` only for the rare icon that submits its form; everything else stays `button`. */
  type?: 'button' | 'submit';
  /** Words that stand on the page and belong to this act (an id): read with the button, never drawn in its bubble. */
  describedBy?: string;
  /** The 32px dense-row target (`btn--sm`) instead of the 36px one. */
  small?: boolean;
  /**
   * No bubble: what the control is is already understood where it stands (the corner that sizes a box). Its words are still
   * read. The default for a known glyph (`KNOWN`); `false` there when the words say more than the glyph.
   */
  quiet?: boolean;
  /** The name is a whole hint and stands alone in the bubble (the «i» of a settings row): set like text, not bold. */
  hint?: boolean;
}

/** The glyphs that never open a bubble, on any page and in any state. */
const NEVER_A_TOOLTIP: ReadonlySet<VocabularyIcon> = new Set<VocabularyIcon>(['settings']);

/** The glyphs everybody knows: a cross closes or clears, a magnifier searches, an arrow goes back or on. */
const KNOWN: ReadonlySet<VocabularyIcon> = new Set<VocabularyIcon>(['close', 'search', 'previous', 'next']);

export function IconButton({
  icon,
  context,
  size = 16,
  placement = 'top',
  type = 'button',
  small = false,
  quiet = KNOWN.has(icon),
  describedBy,
  hint = false,
  className,
  name: nameOverride,
  glyph,
  ...rest
}: IconButtonProps) {
  const descriptionId = useId();
  const { name: vocabularyName, glyph: vocabularyGlyph } = VOCABULARY[icon];
  const Glyph = glyph ?? vocabularyGlyph;
  const name = nameOverride ?? vocabularyName;
  return (
    <Tooltip
      placement={placement}
      quiet={quiet || NEVER_A_TOOLTIP.has(icon)}
      descriptionId={describedBy === undefined ? descriptionId : `${describedBy} ${descriptionId}`}
      // Its menu is open below it: the name does not lie over it.
      suppressed={rest['aria-expanded'] === true && rest['aria-haspopup'] !== undefined}
      content={
        <>
          <span className={hint ? 'tooltip-name tooltip-name--hint' : 'tooltip-name'}>{name}</span>
          <span className="tooltip-context" id={descriptionId}>
            {context}
          </span>
        </>
      }
    >
      <button
        {...rest}
        type={type}
        className={['btn', 'btn--ghost', 'btn--icon', small ? 'btn--sm' : '', 'icon-button', className ?? '']
          .filter(Boolean)
          .join(' ')}
        aria-label={name}
        data-icon={icon}
      >
        <Glyph size={size} />
      </button>
    </Tooltip>
  );
}
