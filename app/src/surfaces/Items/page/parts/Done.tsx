/**
 * The line that says how an act ended, with the one step back beside it, and another
 * reading of the same act where there is one. Eight seconds, like the menu editor's; while the
 * pointer or the focus is on it, or something is written, it stays, and so does everything that did not happen. The step back
 * is a booking of its own (nothing booked is ever taken away), so it goes over the desk like every other act.
 */
import { useEffect, useState } from 'react';

import { IconButton } from '../../../../components/IconButton';
import { useT } from '../../../../i18n';
import type { Desk, Line } from '../../../../lib/desk';
import { useDeskNow } from '../../../../lib/useDesk';
import { useHome, useItemRoom } from './ItemRoom';
import './Done.css';

const STAYS_MS = 8000;
/** No answer came: whether it was undone is not known. */
const OPEN = new Set(['read_again', 'unsure']);

export function Done() {
  const { desk } = useItemRoom();
  const home = useHome();
  const { line, busy } = useDeskNow(desk);
  return line === null ? null : <Said key={line.id} desk={desk} line={line} busy={busy} home={home} />;
}

function Said({ desk, line, busy, home }: { desk: Desk; line: Line; busy: boolean; home: () => void }) {
  const t = useT();
  const [held, setHeld] = useState(false);
  // Drawn anew long after its act: the step back would write an old state over newer ones.
  const [old] = useState(() => Date.now() - line.at > STAYS_MS);
  const { id, bad } = line;
  useEffect(() => desk.seen(id), [desk, id]);
  useEffect(() => {
    if (held || busy || bad) return undefined;
    const timer = setTimeout(() => desk.close(id), STAYS_MS);
    return () => clearTimeout(timer);
  }, [desk, id, held, busy, bad]);
  return (
    <div className="ip-done" role="status" onPointerEnter={() => setHeld(true)} onPointerLeave={() => setHeld(false)} onFocus={() => setHeld(true)} onBlur={() => setHeld(false)}>
      <span>{line.refused === undefined ? line.text : t(OPEN.has(line.refused.error) ? 'itemLager.undoOpen' : 'itemLager.notUndone', { what: line.text, why: line.why(line.refused) })}</span>
      {line.other === undefined || old ? null : (
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          disabled={busy}
          onClick={() => {
            const { act } = line.other!;
            desk.close(id);
            void desk.beside(act);
            home();
          }}
        >
          {line.other.word}
        </button>
      )}
      {line.undo === undefined || old ? null : (
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          disabled={busy}
          onClick={() =>
            void desk.back(id).then((went) => {
              if (went === true) home();
            })
          }
        >
          {t('itemLager.undo')}
        </button>
      )}
      <IconButton
        icon="close"
        small
        name={t('itemLager.close')}
        context={t('itemLager.note')}
        onClick={() => {
          desk.close(id);
          home();
        }}
      />
    </div>
  );
}
