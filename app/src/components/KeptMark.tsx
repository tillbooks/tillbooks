/**
 * In the head of a form that opened with an entry begun earlier: one icon starts it again, and «Rückgängig» stands in its
 * place until something new begins. When a save of it had no clear answer, or TILL has it otherwise, the head says so
 * first, with a (?) for what to do, and a button says that this one is another entry.
 */
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';

import { useT } from '../i18n';
import type { KeptForm } from '../lib/useKeptForm';
import { HelpHint } from './HelpHint';
import { IconButton } from './IconButton';
import { KeptGone } from './keptGone';
import { Status } from './Status';
import { Tooltip } from './Tooltip';
import './KeptMark.css';

/** For the head it stands in: the doubt gets a line of its own. */
export const keptHead = (form: KeptForm | undefined): string => (form !== undefined && form.doubt !== null ? ' kept-head--doubt' : '');

/** Around the fields of a kept form: a choice that has left its list says so. */
export function KeptScope({ form, children }: { form: KeptForm; children: ReactNode }) {
  const t = useT();
  return <KeptGone.Provider value={form.held ? t('shell.kept.gone') : null}>{children}</KeptGone.Provider>;
}

/** Under a line's text that an article was picked into: the article goes out with the line, so it is said when it has left the list. */
export function KeptItemGone({ id, items }: { id: string | undefined; items: readonly { id: string }[] | null }) {
  const t = useT();
  const gone = useContext(KeptGone);
  if (gone === null || id === undefined || id === '' || items?.some((one) => one.id === id) === true) return null;
  return <span className="kept-gone">{t('shell.kept.itemGone')}</span>;
}

export function KeptMark({ form }: { form: KeptForm }) {
  const t = useT();
  // Only an entry found on opening, or one in doubt, needs a way out; while somebody types, the head stays still.
  const [found, setFound] = useState(form.held);
  const mark = useRef<HTMLSpanElement>(null);
  const [tookBack, setTookBack] = useState(false);
  // The button under the keyboard is gone after each of the two acts: the focus goes to the one that took its place.
  useEffect(() => {
    if (tookBack) mark.current?.querySelector<HTMLElement>('[data-icon="reset"]')?.focus();
  }, [tookBack]);
  const { undo } = form;
  if (undo !== null) {
    return (
      <span className="kept-mark kept-mark--undo">
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          autoFocus
          onClick={() => {
            setFound(true);
            setTookBack(true);
            undo();
          }}
        >
          {t('shell.kept.undo')}
        </button>
      </span>
    );
  }
  const doubt = form.doubt !== null;
  if (!form.held || (!found && !doubt)) return null;
  return (
    <span className="kept-mark" ref={mark}>
      {doubt && (
        <span className="kept-mark__doubt">
          <span className="kept-mark__unanswered">
            <span role="status"><Status kind="warn" label={t('shell.kept.unanswered')} /></span>
            <HelpHint label={t('shell.kept.ask')} title={t('shell.kept.unanswered')} body={t('shell.kept.hint')} />
          </span>
          <Tooltip content={t('shell.kept.asNewContext')}>
            <button type="button" className="btn btn--ghost btn--sm" onClick={form.asNew}>{t('shell.kept.asNew')}</button>
          </Tooltip>
        </span>
      )}
      <IconButton
        icon="reset"
        placement="left"
        name={t('shell.kept.discard')}
        context={t(form.record === null ? 'shell.kept.context' : 'shell.kept.contextRecord')}
        onClick={() => {
          setTookBack(false);
          form.discard();
        }}
      />
    </span>
  );
}
