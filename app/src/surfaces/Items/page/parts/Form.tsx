/** What every form of the item's tabs has: the first field takes the focus, and one act beside «Lassen». */
import { useEffect, useRef } from 'react';

import { Tooltip } from '../../../../components/Tooltip';
import { useT } from '../../../../i18n';
import { useRests } from './ItemRoom';
import './form.css';

export function useFirstField() {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return ref;
}

/** `why`: what the act still waits for, said on its button. `last`: the act stands at the very end, `beside` the last fields or on a line of its own. */
export function FormButtons({ act, busy, disabled, why = '', last, onClose }: { act: string; busy: boolean; disabled?: boolean; why?: string; last?: 'beside' | 'below'; onClose: () => void }) {
  const t = useT();
  const rests = useRests();
  const box = useRef<HTMLDivElement>(null);
  // The browser drops the focus from a button that is switched off while it writes: a refusal gives it back to the form.
  const was = useRef(false);
  useEffect(() => {
    const over = was.current && !busy;
    was.current = busy;
    if (!over || (document.activeElement !== null && document.activeElement !== document.body)) return;
    const form = box.current?.closest('form');
    const [submit, input] = [form?.querySelector<HTMLElement>('[type=submit]:not(:disabled)'), form?.querySelector<HTMLElement>('input:not(:disabled)')];
    (submit ?? input)?.focus();
  }, [busy]);
  const go = (
    <button key="go" type="submit" className="btn btn--primary" disabled={busy || rests || disabled === true} aria-busy={busy} {...(why === '' ? {} : { 'aria-disabled': true })}>
      {act}
    </button>
  );
  const leave = (
    <button key="leave" type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
      {t('itemLager.act.leave')}
    </button>
  );
  const does = why === '' ? go : <Tooltip key="go" content={why}>{go}</Tooltip>;
  return (
    <div ref={box} className="ip-form__buttons" data-last={last}>
      {last !== undefined ? [leave, does] : [does, leave]}
    </div>
  );
}
