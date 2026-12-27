/**
 * The shelf (A08 §11, the owner's pick B): the four statements of the close, and below them the workspace's own
 * reports, saved statements before lists. The clock marks a report with a noted schedule; its words are on hover.
 */
import { useI18n, useT } from '../../i18n';
import { OverflowMenu } from '../../components/OverflowMenu';
import { Tooltip } from '../../components/Tooltip';
import { ClockGlyph, FileGlyph, ListGlyph, PlusGlyph } from '../../components/icons';
import { named, scheduleWords, type ListSource, type SavedReport } from './saved';
import type { ReportTab } from './model';

/** The order of the shelf: what a reader asks first, then the working papers. */
export const SHELF_TABS: readonly ReportTab[] = ['balance', 'income', 'trial', 'ledger'];

export const TAB_LABEL: Readonly<Record<ReportTab, string>> = {
  trial: 'reports.tab.trialBalance',
  balance: 'reports.tab.balanceSheet',
  income: 'reports.tab.incomeStatement',
  ledger: 'reports.tab.generalLedger',
};

export interface ShelfProps {
  tab: ReportTab | null;
  savedId: string | null;
  reports: readonly SavedReport[];
  /** The sources a new list can draw on; empty without the right to save. */
  sources: readonly ListSource[];
  failed: boolean;
  onTab: (tab: ReportTab) => void;
  onReport: (report: SavedReport) => void;
  onNewList: (source: ListSource) => void;
  onRetry: () => void;
}

export function Shelf({ tab, savedId, reports, sources, failed, onTab, onReport, onNewList, onRetry }: ShelfProps) {
  const t = useT();
  const ordered = [...reports.filter((r) => r.kind === 'statement'), ...reports.filter((r) => r.kind === 'list')];
  return (
    <nav className="rp-shelf" aria-label={t('reports.shelf.label')}>
      <h2>{t('reports.shelf.fixed')}</h2>
      <ul>
        {SHELF_TABS.map((value) => (
          <li key={value}>
            <button type="button" className="rp-shelf-item" aria-current={savedId === null && tab === value} onClick={() => onTab(value)}>
              <FileGlyph size={16} />
              <span>{t(TAB_LABEL[value])}</span>
            </button>
          </li>
        ))}
      </ul>
      {(ordered.length > 0 || sources.length > 0 || failed) && <h2>{t('reports.shelf.own')}</h2>}
      {failed && (
        <p className="rp-shelf-error" role="alert">
          <span>{t('reports.error.shelf')}</span>
          <button type="button" className="rp-link" onClick={onRetry}>
            {t('reports.error.transportRetry')}
          </button>
        </p>
      )}
      <ul>
        {ordered.map((report) => {
          const when = scheduleWords(report.schedule, t);
          const item = (
            <button type="button" className="rp-shelf-item" aria-current={savedId === report.id} onClick={() => onReport(report)}>
              {report.kind === 'list' ? <ListGlyph size={16} /> : <FileGlyph size={16} />}
              <span>{report.name}</span>
              {when !== null && <ClockGlyph size={16} />}
            </button>
          );
          return (
            <li key={report.id}>
              {when === null ? item : <Tooltip content={<><span className="tooltip-name">{report.name}</span><span className="tooltip-context">{when}</span></>}>{item}</Tooltip>}
            </li>
          );
        })}
        {sources.length > 0 && (
          <li>
            <NewListMenu sources={sources} onNewList={onNewList} triggerClassName="rp-shelf-item" />
          </li>
        )}
      </ul>
    </nav>
  );
}

/** «Neue Liste»: what a new list can draw on. On the shelf it is its last row, over the tab «Meine Berichte» a button. */
export function NewListMenu({ sources, onNewList, triggerClassName }: { sources: readonly ListSource[]; onNewList: (source: ListSource) => void; triggerClassName: string }) {
  const t = useT();
  const { locale } = useI18n();
  return (
    <OverflowMenu
      label={t('reports.shelf.newList')}
      triggerLabel={
        <>
          <PlusGlyph size={16} />
          <span>{t('reports.shelf.newList')}</span>
        </>
      }
      triggerClassName={triggerClassName}
      items={sources.map((source) => ({
        key: source.id,
        label: named(source.titleI18n, source.id, locale),
        glyph: <ListGlyph size={16} />,
        disabled: !source.available,
        onSelect: () => onNewList(source),
      }))}
    />
  );
}
