/**
 * D271 (owner's pick B "Zwei Stapel", 12.12.2026, his correction: "use clearer, minimalistic messaging with clear hover
 * effects/explanations"): the receipt column's mark on a bank line, on Bank, Pendenzen and the Übersicht card alike.
 *
 *  - A SOLID paperclip with a number: so many Belege belong to the line, attached now or attached when the Vorschlag
 *    is confirmed. Hover says which; a click opens the preview of the files below the mark.
 *  - A DASHED paperclip, no number: nothing attached yet. With a fitting receipt found, a click opens it in the preview
 *    with «Anhängen»; without one, a click starts the line's own attach action.
 *  - Nothing where the line needs no receipt.
 *
 * One ink, no warning colour, no glyph beside the number. The words live in the tooltip and the accessible name.
 * The preview is a card under the mark, kept in view (`useKeepInView`), closed by Escape (focus back on the mark) or
 * a press outside it.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

import { useT } from '../../i18n';
import { FloatingCard } from '../FloatingCard';
import { Tooltip } from '../Tooltip';
import { IconButton } from '../IconButton';
import { VOCABULARY } from '../icons';
import type { ReceiptState } from './receipt';

const ClipGlyph = VOCABULARY.attach.glyph;

/** The words of a mark, on hover and as its accessible name (the owner's exact phrasing). */
export function receiptWords(t: ReturnType<typeof useT>, state: ReceiptState): string | null {
  if (state.kind === 'has') {
    const n = state.attached + state.coming;
    return state.attached > 0 ? t(`lines.receipt.attached.${n === 1 ? 'one' : 'other'}`, { count: n }) : t(`lines.receipt.coming.${n === 1 ? 'one' : 'other'}`, { count: n });
  }
  if (state.kind === 'candidate') return t(`lines.receipt.candidate.${state.found === 1 ? 'one' : 'other'}`, { count: state.found });
  if (state.kind === 'missing') return t('lines.receipt.missing');
  return null;
}

export interface ReceiptMarkProps {
  state: ReceiptState;
  /** The dashed mark without a candidate: the line's own attach action; null where the person may not attach. */
  onAttach?: (() => void) | null;
  /** The preview's files (attached, coming with the Vorschlag, or the candidate), drawn only while it is open. */
  peek?: () => ReactNode;
  /** A candidate's «Anhängen» in the preview; null where the person may not assign it. */
  onAssignCandidate?: (() => void) | null;
}

export function ReceiptMark({ state, onAttach = null, peek, onAssignCandidate = null }: ReceiptMarkProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      (buttonRef.current ?? wrapRef.current?.querySelector<HTMLButtonElement>('button[data-receipt]') ?? null)?.focus();
    };
    const onDown = (event: PointerEvent) => {
      // The preview is in the overlay layer, outside the wrapper in the DOM: a press inside it is inside.
      if (event.target instanceof Node && ((wrapRef.current?.contains(event.target) ?? false) || (panelRef.current?.contains(event.target) ?? false))) return;
      setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [open]);

  const words = receiptWords(t, state);
  if (state.kind === 'none' || words === null) return null;

  if (state.kind === 'missing') {
    // The icon-only act goes through the shared IconButton: its tooltip carries the words.
    if (onAttach !== null) return <IconButton icon="attach" small name={words} context={null} className="bz-rc bz-rc--none" data-receipt="missing" onClick={onAttach} />;
    return (
      <Tooltip content={words}>
        <span className="bz-rc bz-rc--none" role="img" aria-label={words} data-receipt="missing" tabIndex={-1}>
          <ClipGlyph size={16} aria-hidden="true" />
        </span>
      </Tooltip>
    );
  }

  const has = state.kind === 'has';
  const heads: string[] = has
    ? [
        ...(state.attached > 0 ? [t(`lines.receipt.peekAttached.${state.attached === 1 ? 'one' : 'other'}`, { count: state.attached })] : []),
        ...(state.coming > 0 ? [t(`lines.receipt.peekComing.${state.coming === 1 ? 'one' : 'other'}`, { count: state.coming })] : []),
      ]
    : [t(`lines.receipt.peekCandidate.${state.found === 1 ? 'one' : 'other'}`, { count: state.found })];
  return (
    <span className="bz-rc-wrap" ref={wrapRef}>
      {has ? (
        <Tooltip content={words} suppressed={open}>
          <button
            ref={buttonRef}
            type="button"
            className="bz-rc bz-rc--has"
            aria-label={words}
            aria-expanded={open}
            aria-controls={open ? panelId : undefined}
            data-receipt="has"
            onClick={() => setOpen((o) => !o)}
          >
            <ClipGlyph size={16} aria-hidden="true" />
            <span className="t-num">{state.attached + state.coming}</span>
          </button>
        </Tooltip>
      ) : (
        // A candidate's mark has no number, so it is the shared IconButton (its tooltip carries the words).
        <IconButton
          icon="attach"
          small
          name={words}
          context={null}
          className="bz-rc bz-rc--none"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          data-receipt="candidate"
          onClick={() => setOpen((o) => !o)}
        />
      )}
      <FloatingCard open={open} anchorRef={wrapRef} cardRef={panelRef} onDismiss={() => setOpen(false)} id={panelId} className="bz-rc-peek" role="group" aria-label={words} data-bz-control="">
          {heads.map((h) => (
            <span key={h} className="bz-rc-peek__head">
              <ClipGlyph size={16} aria-hidden="true" />
              {h}
            </span>
          ))}
          {peek?.()}
          {!has && onAssignCandidate !== null && (
            <button
              type="button"
              className="btn btn--secondary btn--sm bz-rc-peek__act"
              onClick={() => {
                setOpen(false);
                onAssignCandidate();
              }}
            >
              {t('lines.receipt.assign')}
            </button>
          )}
      </FloatingCard>
    </span>
  );
}
