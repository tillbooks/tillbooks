/** The ticked rows of a draft as a «Vorlage» (US-A10.33): how many, their name, kept. Nothing of the document changes. */
import { useRef, useState, type FormEvent } from 'react';

import { useWorkspaceId } from '../../../app/workspace';
import { useT } from '../../../i18n';
import { isErr, type Err } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import { idemKey } from '../model';
import { usePage } from './pageContext';
import { refusalWords } from './refusal';

/** `rows`: the ticked rows in their order. `lines`: how many of them are positions. */
export function KeepRows({ rows, lines, onKept }: { rows: readonly string[]; lines: number; onKept: () => void }) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId() as string;
  const { draft } = usePage();
  const [name, setName] = useState<string | null>(null);
  const [out, setOut] = useState(false);
  const [error, setError] = useState<Err | null>(null);
  // An answer that was lost is asked for again under the same key; other words or rows are another act.
  const sent = useRef({ what: '', key: '' });

  const keep = async (e: FormEvent) => {
    e.preventDefault();
    const said = (name ?? '').trim();
    if (said === '' || out) return;
    setOut(true);
    setError(null);
    // What was typed in the rows goes with them.
    await draft.store.flush();
    const documentId = draft.store.get().view?.document.id;
    const from = { documentId, rowIds: rows.map((id) => draft.store.idOf(id)) };
    const what = JSON.stringify([said, from, draft.store.get().view?.document.draftVersion]);
    if (sent.current.what !== what) sent.current = { what, key: idemKey('line-set') };
    const { body } = await client.call('line_set_save', { workspaceId, name: said, from, idempotencyKey: sent.current.key });
    setOut(false);
    if (isErr(body)) return setError(body);
    setName(null);
    onKept();
  };

  if (name === null) {
    return (
      <div className="beleg-keep">
        <button type="button" className="btn btn--secondary" onClick={() => setName('')}>
          {t(lines === 1 ? 'beleg.sets.keepOne' : 'beleg.sets.keep', { n: lines })}
        </button>
      </div>
    );
  }
  return (
    <form className="beleg-keep" onSubmit={(e) => void keep(e)}>
      <input
        className="beleg-f"
        autoFocus
        aria-label={t('beleg.sets.name')}
        placeholder={t('beleg.sets.name')}
        value={name}
        maxLength={200}
        aria-invalid={error !== null || undefined}
        aria-describedby={error === null ? undefined : 'beleg-keep-why'}
        onChange={(e) => {
          setName(e.target.value);
          setError(null);
        }}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return;
          e.stopPropagation();
          setName(null);
          setError(null);
        }}
      />
      <button type="submit" className="btn beleg-ink" disabled={name.trim() === '' || out}>
        {t('beleg.sets.save')}
      </button>
      <button
        type="button"
        className="btn btn--ghost"
        onClick={() => {
          setName(null);
          setError(null);
        }}
      >
        {t('beleg.sets.cancel')}
      </button>
      {error !== null && (
        <p id="beleg-keep-why" className="beleg-bad" role="alert">
          {refusalWords(t, error)}
        </p>
      )}
    </form>
  );
}
