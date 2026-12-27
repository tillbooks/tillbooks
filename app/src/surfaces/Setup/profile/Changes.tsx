/** The tab «Änderungen»: every changed value with who and when. */
import { useMemo } from 'react';

import { DataTable } from '../../../components/DataTable';
import { useTableList, type TableColumn } from '../../../components/TableList';
import { useWidth } from '../../../components/workspace/useWidth';
import { useT } from '../../../i18n';
import { formatInstant, instantDay } from '../../../lib/instant';
import { useMemberNames } from '../../../lib/useMemberNames';
import { shown, type Change, type FieldKey } from './model';

export interface ChangesProps {
  rows: Change[] | null;
  phone: boolean;
}

const NONE: Change[] = [];
const rowKey = (c: Change): string => c.id;

export function Changes({ rows, phone }: ChangesProps) {
  const t = useT();
  const [box, width] = useWidth();
  // What was and what is are the point of the list: with too little room they share one cell instead of ending in «...».
  const stacked = phone || width < 860;
  const { resolve } = useMemberNames();
  const columns = useMemo((): TableColumn<Change>[] => {
    const field = (c: Change) => t(`company.field.${c.field}`);
    const value = (c: Change, v: string | null) => (v === null ? t('company.empty') : c.field === 'legalForm' ? t(`company.legalForm.${v}`) : shown(t, c.field as FieldKey, v));
    const person = (id: string) => (id === 'studio' || id === 'agent' ? t(`company.seat.${id}`) : resolve(id).label);
    const by = (c: Change) => (c.proposedBy === null ? person(c.actor) : t('company.proposedBy', { who: person(c.actor), by: person(c.proposedBy) }));
    const said = (c: Change, v: string | null) => <span className={v === null ? 'cprof-dim' : undefined}>{value(c, v)}</span>;
    const happened = (c: Change) => (
      <span className="cprof-dim">
        {formatInstant(c.at)}, {by(c)}
      </span>
    );
    if (stacked)
      return [
        {
          key: 'field',
          header: t('company.col.field'),
          kind: 'category',
          name: true,
          value: field,
          render: (c) => (
            <span className="cprof-two">
              <span className="cprof-name">{field(c)}</span>
              <span className="cprof-both">
                <span className="cprof-dim">{value(c, c.before)} →</span>
                {said(c, c.after)}
              </span>
              {phone && happened(c)}
            </span>
          ),
        },
        // Beside it where there is room, so «who changed the IBAN» can still be asked of the list.
        ...(phone ? [] : [{ key: 'by', header: t('company.col.by'), kind: 'category' as const, value: by, render: happened }]),
      ];
    return [
      { key: 'at', header: t('company.col.when'), kind: 'date', value: (c) => instantDay(c.at), render: (c) => <span className="cprof-nowrap">{formatInstant(c.at)}</span> },
      { key: 'field', header: t('company.col.field'), kind: 'category', name: true, value: field, render: (c) => <span className="cprof-name">{field(c)}</span> },
      { key: 'before', header: t('company.col.before'), value: (c) => value(c, c.before), render: (c) => <span className="cprof-dim">{value(c, c.before)}</span> },
      { key: 'after', header: t('company.col.after'), value: (c) => value(c, c.after), render: (c) => said(c, c.after) },
      { key: 'by', header: t('company.col.by'), kind: 'category', value: by },
    ];
  }, [t, resolve, stacked, phone]);
  const list = useTableList<Change>({ id: 'company-changes', name: t('company.tab.changes'), columns, rows: rows ?? NONE, rowKey, loads: 'all', sortOnly: phone, defaultSort: { key: 'at', dir: 'desc' } });
  return (
    <div ref={box}>
      <DataTable<Change> list={list} caption={t('company.tab.changes')} loading={rows === null} emptyState={<p className="cprof-none">{t('company.noChanges')}</p>} />
    </div>
  );
}
