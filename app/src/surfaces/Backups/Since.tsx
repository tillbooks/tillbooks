/** Everything the books did since the picked backup, record by record: a drawing of the one reading the page holds. */
import { useMemo } from 'react';
import { Link } from 'react-router-dom';

import { DataTable } from '../../components/DataTable';
import { cut, useTableList, type TableColumn } from '../../components/TableList';
import { Tooltip } from '../../components/Tooltip';
import { LockGlyph } from '../../components/states/glyphs';
import { useWidth } from '../../components/workspace/useWidth';
import { formatDate, useT } from '../../i18n';
import { entryHref } from '../../lib/addresses';
import { formatInstant } from '../../lib/instant';
import { useMemberNames } from '../../lib/useMemberNames';
import { dayOf, isArea, type Change } from './model';
import type { Reading } from './useSince';

const NONE: Change[] = [];
/** Who is no member and has a word of its own. */
const SEATS: readonly string[] = ['studio', 'agent', 'system', 'portal'];
const rowKey = (c: Change): string => `${c.kind}:${c.record ?? ''}:${c.id ?? ''}`;

export function Since({ reading, phone, only, onRetry }: { reading: Reading; phone: boolean; only: string | null; onRetry: () => void }) {
  const t = useT();
  const { resolve } = useMemberNames();
  const [box, width] = useWidth();
  // Five columns need about this much; below it they stand in two rows.
  const stacked = phone || (width > 0 && width < 600);
  // Between the two the time of day gives way; the order of the rows still follows it.
  const daysOnly = width > 0 && width < 700;
  const answer = reading.state === 'ready' ? reading.answer : null;
  const rows = answer?.changes ?? NONE;
  const columns = useMemo((): TableColumn<Change>[] => {
    const kind = (c: Change) => {
      if (c.kind === 'document' && c.documentType !== undefined) return t(`backups.document.${c.documentType}`);
      return t(`backups.kind.${c.kind}`);
    };
    const words = (c: Change) => (isArea(c.kind) ? t(`backups.changes.${c.count === 1 ? 'one' : 'other'}`, { count: c.count }) : [c.number, c.text].filter((x) => x !== null && x !== '').join(', '));
    const what = (c: Change) => {
      const said = words(c);
      const state = c.change === 'new' || isArea(c.kind) ? null : t(`backups.change.${c.change}`);
      if (c.withheld !== undefined)
        return (
          <Tooltip content={t('backups.withheld', { right: t(`capability.${c.withheld}`) })}>
            <span className="bkp-dim bkp-inline" tabIndex={0}>
              <LockGlyph size={16} />
              {state}
            </span>
          </Tooltip>
        );
      return (
        <span className="bkp-inline">
          {c.kind === 'entry' && c.id !== null && c.change !== 'gone' ? (
            <Link className="link-inline bkp-words" to={entryHref(c.id)}>
              {said === '' ? t('backups.unnamed') : said}
            </Link>
          ) : (
            <span className="bkp-words">{said === '' ? t('backups.unnamed') : said}</span>
          )}
          {state !== null && <span className="bkp-dim bkp-state">{state}</span>}
        </span>
      );
    };
    const by = (c: Change) => {
      if (c.actor === null) return '';
      const seat = c.actor.startsWith('portal:') ? 'portal' : c.actor;
      return SEATS.includes(seat) ? t(`backups.seat.${seat}`) : resolve(c.actor).label;
    };
    const when = (c: Change) => (c.at === null ? '' : formatInstant(c.at));
    const amount: TableColumn<Change> = {
      key: 'amount',
      header: t('backups.col.amount'),
      kind: 'amount',
      // An amount whose currency the books do not say is left out, never guessed.
      value: (c) => (c.amountMinor === null || c.currency === null ? undefined : { minor: c.amountMinor, currency: c.currency }),
    };
    if (stacked)
      return [
        {
          key: 'what',
          header: t('backups.col.what'),
          name: true,
          value: words,
          render: (c) => (
            <span className="bkp-two">
              {what(c)}
              <span className="bkp-dim bkp-line2">
                <span>{kind(c)}</span>
                <span>{when(c)}</span>
                <span>{by(c)}</span>
              </span>
            </span>
          ),
        },
        amount,
      ];
    return [
      { key: 'at', header: t('backups.col.when'), kind: 'date', value: (c) => c.at?.slice(0, 10), render: (c) => <span className="bkp-nowrap">{c.at === null ? '' : daysOnly ? formatDate(dayOf(c.at)) : when(c)}</span> },
      { key: 'kind', header: t('backups.col.kind'), kind: 'category', value: kind, render: (c) => <span className="bkp-kind">{kind(c)}</span> },
      { key: 'what', header: t('backups.col.what'), name: true, fill: true, value: words, render: what },
      amount,
      { key: 'by', header: t('backups.col.by'), kind: 'category', value: by },
    ];
  }, [t, resolve, stacked, daysOnly]);
  const list = useTableList<Change>({ id: 'backup-changes', name: t('backups.since.name'), columns, rows, rowKey, loads: cut({ truncated: (answer?.matching ?? 0) > rows.length, total: answer?.matching }), keep: (c) => only === null || c.kind === only, sortOnly: stacked });
  return (
    <div ref={box}>
      <DataTable<Change>
        list={list}
        caption={t('backups.since.name')}
        loading={reading.state === 'reading'}
        error={reading.state === 'failed' ? reading.error : undefined}
        onRetry={onRetry}
        emptyState={<p className="bkp-none">{(answer?.postedDiffer.total ?? 0) > 0 ? '' : t('backups.since.none')}</p>}
      />
    </div>
  );
}
