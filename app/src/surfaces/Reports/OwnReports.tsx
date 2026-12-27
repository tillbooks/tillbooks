/**
 * «Meine Berichte» of the layout «Reiter» (A08 §11, the owner's option A of 22.12.2026): the workspace's own reports as
 * one table. It holds the saved statements too, first, as the shelf does: switching the layout takes nothing away.
 */
import { useMemo } from 'react';

import { useI18n, useT } from '../../i18n';
import { useWorkspaceId } from '../../app/workspace';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { useHeaderFilter, type HeaderColumn } from '../../components/HeaderFilter/useHeaderFilter';
import { useColumnChoice } from '../../components/TableList';
import { EmptyState } from '../../components/states';
import { TAB_LABEL } from './Shelf';
import { TAB_FOR_VERB, named, scheduleWords, type ListSource, type SavedReport } from './saved';

export interface OwnReportsProps {
  /** Null while they are being read. */
  reports: readonly SavedReport[] | null;
  sources: readonly ListSource[];
  phone: boolean;
  failed: boolean;
  onOpen: (report: SavedReport) => void;
  onRetry: () => void;
}

export function OwnReports({ reports, sources, phone, failed, onOpen, onRetry }: OwnReportsProps) {
  const t = useT();
  const { locale } = useI18n();
  const ordered = useMemo(() => [...(reports ?? []).filter((r) => r.kind === 'statement'), ...(reports ?? []).filter((r) => r.kind === 'list')], [reports]);
  const fields = useMemo(() => {
    const sourceOf = (r: SavedReport): string => {
      const tab = TAB_FOR_VERB[r.source];
      if (r.kind === 'statement' && tab !== undefined) return t(TAB_LABEL[tab]);
      const source = sources.find((s) => s.id === r.source);
      return source === undefined ? t('reports.error.sourceUnavailable') : named(source.titleI18n, source.id, locale);
    };
    const all: { key: string; label: string; text: (r: SavedReport) => string | null }[] = [
      { key: 'name', label: t('reports.own.name'), text: (r) => r.name },
      { key: 'source', label: t('reports.own.source'), text: sourceOf },
      { key: 'format', label: t('reports.schedule.format'), text: (r) => r.format.toUpperCase() },
      { key: 'schedule', label: t('reports.action.schedule'), text: (r) => scheduleWords(r.schedule, t) },
    ];
    return phone ? all.slice(0, 1) : all;
  }, [sources, locale, phone, t]);
  const head = useMemo<HeaderColumn<SavedReport>[]>(() => fields.map((f) => ({ key: f.key, label: f.label, kind: f.key === 'name' ? 'text' : 'category', value: f.text })), [fields]);
  const chosen = useColumnChoice({ id: 'reports.own', columns: head, rowNames: ['name'], off: phone, listed: !failed });
  const { rows, view } = useHeaderFilter(ordered, chosen.of(head), { id: `reports.own.${useWorkspaceId()}`, clears: chosen.has });
  const columns: DataTableColumn<SavedReport>[] = fields.map((f, index) => ({ key: f.key, header: f.label, render: (r) => f.text(r) ?? '–', ...(index === 0 ? { fill: true } : {}) }));

  if (failed) {
    return (
      <div className="rp-card rp-note" role="alert">
        <span>{t('reports.error.shelf')}</span>
        <button type="button" className="rp-link" onClick={onRetry}>
          {t('reports.error.transportRetry')}
        </button>
      </div>
    );
  }
  return (
    <div className="rp-card rp-list">
      <DataTable
        columns={chosen.of(columns)}
        rows={rows}
        rowKey={(r) => r.id}
        caption={t('reports.tab.own')}
        loading={reports === null}
        headerFilter={view}
        tableId="reports.own"
        onRowClick={onOpen}
        rowLabel={(r) => r.name}
        emptyState={ordered.length > 0 ? <EmptyState filtered={{ onClear: view.clearAll }} /> : <EmptyState title={t('reports.own.empty')} hint={t('reports.own.hint')} action={{ label: t('reports.own.start'), to: '/reports?report=balance' }} />}
      />
    </div>
  );
}
