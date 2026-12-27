/**
 * The mark of a mismatch in Berichte. Everything else comes from the shared icon module.
 *
 * `aria-hidden` and `focusable="false"` by default, the text beside it carries the meaning. A caller that shows it
 * without words gives it an `aria-label`.
 *
 * `currentColor` throughout, so every colour stays on a token-backed class and no hex appears here.
 */
import type { SVGProps } from 'react';

type GlyphProps = SVGProps<SVGSVGElement> & { size?: number };

function base({ size = 14, ...rest }: GlyphProps) {
  return {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.75,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
    focusable: false,
    ...rest,
  };
}

function labelled({ 'aria-label': label, ...rest }: GlyphProps) {
  const props = base(rest);
  return label === undefined ? props : { ...props, 'aria-label': label, 'aria-hidden': undefined, role: 'img' };
}

/** The mismatch mark. The band around it carries the colour; this only carries the shape. */
export function AlertGlyph(props: GlyphProps) {
  return (
    <svg {...labelled(props)}>
      <path d="M12 4 2.5 20.5h19L12 4Z" />
      <path d="M12 10v4" />
      <path d="M12 17.5v.01" />
    </svg>
  );
}
