/** «Ansicht»: the views by name. A name kept is a view of one's own; from then on every change goes into it at once. */
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';

import { useI18n } from '../../i18n';
import { FloatingCard } from '../FloatingCard';
import { IconButton } from '../IconButton';
import { ChevronDownGlyph, VOCABULARY } from '../icons';
import { MAX_NAME, START } from './arrangement';
import './workspace.css';

export interface ViewsMenuProps {
  views: readonly { id: string; name: string }[];
  current: string;
  /** The open view is not as the page ships. */
  changed: boolean;
  onOpen: (id: string) => void;
  /** Answers whether it was kept. */
  onKeep: (name: string) => boolean;
  onRemove: (id: string) => void;
  onReset: () => void;
  /** Takes back what was arranged last; it stands in the menu, nothing announces it (S23, S24). */
  onUndo: () => void;
  canUndo: () => boolean;
}

export function ViewsMenu({ views, current, changed, onOpen, onKeep, onRemove, onReset, onUndo, canUndo }: ViewsMenuProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const anchor = useRef<HTMLButtonElement | null>(null);
  const card = useRef<HTMLDivElement | null>(null);
  const id = useId();
  const Check = VOCABULARY.done.glyph;
  const Reset = VOCABULARY.reset.glyph;
  const Undo = VOCABULARY.undo.glyph;
  const all = [{ id: START, name: t('arrange.views.standard') }, ...views];
  const close = useCallback((back: boolean) => {
    setOpen(false);
    setName('');
    if (back) anchor.current?.focus();
  }, []);
  useEffect(() => {
    if (!open) return undefined;
    card.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
    const down = (e: MouseEvent) => {
      const at = e.target as Node;
      if (card.current?.contains(at) !== true && anchor.current?.contains(at) !== true) close(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      close(true);
    };
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('mousedown', down);
      document.removeEventListener('keydown', key);
    };
  }, [open, close]);
  const keep = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim() !== '' && onKeep(name)) close(true);
  };
  const walk = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const by = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (by === undefined) return;
    e.preventDefault();
    const stops = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')];
    stops[(stops.indexOf(document.activeElement as HTMLElement) + by + stops.length) % stops.length]?.focus();
  };
  return (
    <>
      <button type="button" ref={anchor} className="btn btn--ghost wsp-views" aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => (open ? close(false) : setOpen(true))}>
        <span className="wsp-views__word">{t('arrange.views.label')}</span>
        <span className="wsp-cut">{all.find((v) => v.id === current)?.name}</span>
        <ChevronDownGlyph size={16} />
      </button>
      <FloatingCard open={open} anchorRef={anchor} cardRef={card} align="end" estimate={220} dialog follow id={id} aria-label={t('arrange.views.label')} className="wsp-menu" onDismiss={() => close(false)}>
        <div role="radiogroup" aria-label={t('arrange.views.label')} onKeyDown={walk}>
          {all.map((v) => {
            const on = v.id === current;
            return (
              <div key={v.id} className="wsp-menu__line">
                <button
                  type="button"
                  role="radio"
                  aria-checked={on}
                  tabIndex={on ? 0 : -1}
                  className="wsp-menu__row"
                  onClick={() => {
                    if (!on) onOpen(v.id);
                    close(true);
                  }}
                >
                  <span className="wsp-menu__check" aria-hidden="true">
                    {on ? <Check size={16} /> : null}
                  </span>
                  <span className="wsp-cut">{v.name}</span>
                  {on && v.id === START && changed ? <span className="wsp-menu__note">{t('arrange.views.changed')}</span> : null}
                </button>
                {v.id === START ? null : <IconButton quiet={false} icon="close" small name={t('arrange.views.remove', { name: v.name })} context={t('arrange.views.removeTip')} onClick={() => onRemove(v.id)} />}
              </div>
            );
          })}
        </div>
        <form className="wsp-menu__keep" onSubmit={keep}>
          <input className="field" value={name} maxLength={MAX_NAME} placeholder={t('arrange.views.name')} aria-label={t('arrange.views.name')} autoComplete="off" onChange={(e) => setName(e.target.value)} />
          <button type="submit" className="btn btn--secondary" disabled={name.trim() === ''}>
            {t('arrange.views.keep')}
          </button>
        </form>
        <button
          type="button"
          className="wsp-menu__row"
          disabled={!changed}
          onClick={() => {
            onReset();
            close(true);
          }}
        >
          <span className="wsp-menu__check" aria-hidden="true">
            <Reset size={16} />
          </span>
          {t('arrange.reset')}
        </button>
        {canUndo() && (
          <button
            type="button"
            className="wsp-menu__row"
            onClick={() => {
              onUndo();
              close(true);
            }}
          >
            <span className="wsp-menu__check" aria-hidden="true">
              <Undo size={16} />
            </span>
            {t('arrange.undo')}
          </button>
        )}
      </FloatingCard>
    </>
  );
}
