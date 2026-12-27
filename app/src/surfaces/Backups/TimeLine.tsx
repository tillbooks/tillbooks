/** The days of the books with their entries, and under them the backups to pick from. */
import { useWidth } from '../../components/workspace/useWidth';
import { Tooltip } from '../../components/Tooltip';
import { formatDate, useT } from '../../i18n';
import { formatInstant } from '../../lib/instant';
import { badText, barsOf, dayOf, isBad, marksOf, type Backup, type BookDay } from './model';

/** A mark with its air: two marks closer than this would lie on each other. */
const MARK = 18;
/** On a phone a finger needs more. */
const MARK_PHONE = 32;
const TALLEST = 56;
/** The least width of a bar. */
const LEAST = 9;

export interface TimeLineProps {
  backups: readonly Backup[];
  days: readonly BookDay[];
  today: string;
  span: number;
  picked: Backup | null;
  /** Entries made after the picked backup on its own day. */
  after: number;
  onPick: (backupId: string) => void;
}

export function TimeLine({ backups, days, today, span, picked, after, onPick }: TimeLineProps) {
  const t = useT();
  const [box, width] = useWidth();
  // A narrow page shows four weeks of the usual eight; a longer span puts several days in one bar.
  const since = picked === null ? null : dayOf(picked.createdAt);
  const bars = barsOf(days, today, width < 560 && span <= 56 ? Math.min(28, span) : span, Math.max(28, Math.floor(width / LEAST)), since === null ? null : { day: since, after });
  const most = Math.max(1, ...bars.map((b) => b.entries));
  const marks = marksOf(backups, bars, picked?.backupId ?? null, Math.ceil((width < 560 ? MARK_PHONE : MARK) / Math.max(1, width / bars.length)));
  const total = bars.reduce((sum, b) => sum + b.entries, 0);
  return (
    <div className="bkp-line card" ref={box}>
      <div className="bkp-bars" role="img" aria-label={t('backups.line.said', { entries: total, from: formatDate(bars[0]?.from ?? today) })}>
        {bars.map((b) => (
          <Tooltip
            key={b.from}
            content={`${b.from === b.to ? formatDate(b.from) : t('backups.line.range', { from: formatDate(b.from), to: formatDate(b.to) })}: ${t(b.entries === 1 ? 'backups.count.entry.one' : 'backups.count.entry.other', { count: b.entries })}`}
          >
            <span className="bkp-slot">
              <span
                className={`bkp-bar${since !== null && b.from > since ? ' is-since' : ''}`}
                style={{ height: b.entries === 0 ? 1 : Math.max(4, Math.round((b.entries / most) * TALLEST)) }}
              >
                {b.later > 0 && b.later < b.entries && <span className="bkp-later" style={{ height: `${(b.later / b.entries) * 100}%` }} />}
              </span>
            </span>
          </Tooltip>
        ))}
      </div>
      <div className="bkp-marks" role="group" aria-label={t('backups.line.marks')}>
        {marks.map(({ backup, bar, here, behind }) => {
          const on = backup.backupId === picked?.backupId;
          // A plotted point, told apart by its shape: a disc, a ring for an export, a diamond for one that is no way back.
          const shape = isBad(backup) ? ' is-bad' : backup.kind === 'export' ? ' is-export' : '';
          const name = [
            `${t(`data.kind.${backup.kind}`)} ${formatInstant(backup.createdAt)}`,
            ...[badText(t, backup)].filter((x) => x !== null),
            ...(here > 1 ? [t('backups.line.more', { count: here - 1 })] : []),
            ...(behind === null ? [] : [`${formatInstant(behind.createdAt)}: ${badText(t, behind)}`]),
          ].join(', ');
          return (
            <span key={backup.backupId} className="bkp-spot" style={{ left: `${((bar + 0.5) / bars.length) * 100}%` }}>
              <Tooltip content={name} placement="bottom">
              <button
                type="button"
                className={`bkp-mark${on ? ' is-on' : ''}${shape}`}
                aria-label={name}
                aria-pressed={on}
                onClick={() => onPick(backup.backupId)}
              >
                <span className="bkp-dot" aria-hidden="true" />
                {here > 1 && <span className={`bkp-here${behind === null ? '' : ' bkp-warn'}`} aria-hidden="true">{here}</span>}
              </button>
              </Tooltip>
            </span>
          );
        })}
      </div>
      <div className="bkp-ends" aria-hidden="true">
        <span>{formatDate(bars[0]?.from ?? today)}</span>
        <span>{t('backups.line.today')}</span>
      </div>
    </div>
  );
}
