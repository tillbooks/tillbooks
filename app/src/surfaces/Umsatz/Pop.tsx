/**
 * turnover-2, what opens below a control of the Umsatz page: the shared floating card, and on a phone a sheet at the
 * bottom with its name and a close button. It closes on Escape and on a press anywhere else; a list or a hint that opens
 * out of it belongs to it.
 */
import { useEffect, useRef, type CSSProperties, type MutableRefObject, type ReactNode, type RefObject } from 'react';

import { useI18n } from '../../i18n';
import { FloatingCard } from '../../components/FloatingCard';
import { IconButton } from '../../components/IconButton';

const OWN = '[role="listbox"], [role="tooltip"], [role=dialog], .wsp-toast';
const SHEET: CSSProperties = { position: 'fixed', left: 0, right: 0, bottom: 0, maxWidth: 'none', top: 'auto', opacity: 1, pointerEvents: 'auto' };

export function Pop({ anchorRef, name, title = name, phone, className = '', align = 'start', cardRef, style, opener, onClose, children }: {
  anchorRef: RefObject<Element | null>;
  /** The accessible name. */
  name: string;
  /** What the sheet on a phone is headed with. */
  title?: string;
  phone: boolean;
  className?: string;
  align?: 'start' | 'end';
  cardRef?: MutableRefObject<HTMLDivElement | null>;
  /** The caller places the card itself (beside a chart). */
  style?: CSSProperties;
  /** The control that opened it: a press there is that control's own, and focus goes back to it. */
  opener: () => HTMLElement | null;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const own = useRef<HTMLDivElement | null>(null);
  const ref = cardRef ?? own;
  const calls = useRef({ opener, onClose });
  calls.current = { opener, onClose };
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const at = e.target as Element;
      if (ref.current?.contains(at) === true || calls.current.opener()?.contains(at) === true || at.closest?.(OWN) != null) return;
      calls.current.onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('[role="listbox"]') !== null) return;
      e.stopPropagation();
      const back = calls.current.opener();
      calls.current.onClose();
      back?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', key);
    };
  }, [ref]);
  return (
    <FloatingCard open anchorRef={anchorRef} cardRef={ref} align={align} follow dialog aria-label={name} className={`umsatz-pop ${phone ? 'umsatz-pop--sheet' : ''} ${className}`} style={phone ? SHEET : style} onDismiss={() => undefined}>
      {phone ? (
        <div className="umsatz-pop__head">
          <b className="umsatz-cut">{title}</b>
          <IconButton icon="close" small name={t('umsatz.board.close')} context={title} onClick={onClose} />
        </div>
      ) : null}
      {children}
    </FloatingCard>
  );
}
