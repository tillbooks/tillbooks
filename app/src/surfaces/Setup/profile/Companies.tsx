/** The tab «Firmen»: every company this person may open, what it is and what its invoices still lack. */
import { useCallback, useMemo } from 'react';

import { DataTable } from '../../../components/DataTable';
import { ErrorBanner } from '../../../components/states';
import { AlertGlyph, CheckGlyph } from '../../../components/states/glyphs';
import { Tooltip } from '../../../components/Tooltip';
import { useTableList, type TableColumn } from '../../../components/TableList';
import { useWidth } from '../../../components/workspace/useWidth';
import { formatDate, useT } from '../../../i18n';
import type { Err } from '../../../lib/client';
import { bookDayOf } from '../../../lib/bookDay';

/** One company of `list_workspaces`. */
export interface CompanyRow {
  workspaceId: string;
  name: string;
  legalForm: string | null;
  baseCurrency: string;
  fiscalYearStart: string;
  archived?: boolean;
  createdAt: string;
  town: string | null;
  uid: string | null;
  vatMethod: string | null;
  /** Null when this person may not read that company's profile. */
  missing: ('iban' | 'address' | 'uid' | 'mwstNo')[] | null;
}

export interface CompaniesProps {
  rows: CompanyRow[] | Err | null;
  current: string;
  query: string;
  /** Only the companies whose invoices still lack something. */
  only: boolean;
  phone: boolean;
  onRetry: () => void;
  onOpen: (workspaceId: string) => void;
}

const NONE: CompanyRow[] = [];
const rowKey = (c: CompanyRow): string => c.workspaceId;
/** The same gaps as on the profile itself: the VAT question counts while nobody answered it. */
const gaps = (c: CompanyRow): readonly string[] => (c.missing === null ? [] : [...c.missing, ...(c.vatMethod === null ? ['vatMethod'] : [])]);
export const isIncomplete = (c: CompanyRow): boolean => gaps(c).length > 0;

export function Companies({ rows, current, query, only, phone, onRetry, onOpen }: CompaniesProps) {
  const t = useT();
  const [box, width] = useWidth();
  // With too little room for one column each, place and VAT stand under the name.
  const narrow = !phone && width < 860;
  const columns = useMemo((): TableColumn<CompanyRow>[] => {
    // To whoever may not read a profile its VAT is not «not set up», it is not said.
    const vat = (c: CompanyRow) => (c.missing === null ? null : c.vatMethod === null ? t('company.state.off') : t(`company.vatMethod.${c.vatMethod}`));
    const lacks = (c: CompanyRow) => gaps(c).map((m) => t(`company.lacks.${m}`));
    const lacksCell = (c: CompanyRow) =>
      isIncomplete(c) ? (
        <span className="cprof-state">
          <AlertGlyph size={16} className="cprof-warn" />
          {lacks(c).join(', ')}
        </span>
      ) : null;
    const nameCell = (c: CompanyRow) => (
      <span className="cprof-company-name">
        <span className="cprof-name">{c.name}</span>
        {c.workspaceId === current && (
          <Tooltip content={t('company.openNow')} placement="bottom">
            <span className="cprof-open" role="img" aria-label={t('company.openNow')}>
              <CheckGlyph size={16} />
            </span>
          </Tooltip>
        )}
        {c.archived === true && <span className="cprof-dim">{t('company.archived')}</span>}
      </span>
    );
    const name: TableColumn<CompanyRow> = { key: 'name', header: t('company.col.company'), name: true, value: (c) => c.name, render: nameCell };
    const stacked: TableColumn<CompanyRow> = {
      ...name,
      render: (c) => (
        <span className="cprof-two">
          {nameCell(c)}
          <span className="cprof-dim">{[c.town, c.missing === null ? null : c.vatMethod === null ? t('company.vatOff') : t(`company.vatShort.${c.vatMethod}`)].filter(Boolean).join(', ')}</span>
          {phone && lacksCell(c)}
        </span>
      ),
    };
    if (phone) return [stacked];
    const uid: TableColumn<CompanyRow> = { key: 'uid', header: t('company.row.uid'), value: (c) => c.uid, render: (c) => <span className="cprof-nowrap">{c.uid}</span> };
    const missing: TableColumn<CompanyRow> = { key: 'missing', header: t('company.col.missing'), kind: 'category', value: lacks, render: lacksCell };
    if (narrow) return [stacked, uid, missing];
    return [
      name,
      { key: 'town', header: t('company.col.town'), value: (c) => c.town },
      uid,
      { key: 'vat', header: t('company.col.vat'), kind: 'category', value: vat },
      missing,
      { key: 'currency', header: t('company.row.baseCurrency'), kind: 'category', value: (c) => c.baseCurrency, hidden: true },
      { key: 'created', header: t('company.col.created'), kind: 'date', value: (c) => bookDayOf(c.createdAt), render: (c) => formatDate(bookDayOf(c.createdAt)) },
    ];
  }, [t, current, phone, narrow]);
  const words = query.trim().toLowerCase();
  const keep = useCallback((c: CompanyRow) => (!only || isIncomplete(c)) && (words === '' || [c.name, c.town, c.uid].some((x) => x?.toLowerCase().includes(words))), [only, words]);
  const all = Array.isArray(rows) ? rows : NONE;
  const list = useTableList<CompanyRow>({ id: 'company-list', name: t('company.tab.companies'), columns, rows: all, rowKey, loads: 'all', keep, sortOnly: phone });
  if (rows !== null && !Array.isArray(rows)) return <ErrorBanner error={rows} context="read" onRetry={onRetry} />;
  return (
    <div ref={box}>
      <DataTable<CompanyRow>
        list={list}
        caption={t('company.tab.companies')}
        loading={rows === null}
        onRowClick={(c) => onOpen(c.workspaceId)}
        rowLabel={(c) => t('workspaces.open', { name: c.name })}
        isRowCurrent={(c) => c.workspaceId === current}
        emptyState={<p className="cprof-none">{t('company.noneFound')}</p>}
      />
    </div>
  );
}
