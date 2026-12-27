/**
 * THE ONE PANEL OF A WORKSPACE (S8): it docks on the right and the page moves beside it. One at a time; Escape and the cross
 * close it and give the focus back to what opened it, which stays marked meanwhile. On a phone it is a full sheet.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import { usePagePanel } from '../../app/agent/store';
import { useI18n } from '../../i18n';
import { IconButton } from '../IconButton';
import type { VocabularyIcon } from '../icons/vocabulary';
import './workspace.css';

export interface PanelState {
  /** Which panel is open. */
  id: string | null;
  open: (id: string) => void;
  close: () => void;
  toggle: (id: string) => void;
}

export function usePanel(): PanelState {
  const [id, setId] = useState<string | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const open = useCallback((next: string) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setId(next);
  }, []);
  const close = useCallback(() => {
    setId(null);
    const from = opener.current;
    opener.current = null;
    window.requestAnimationFrame(() => {
      if (from?.isConnected === true) from.focus({ preventScroll: true });
    });
  }, []);
  const toggle = useCallback((next: string) => (id === next ? close() : open(next)), [id, close, open]);
  // One panel at a time (S8): the agent of the frame closes this one, and this one closes the agent.
  usePagePanel(id !== null, () => setId(null));
  return { id, open, close, toggle };
}

/** The page and the panel beside it. */
export function Workspace({ panel, children }: { panel: ReactNode; children: ReactNode }) {
  return (
    <div className="wsp">
      <div className="wsp-page">{children}</div>
      {panel}
    </div>
  );
}

/** `narrow`: a list of names, not a form, so the page keeps the width. `act`: one way on, beside the cross. */
export function DockedPanel({ title, icon, sub, narrow = false, act, onClose, children }: { title: string; icon?: ReactNode; sub?: string; narrow?: boolean; act?: { icon: VocabularyIcon; name: string; onPress: () => void }; onClose: () => void; children: ReactNode }) {
  const { t } = useI18n();
  const body = useRef<HTMLDivElement | null>(null);
  const shut = useRef(onClose);
  shut.current = onClose;
  useEffect(() => {
    body.current?.querySelector<HTMLElement>('input, button, [tabindex="0"]')?.focus({ preventScroll: true });
    const key = (e: globalThis.KeyboardEvent) => {
      // What lies over the panel (a list, a menu, a dialog) hears Escape first and closes alone.
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('[role="listbox"], [role=dialog], [role="menu"]') !== null) return;
      e.preventDefault();
      shut.current();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  return (
    <aside className={narrow ? 'wsp-panel wsp-panel--narrow' : 'wsp-panel'} aria-label={title}>
      <header className="wsp-panel__head">
        {icon === undefined ? null : <span className="wsp-panel__icon" aria-hidden="true">{icon}</span>}
        <h2 className="wsp-panel__title">{title}</h2>
        {sub === undefined ? null : <span className="wsp-panel__sub wsp-cut">{sub}</span>}
        {act === undefined ? null : <IconButton icon={act.icon} small className="wsp-panel__act" name={act.name} context={title} placement="bottom" onClick={act.onPress} />}
        <IconButton icon="close" small className="wsp-panel__close" name={t('arrange.close')} context={title} placement="bottom" onClick={onClose} />
      </header>
      <div className="wsp-panel__body" ref={body}>
        {children}
      </div>
    </aside>
  );
}
