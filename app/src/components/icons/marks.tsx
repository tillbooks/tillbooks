/** Marks beside a fact, never an act: a letter, a customer's place, a banknote, and the step to the one before or after. */
import { glyphBase as base, type GlyphProps } from './base';

/** An envelope: a reminder run, an e-mail address. */
export function MailGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <rect x="4" y="6" width="16" height="12" rx="2" />
      <path d="M4.5 8l7.5 5 7.5-5" />
    </svg>
  );
}

/** A pin: the customer's place. */
export function PlaceGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 20.5s6-5.6 6-10.3a6 6 0 1 0-12 0c0 4.7 6 10.3 6 10.3z" />
      <circle cx="12" cy="10.2" r="2.2" />
    </svg>
  );
}

/** A banknote: record a payment. */
export function CashGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <rect x="3.5" y="7" width="17" height="10" rx="1.5" />
      <circle cx="12" cy="12" r="2.2" />
      <path d="M6.8 12h.01M17.2 12h.01" />
    </svg>
  );
}

/** A plain banknote, drawn small: the month a planned purchase is paid (the owner's pick «Jahresplan», 26.12.2026). */
export function PayDayGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <rect x="4" y="7" width="16" height="10" rx="2" />
      <circle cx="12" cy="12" r="2.2" />
    </svg>
  );
}

export function LeftGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M14.5 6.5L9 12l5.5 5.5" />
    </svg>
  );
}

export function RightGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M9.5 6.5L15 12l-5.5 5.5" />
    </svg>
  );
}

/** An hourglass: it waits for somebody else (an approval). */
export function HourglassGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M7 4.5h10M7 19.5h10M8 4.5v2.5c0 2.5 4 3 4 5s-4 2.5-4 5v2.5M16 4.5v2.5c0 2.5-4 3-4 5s4 2.5 4 5v2.5" />
    </svg>
  );
}

/** Two bars in a circle: held back, on hold. */
export function HeldGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="8" />
      <path d="M10 9.5v5M14 9.5v5" />
    </svg>
  );
}

/** A disc half full: paid in part. */
export function HalfGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="7.5" />
      <path d="M12 4.5a7.5 7.5 0 0 0 0 15z" fill="currentColor" />
    </svg>
  );
}

/** An equals sign struck through: not what was agreed. */
export function DiffersGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M6 9.5h12M6 14.5h12M15.5 6l-7 12" />
    </svg>
  );
}

/** A clip struck through: the paper is missing. */
export function NoPaperGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M8 12.5l5.6-5.6a2.6 2.6 0 0 1 3.7 3.7l-6.9 6.9a4.2 4.2 0 0 1-6-6l5.1-5.1" />
      <path d="M5 4.5l14.5 15" />
    </svg>
  );
}

/** A padlock: the customer is blocked. */
export function LockGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <rect x="6" y="11" width="12" height="9" rx="2" />
      <path d="M9 11V8a3 3 0 0 1 6 0v3" />
    </svg>
  );
}

/** Skip: a play mark against a bar, one reminder left out of the run. */
export function SkipGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M6 6l8 6-8 6zM18 6v12" />
    </svg>
  );
}

/** A raised hand: an amount the customer holds back, as the act of noting it. */
export function HandGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M8 12V6.5a1.5 1.5 0 0 1 3 0V11M11 10.5v-5a1.5 1.5 0 0 1 3 0V11M14 11V7a1.5 1.5 0 0 1 3 0v7a6 6 0 0 1-6 6c-3 0-4.5-1.5-6-4l-1.5-3a1.4 1.4 0 0 1 2.4-1.4L8 14" />
    </svg>
  );
}
