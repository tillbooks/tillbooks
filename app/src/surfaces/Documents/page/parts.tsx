/** The page's small shared pieces: an icon button with its words on hover, a growing text field, a mark. */
import { forwardRef, useCallback, useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode, type RefObject, type TextareaHTMLAttributes } from 'react';

import { ChevronDownGlyph, WarnTriangleGlyph } from '../../../components/icons';
import { Tooltip } from '../../../components/Tooltip';
import { useT } from '../../../i18n';

export interface IbProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label' | 'title' | 'type'> {
  name: string;
  /** The words on hover when they say more than the name (a place, a reason). */
  tip?: ReactNode;
  /** No words on hover: a step back or on, a fold, a cross that closes (S18, 24.12.2026). The name is still spoken. */
  quiet?: boolean;
  children: ReactNode;
}

/** An icon alone: its name is spoken and stands on hover and focus. */
export const Ib = forwardRef<HTMLButtonElement, IbProps>(function Ib({ name, tip, quiet, children, className, ...rest }, ref) {
  return (
    <Tooltip content={tip ?? name} quiet={quiet}>
      <button ref={ref} type="button" className={`beleg-ib${className === undefined ? '' : ` ${className}`}`} aria-label={name} {...rest}>
        {children}
      </button>
    </Tooltip>
  );
});

/** Four lines of 18px, the field's own padding and its border. */
const CLAMP_PX = 86;

export interface GrowTextProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'onChange' | 'value'> {
  value: string;
  onText: (text: string) => void;
  /** Long texts rest at four lines; the rest is behind «mehr». */
  fold: boolean;
  open: boolean;
  onOpen: (open: boolean) => void;
  /** An act on these very words, inside the field at its right end: the field keeps its width, and so do the lines around it. */
  end?: ReactNode;
}

/** Its text breaks elsewhere in another width: what was measured in the old one is measured again. */
export function useWidthChange(ref: RefObject<HTMLElement | null>, measure: () => void) {
  useEffect(() => {
    const el = ref.current;
    if (el === null || typeof ResizeObserver === 'undefined') return undefined;
    let width = el.clientWidth;
    const seen = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      measure();
    });
    seen.observe(el);
    return () => seen.disconnect();
  }, [ref, measure]);
}

/** A text field that is as tall as its text. Any length; folded, it rests at four lines. */
export function GrowText({ value, onText, fold, open, onOpen, end, className, ...rest }: GrowTextProps) {
  const t = useT();
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const [long, setLong] = useState(() => value.split('\n').length > 4);
  const measure = useCallback(() => {
    const el = ref.current;
    if (el === null) return;
    const was = el.style.height;
    el.style.height = 'auto';
    const full = el.scrollHeight;
    if (full > 0) {
      el.style.height = `${full + 2}px`;
      setLong(full + 2 > CLAMP_PX + 1);
    } else {
      // No layout to measure (a test): count the lines.
      el.style.height = was;
      setLong(value.split('\n').length > 4);
    }
  }, [value]);
  useLayoutEffect(measure, [measure, open]);
  useWidthChange(ref, measure);
  const clamp = fold && !open;
  return (
    <span className={`beleg-grow${clamp && long ? ' is-clamped' : ''}${end ? ' has-end' : ''}`}>
      <textarea ref={ref} rows={1} className={`beleg-text${className === undefined ? '' : ` ${className}`}`} value={value} onChange={(e) => onText(e.target.value)} {...rest} />
      {end}
      {fold && long && (
        <button type="button" className="beleg-more" aria-expanded={open} onClick={() => onOpen(!open)}>
          <ChevronDownGlyph size={14} className={open ? 'is-up' : undefined} />
          {t(open ? 'beleg.less' : 'beleg.more')}
        </button>
      )}
    </span>
  );
}

export function useMedia(query: string): boolean {
  const read = () => typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
  const [on, setOn] = useState(read);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const list = window.matchMedia(query);
    const change = () => setOn(list.matches);
    change();
    list.addEventListener?.('change', change);
    return () => list.removeEventListener?.('change', change);
  }, [query]);
  return on;
}

/** Two words with the detail on hover and on focus. */
export function NoteMark({ note }: { note: { text: string; tip: string } | undefined }) {
  if (note === undefined) return null;
  return (
    <Tooltip content={note.tip}>
      <span className="beleg-mk is-warn" tabIndex={0} data-note>
        <WarnTriangleGlyph size={14} />
        {note.text}
      </span>
    </Tooltip>
  );
}
