/**
 * The acts with choices open in place, above the report they change (D313): the schedule, the history, on a phone the
 * name. Escape and the cross close them; nothing in them is saved by a button (D315).
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';

import { useT } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { IconButton } from '../../components/IconButton';
import { Segmented } from '../../components/Segmented';
import { Select } from '../../components/Select';
import type { PeriodSpan, PeriodWhich } from '../../../../src/core/reports/statementPeriod.js';
import { SCHEDULE_START, once, parseSchedule, scheduleInput, type SavedReport, type Schedule } from './saved';

export function InPlace({ label, head, onClose, children }: { label: string; /** Names the card on its first line, with what belongs beside the name. */ head?: ReactNode; onClose: () => void; children: ReactNode }) {
  const root = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    // The first control of the content, in a switch the chosen one; where nothing is chosen yet, the card itself. A
    // second Enter then stores nothing.
    const first = [...(root.current?.querySelectorAll<HTMLElement>('input, button') ?? [])].find((control) => control.tabIndex >= 0 && control.closest('.rp-inplace-head') === null);
    const open = first?.getAttribute('role') === 'radio' && first.getAttribute('aria-checked') !== 'true';
    (open ? root.current : first)?.focus({ preventScroll: true });
  }, []);
  return (
    <div
      ref={root}
      className={`rp-card rp-inplace${head === undefined ? '' : ' rp-inplace--head'}`}
      role="group"
      tabIndex={-1}
      aria-label={label}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented) onClose();
      }}
    >
      {head !== undefined && (
        <div className="rp-inplace-head">
          <h3>{label}</h3>
          {head}
        </div>
      )}
      {children}
      <IconButton icon="close" small context={label} className="rp-inplace-close" onClick={onClose} />
    </div>
  );
}

/** Puts a write behind the ones of the same page that are still on their way, so the last choice is the last one stored. */
export type Enqueue = <T>(work: () => Promise<T>) => Promise<T>;

export type MovingRule = { span: PeriodSpan; which: PeriodWhich };

/** Monday first, the Swiss week; the values stay the engine's 0 to 6 (Sunday is 0). */
const WEEK = [1, 2, 3, 4, 5, 6, 0] as const;

/**
 * The schedule is NOTED, nothing runs or sends it here: the card says so beside the recipients. Every choice is stored
 * at once; a field is stored when it is left.
 */
export function ScheduleCard({ report, enqueue, onChanged, onClose }: { report: SavedReport; enqueue: Enqueue; onChanged: (answer: Record<string, unknown>) => void; onClose: () => void }) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [schedule, setSchedule] = useState<Schedule | null>(() => parseSchedule(report.schedule));
  const [recipients, setRecipients] = useState(report.recipients.join(', '));
  const [format, setFormat] = useState(report.format);
  const [failed, setFailed] = useState<string | null>(null);
  const stored = useRef({ recipients: report.recipients.join(', '), schedule: JSON.stringify(parseSchedule(report.schedule)) });

  const fail = (code: string) => setFailed(code === 'invalid_schedule' ? t('reports.schedule.invalid') : code === 'invalid_input' ? t('reports.schedule.invalidInput') : t('reports.error.act'));

  const note = async (next: Schedule | null, to: string) => {
    const list = to.split(/[,;\s]+/).filter((part) => part !== '');
    const before = stored.current;
    stored.current = { recipients: to, schedule: JSON.stringify(next) };
    const response = await enqueue(() => client.call('reports_schedule', {
      workspaceId,
      reportId: report.id,
      schedule: next === null ? null : scheduleInput(next),
      recipients: next === null ? [] : list,
      idempotencyKey: once('schedule'),
    }));
    if (isErr(response.body)) {
      stored.current = before;
      fail(response.body.error);
      return;
    }
    setFailed(null);
    onChanged(response.body as Record<string, unknown>);
  };
  const change = (part: Partial<Schedule>, write: boolean) => {
    const next = { ...(schedule ?? SCHEDULE_START), ...part };
    setSchedule(next);
    if (write) void note(next, recipients);
  };
  /** A field is stored when it is left, and only when it was changed. */
  const leave = () => {
    if (schedule !== null && (JSON.stringify(schedule) !== stored.current.schedule || recipients !== stored.current.recipients)) void note(schedule, recipients);
  };
  // Left by the browser's Back or another report, without leaving the field first.
  const leaving = useRef(leave);
  leaving.current = leave;
  useEffect(() => () => leaving.current(), []);
  const chooseFormat = async (value: 'csv' | 'pdf') => {
    setFormat(value);
    const response = await enqueue(() => client.call('reports_update', { workspaceId, reportId: report.id, patch: { format: value }, idempotencyKey: once('format') }));
    if (isErr(response.body)) {
      setFormat(format);
      fail(response.body.error);
      return;
    }
    setFailed(null);
    onChanged(response.body as Record<string, unknown>);
  };

  return (
    <InPlace
      label={t('reports.action.schedule')}
      onClose={onClose}
      head={
        <>
          <span className="rp-hint">{t('reports.schedule.cloud')}</span>
          {report.schedule !== null && (
            <button
              type="button"
              className="rp-link"
              onClick={() => {
                setSchedule(null);
                setRecipients('');
                void note(null, '');
              }}
            >
              {t('reports.schedule.remove')}
            </button>
          )}
        </>
      }
    >
      <div className="rp-inplace-form">
        <div className="rp-field rp-field--auto">
          <span>{t('reports.schedule.frequency')}</span>
          <Segmented
            label={t('reports.schedule.frequency')}
            value={(schedule?.freq ?? '') as string}
            onChange={(value) => change({ freq: value as Schedule['freq'] }, true)}
            options={(['daily', 'weekly', 'monthly'] as const).map((value) => ({ value: value as string, label: t(`reports.schedule.${value}`) }))}
          />
        </div>
        {schedule !== null && (
          <>
            {schedule.freq === 'weekly' && (
              <div className="rp-field rp-field--day">
                <span>{t('reports.schedule.weekdayLabel')}</span>
                <Select
                  value={String(schedule.weekday)}
                  onChange={(value) => change({ weekday: Number(value) }, true)}
                  options={WEEK.map((day) => ({ value: String(day), label: t(`reports.schedule.weekday.${String(day)}`) }))}
                  ariaLabel={t('reports.schedule.weekdayLabel')}
                />
              </div>
            )}
            {schedule.freq === 'monthly' && (
              <label className="rp-field rp-field--short">
                <span>{t('reports.schedule.dayOfMonth')}</span>
                <input
                  className="field"
                  type="number"
                  min={1}
                  max={28}
                  value={Number.isNaN(schedule.dayOfMonth) ? '' : schedule.dayOfMonth}
                  onChange={(event) => change({ dayOfMonth: event.target.valueAsNumber }, false)}
                  onBlur={leave}
                />
              </label>
            )}
            <label className="rp-field rp-field--time">
              <span>{t('reports.schedule.time')}</span>
              <input className="field" type="time" value={schedule.at} onChange={(event) => change({ at: event.target.value }, false)} onBlur={leave} />
            </label>
            <label className="rp-field">
              <span>{t('reports.schedule.recipients')}</span>
              <input
                className="field"
                value={recipients}
                onChange={(event) => setRecipients(event.target.value)}
                onBlur={leave}
              />
            </label>
            <div className="rp-field rp-field--auto">
              <span>{t('reports.schedule.format')}</span>
              <Segmented label={t('reports.schedule.format')} value={format} onChange={(value) => void chooseFormat(value as 'csv' | 'pdf')} options={[{ value: 'pdf', label: 'PDF' }, { value: 'csv', label: 'CSV' }]} />
            </div>
          </>
        )}
      </div>
      {failed !== null && (
        <p className="rp-field-error" role="alert">
          {failed}
        </p>
      )}
    </InPlace>
  );
}
