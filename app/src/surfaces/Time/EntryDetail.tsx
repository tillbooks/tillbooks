/**
 * D239: the row detail of a time entry (layout A, a list with a row detail): why it no longer moves (pj-appr-why),
 * who changed what (pj-te-history, `time_history`), and the two backward acts with their required reason
 * (pj-appr-reject `time_reject`, pj-appr-reopen `time_reopen`, the latter only while the setting allows it).
 */
import { useEffect, useState, type ReactNode } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useT, formatDate } from '../../i18n';
import { DetailDrawer } from '../../components/DetailDrawer';
import { formatMinutes, type TimeEntry } from './model';
import { bookDayOf } from '../../lib/bookDay';

/** The changed columns a person reads in the trail, by their screen names; the rest stay in the engine's record. */
const FIELD_LABEL: Record<string, string> = {
  minutes: 'time.col.duration',
  billable_minutes: 'time.field.billableMinutes',
  started_at: 'time.col.date',
  notes: 'time.field.notes',
  billable: 'time.field.billable',
  status: 'time.col.status',
};

function shown(key: string, value: unknown): string {
  if (value === null || value === undefined) return '–';
  if ((key === 'minutes' || key === 'billable_minutes') && typeof value === 'number') return formatMinutes(value);
  if (key === 'started_at' && typeof value === 'string') return formatDate(bookDayOf(value));
  return String(value);
}

interface HistoryEvent {
  id: string;
  at: string;
  actor: string;
  action: string;
  changes: Record<string, [unknown, unknown]>;
  reason: string | null;
}

export interface EntryDetailProps {
  workspaceId: string;
  entry: TimeEntry;
  projectLabel: (id: string) => string;
  personLabel: (id: string) => string;
  canApprove: boolean;
  reopenAllowed: boolean;
  saving: boolean;
  onReturn: (verb: 'time_reject' | 'time_reopen', reason: string) => void;
  onClose: () => void;
  children?: ReactNode;
}

export function EntryDetail({ workspaceId, entry, projectLabel, personLabel, canApprove, reopenAllowed, saving, onReturn, onClose, children }: EntryDetailProps) {
  const t = useT();
  const client = useClient();
  const [events, setEvents] = useState<HistoryEvent[]>([]);
  const [reason, setReason] = useState('');

  useEffect(() => {
    let live = true;
    void client.call('time_history', { workspaceId, entryId: entry.id }).then(({ body }) => {
      if (live && !isErr(body)) setEvents(((body as unknown as { events?: HistoryEvent[] }).events ?? []).slice().reverse());
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, entry.id, entry.status, entry.minutes]);

  const rejectable = canApprove && (entry.status === 'submitted' || entry.status === 'approved');
  const reopenable = canApprove && reopenAllowed && (entry.status === 'approved' || entry.status === 'locked');
  const why = entry.frozenBy;

  return (
    <DetailDrawer open onClose={onClose} title={`${projectLabel(entry.projectId)} · ${formatDate(entry.workDay)}`} closeLabel={t('time.detail.close')}>
      <dl className="time-detail">
        <dt>{t('time.col.user')}</dt>
        <dd>{personLabel(entry.userId)}</dd>
        <dt>{t('time.col.duration')}</dt>
        <dd className="t-money">{entry.minutes === null ? t('time.timer.badge') : formatMinutes(entry.minutes)}</dd>
        {entry.billedMinutes !== null && entry.minutes !== null && entry.billedMinutes !== entry.minutes && (
          <>
            <dt>{t('time.field.billableMinutes')}</dt>
            <dd className="t-money">{formatMinutes(entry.billedMinutes)}</dd>
          </>
        )}
      </dl>

      {why !== null && (
        <section aria-label={t('time.detail.why')} className="time-detail-why">
          {why.approvedAt !== null && <p>{t('time.detail.approvedOn', { date: formatDate(bookDayOf(why.approvedAt)), who: personLabel(why.approvedBy ?? '') })}</p>}
          {why.lockedAt !== null && <p>{t('time.detail.lockedOn', { date: formatDate(bookDayOf(why.lockedAt)) })}</p>}
          {why.documentId !== null && <p>{t('time.detail.billedOn', { document: why.documentNumber ?? why.documentId })}</p>}
        </section>
      )}
      {entry.returnReason !== null && <p className="time-detail-note">{t('time.detail.returned', { reason: entry.returnReason })}</p>}
      {entry.overrideReason !== null && <p className="time-detail-note">{t('time.detail.override', { reason: entry.overrideReason })}</p>}

      {children}

      {(rejectable || reopenable) && (
        <form
          className="time-editor"
          aria-label={rejectable ? t('time.action.reject') : t('time.action.reopen')}
          onSubmit={(e) => {
            e.preventDefault();
            if (reason.trim() === '') return;
            onReturn(rejectable && entry.status !== 'locked' ? 'time_reject' : 'time_reopen', reason);
          }}
        >
          <label className="time-field">
            <span>{t('time.field.reason')}</span>
            <input className="field" type="text" value={reason} onChange={(e) => setReason(e.target.value)} required />
          </label>
          <div className="time-editor-actions">
            {rejectable && (
              <button type="submit" className="btn btn--secondary btn--sm" disabled={saving || reason.trim() === ''}>
                {t('time.action.reject')}
              </button>
            )}
            {reopenable && (
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={saving || reason.trim() === ''}
                onClick={() => onReturn('time_reopen', reason)}
              >
                {t('time.action.reopen')}
              </button>
            )}
          </div>
        </form>
      )}

      <section aria-label={t('time.detail.history')} className="time-history">
        <h3 className="time-rates-title">{t('time.detail.history')}</h3>
        {events.length === 0 ? (
          <p className="time-rates-empty">{t('time.detail.empty')}</p>
        ) : (
          <ol className="time-history-list">
            {events.map((ev) => (
              <li key={ev.id}>
                <span className="time-history-when">{formatDate(bookDayOf(ev.at))}</span>{' '}
                <b>{t(`time.history.${ev.action}`)}</b> · {personLabel(ev.actor)}
                {Object.keys(ev.changes).length > 0 && (
                  <span className="time-notes">
                    {' '}
                    ({Object.entries(ev.changes)
                      .filter(([k]) => FIELD_LABEL[k] !== undefined)
                      .map(([k, [from, to]]) => `${t(FIELD_LABEL[k] as string)}: ${shown(k, from)} → ${shown(k, to)}`)
                      .join(', ')}
                    )
                  </span>
                )}
                {ev.reason !== null && <span className="time-notes"> · {ev.reason}</span>}
              </li>
            ))}
          </ol>
        )}
      </section>
    </DetailDrawer>
  );
}
