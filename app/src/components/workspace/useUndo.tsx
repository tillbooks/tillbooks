/**
 * What just happened, and the way back: one line at the foot of the page with «Rückgängig», and Ctrl or Cmd Z for the same.
 * The page owns the steps; an undo restores the whole state before the act.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import { useI18n } from '../../i18n';
import { IconButton } from '../IconButton';
import './workspace.css';

/** How long a line stays; one that can be undone stays as long. */
const STAYS_MS = 9000;

export interface UndoLine {
  say: (text: string, undoable?: boolean) => void;
  /** Take the line away (another company's page). */
  hush: () => void;
  /** Rendered once by the page. */
  line: ReactNode;
}

/** `whileShown`: Ctrl or Cmd Z takes back only what the line still says; without it the keys walk the page's steps. */
export function useUndo({ canUndo, undo, top = false, whileShown = false }: { canUndo: () => boolean; undo: () => void; top?: boolean; whileShown?: boolean }): UndoLine {
  const { t } = useI18n();
  const [said, setSaid] = useState<{ text: string; undoable: boolean; n: number } | null>(null);
  const say = useCallback((text: string, undoable = false) => setSaid((was) => ({ text, undoable, n: (was?.n ?? 0) + 1 })), []);
  useEffect(() => {
    if (said === null) return undefined;
    const timer = window.setTimeout(() => setSaid(null), STAYS_MS);
    return () => window.clearTimeout(timer);
  }, [said]);
  const hush = useCallback(() => setSaid(null), []);
  const back = useRef(() => undefined as void);
  back.current = () => {
    if (!canUndo() || (whileShown && said?.undoable !== true)) return;
    setSaid(null);
    undo();
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.key.toLowerCase() !== 'z' || (e.target as Element).closest?.('input, textarea, [contenteditable]') != null) return;
      e.preventDefault();
      back.current();
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);
  const line =
    said === null ? null : (
      <div className={`wsp-toast${top ? ' wsp-toast--top' : ''}`} role="status">
        <span className="wsp-cut">{said.text}</span>
        {said.undoable && canUndo() ? (
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => back.current()}>
            {t('arrange.undo')}
          </button>
        ) : null}
        <IconButton icon="close" small name={t('arrange.close')} context="" onClick={hush} />
      </div>
    );
  return { say, hush, line };
}
