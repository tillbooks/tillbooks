/**
 * The page's one popover: a button and a card below it, in the overlay layer. It closes on Escape (focus returns to the
 * button), on a press outside and on a scroll, so it never travels with the page (D313).
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';

import { FloatingCard } from '../../components/FloatingCard';

export function Pop({ trigger, label, align = 'end', className = '', children }: {
  trigger: (props: { onClick: () => void; 'aria-expanded': boolean; 'aria-haspopup': 'true' }) => ReactNode;
  /** The card's accessible name. */
  label: string;
  align?: 'start' | 'end';
  className?: string;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event: MouseEvent) => {
      const at = event.target as Node;
      if (wrapRef.current?.contains(at) !== true && cardRef.current?.contains(at) !== true) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setOpen(false);
      wrapRef.current?.querySelector('button')?.focus();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    const first = window.setTimeout(() => cardRef.current?.querySelector<HTMLElement>('[aria-current="true"], button')?.focus({ preventScroll: true }), 0);
    return () => {
      window.clearTimeout(first);
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <span ref={wrapRef} className="rv-pop-wrap">
      {trigger({ onClick: () => setOpen((o) => !o), 'aria-expanded': open, 'aria-haspopup': 'true' })}
      <FloatingCard open={open} anchorRef={wrapRef} cardRef={cardRef} align={align} onDismiss={() => setOpen(false)} role="group" aria-label={label} className={`rv-pop ${className}`.trim()}>
        {children(() => setOpen(false))}
      </FloatingCard>
    </span>
  );
}
