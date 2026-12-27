/** Every step of the draft, newest first, each with the way back to how it stood then (D315). */
import { useCallback, useEffect, useRef, useState } from 'react';

import { ErrorBanner, Skeleton } from '../../../components/states';
import { VOCABULARY } from '../../../components/icons';
import { formatDate, useT } from '../../../i18n';
import { bookDayOf, bookTimeZone } from '../../../lib/bookDay';
import { isErr, type Err } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import { amountText, quantityText } from './figures';
import { Ib, NoteMark } from './parts';

const RestoreGlyph = VOCABULARY.restore.glyph;

interface Change {
  what: string;
  field?: string;
  position?: number;
  before?: unknown;
  after?: unknown;
  line?: { description?: string | null };
  part?: { kind?: string; label?: string | null; body?: string | null };
}
interface Revision {
  revisionId: string;
  act: string;
  changes: Change[];
  undone: boolean;
  actor: string | null;
  /** This step cannot be taken back: the customer was merged into another. */
  stays?: string;
  at: string;
}

/** Day and minute of a step, on the book's own clock. */
function whenText(instant: string): string {
  const time = new Intl.DateTimeFormat('de-CH', { timeZone: bookTimeZone(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(instant));
  return `${formatDate(bookDayOf(instant))}, ${time}`;
}

const MONEY = new Set(['unitPriceMinor']);

export function HistoryList({ workspaceId, documentId, version, onRestore, locked, contactName }: { workspaceId: string; documentId: string; version: string; onRestore: (revisionId: string) => void; locked: boolean; contactName: (id: string) => string | undefined }) {
  const t = useT();
  const client = useClient();
  const [rows, setRows] = useState<Revision[] | null>(null);
  const [error, setError] = useState<Err | null>(null);
  // Only the last question counts: a slow answer to an earlier one would hide the newest step.
  const asked = useRef(0);
  const load = useCallback(async () => {
    const mine = ++asked.current;
    const { body } = await client.call('document_history', { workspaceId, documentId });
    if (mine !== asked.current) return;
    if (isErr(body)) setError(body);
    else {
      setError(null);
      setRows((body.revisions as Revision[] | undefined) ?? []);
    }
  }, [client, workspaceId, documentId]);
  useEffect(() => void load(), [load, version]);

  const value = (field: string, v: unknown): string => {
    if (v === null || v === undefined || v === '') return '–';
    if (MONEY.has(field) && typeof v === 'number') return amountText(v);
    if (field === 'quantityMilli' && typeof v === 'number') return quantityText(v);
    if (field === 'contactId') return contactName(String(v)) ?? '–';
    if (/date|until|supply/i.test(field) && typeof v === 'string' && /^\d{4}-/.test(v)) return formatDate(v);
    if (typeof v === 'boolean') return t(v ? 'beleg.history.yes' : 'beleg.history.no');
    const s = String(v).split('\n')[0] ?? '';
    return s.length > 40 ? `${s.slice(0, 39)}…` : s;
  };
  const fieldWord = (field: string): string => {
    const key = `beleg.history.field.${field}`;
    const word = t(key);
    return word === key ? t('beleg.history.field.other') : word;
  };
  const words = (c: Change): string => {
    if (c.what === 'field') return `${fieldWord(c.field ?? '')}: ${value(c.field ?? '', c.before)} → ${value(c.field ?? '', c.after)}`;
    if (c.what === 'line_changed') return `${t('beleg.history.position', { n: c.position ?? 0 })}, ${fieldWord(c.field ?? '')}: ${value(c.field ?? '', c.before)} → ${value(c.field ?? '', c.after)}`;
    if (c.what === 'part_changed') return `${fieldWord(c.field ?? '')}: ${value(c.field ?? '', c.before)} → ${value(c.field ?? '', c.after)}`;
    const name = value('description', c.line?.description ?? c.part?.label ?? c.part?.body ?? (c.part?.kind === undefined ? null : t(`beleg.part.${c.part.kind}`)));
    return t(`beleg.history.${c.what}`, { n: c.position ?? 0, name });
  };
  if (error !== null) return <ErrorBanner error={error} onRetry={() => void load()} />;
  if (rows === null) return <Skeleton rows={4} height={32} />;
  return (
    <ol className="beleg-history">
      {rows.map((r, i) => (
        <li key={r.revisionId} className={r.undone ? 'is-undone' : undefined}>
          <div>
            <span>{r.changes.length === 0 ? t(`beleg.history.act.${r.act}`) : words(r.changes[0] as Change)}</span>
            {r.changes.length > 1 && <span className="beleg-dim"> {t('beleg.history.more', { n: r.changes.length - 1 })}</span>}
            <span className="beleg-dim beleg-history-by">
              {whenText(r.at)}
              {r.actor === null ? '' : `, ${t(r.actor.startsWith('agent') ? 'document.detail.actor.agent' : r.actor === 'system' ? 'document.detail.actor.system' : 'beleg.history.person')}`}
              {['undo', 'restore', 'item_changes', 'outside'].includes(r.act) && `, ${t(`beleg.history.act.${r.act}`)}`}
            </span>
            <NoteMark note={r.stays === undefined ? undefined : { text: t('beleg.note.stays.text'), tip: t('beleg.note.stays.tip') }} />
          </div>
          {i > 0 && !locked && (
            <Ib name={t('beleg.history.back')} onClick={() => onRestore(r.revisionId)}>
              <RestoreGlyph size={16} />
            </Ib>
          )}
        </li>
      ))}
    </ol>
  );
}
