/**
 * The receipt as a window over the page (`vat.return_receipt_open` = overlay): the layer below the booking drawer and
 * the dialogs. It stands in the page, before them in the document, so they lie over it as everywhere in the Studio
 * (docs/planning/design/vat-return-layers-paper.md).
 */
import { useRef, type ReactNode } from 'react';

import { useFocusTrap } from '../../components/useFocusTrap';

export function ReceiptWindow({ label, active, onClose, children }: {
  label: string;
  /** False while a layer over it has the keyboard: the booking drawer, or a question about a file. */
  active: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);
  useFocusTrap(ref, {
    active,
    onEscape: onClose,
    // The layer above gave the focus back to its button in here: it stays there.
    initialFocus: (node) => (node.contains(document.activeElement) ? (document.activeElement as HTMLElement) : node),
  });
  return (
    <div
      className="vr-receipt-scrim"
      role="presentation"
      // A press that began or ended on the receipt (marking its words) is no press beside it, though the click lands here.
      onMouseDown={(e) => { pressed.current = e.target === e.currentTarget; }}
      onMouseUp={(e) => { pressed.current = pressed.current && e.target === e.currentTarget; }}
      onClick={(e) => {
        if (pressed.current && e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={ref} className="vr-receipt-window" role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}>
        {children}
      </div>
    </div>
  );
}
