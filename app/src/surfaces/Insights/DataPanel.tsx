/**
 * D303 R3.5 and R3.6, THE DATA BEHIND A CHART: the whole card opens the figures behind every value; one value opens
 * the bookings that make it up (`insights_drill`), and their total is the value to the Rappen. A ratio shows its
 * numerator and its denominator, each with its rows. A journal line opens its Buchung in the Journal.
 *
 * Where it opens is the person's `insights.data_open` (the owner's pick: `panel`, a column on the right); `expand`
 * draws it inside the card, `journal` gives it the page. The component is the same in all three.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import { useI18n, formatDate } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { entryHref } from '../../lib/addresses';
import { useWorkspaceId } from '../../app/workspace';
import { IconButton } from '../../components/IconButton';
import { useBackHere } from '../../components/SurfaceHeader';
import { ErrorBanner } from '../../components/states/ErrorBanner';
import { Skeleton } from '../../components/states/Skeleton';
import { draftedTitle, formatValue, type ChartSpec, type DrillAll, type DrillOne, type DrillPart, type DrillRow, type InsightValueRef } from './model';

export interface DataPanelProps {
  chart: ChartSpec;
  /** One value, or null for the figures behind the whole chart. */
  value: InsightValueRef | null;
  onClose: () => void;
  /** The chosen value's words (its category), shown over its bookings. */
  valueLabel?: string;
  /** The close glyph's words: «Daten schliessen», or «Zurück zum Board» when the data has the page. */
  closeName?: string;
}

export function rowCells(row: DrillRow, t: (k: string) => string): { date: string; ref: string; text: string; account: string; entryId?: string } {
  switch (row.kind) {
    case 'line':
      return { date: formatDate(row.date), ref: row.ref ?? '', text: row.description ?? '', account: `${row.accountNumber} ${row.accountName}`, entryId: row.entryId };
    case 'account':
      return { date: '', ref: '', text: row.accountName, account: row.accountNumber };
    case 'carry':
      return { date: formatDate(row.date), ref: '', text: row.accountName ?? '', account: row.accountNumber ?? '' };
    case 'open_item':
      return { date: row.dueDate === null ? '' : formatDate(row.dueDate), ref: row.number ?? '', text: row.customerName ?? '', account: '' };
    case 'figure':
      return { date: '', ref: '', text: t(row.code === 'tax_due' ? 'insights.data.taxDue' : row.code === 'input_tax' ? 'insights.data.inputTax' : 'insights.data.inputTaxCorrection'), account: '' };
    case 'flow':
      return { date: formatDate(row.date), ref: row.ref ?? '', text: row.label ?? row.flowKind, account: '' };
    default:
      return { date: '', ref: '', text: t('insights.data.result'), account: '' };
  }
}

/** The page that carries the rows of a source on: the engine names its verb, a person gets the page (never a verb's name). */
export const PAGE_OF_SOURCE: Readonly<Record<string, { path: string; labelKey: string }>> = {
  list_open_items: { path: '/open-items', labelKey: 'nav.openItems' },
  vat_return: { path: '/mwst', labelKey: 'nav.mwst.group' },
};

/** A MWST part opens its own period (`?period=2026-Q3`, `2026-H1`, `2026-M07`, `2026-Y`); any other span or source opens the page. */
export function vatPeriodQuery(input: Record<string, unknown> | undefined): string {
  const m = /^(\d{4})-(\d{2})-01\|\1-(\d{2})-\d{2}$/.exec(`${String(input?.periodStart)}|${String(input?.periodEnd)}`);
  if (m === null) return '';
  const last = Number(m[3]);
  const span = last - Number(m[2]) + 1;
  if (![1, 3, 6, 12].includes(span) || last % span !== 0) return '';
  if (span === 12) return `?period=${m[1]}-Y`;
  return `?period=${m[1]}-${span === 1 ? `M${m[3]}` : `${span === 3 ? 'Q' : 'H'}${last / span}`}`;
}

function PartTable({ part, currency }: { part: DrillPart; currency: string }) {
  const deeper = part.source === undefined ? undefined : PAGE_OF_SOURCE[part.source.tool];
  const { t, locale } = useI18n();
  const back = useBackHere(t('insights.title'));
  const money = (v: number) => formatValue(v, 'money', currency);
  const roleWord = part.role === 'numerator' ? t('insights.data.numerator') : part.role === 'denominator' ? t('insights.data.denominator') : null;
  return (
    <section className="insights-data__part" aria-label={part.label[locale]}>
      <h4 className="insights-data__part-head">
        <span>
          {roleWord === null ? null : <span className="insights-data__role">{roleWord} · </span>}
          {part.label[locale]}
        </span>
        <span className="num">{money(part.totalMinor)}</span>
      </h4>
      {part.rows.length === 0 ? (
        <p className="insights-data__empty">{t('insights.data.empty')}</p>
      ) : (
        <table className="ic-table insights-data__table">
          <thead>
            <tr>
              <th scope="col">{t('insights.data.col.date')}</th>
              <th scope="col">{t('insights.data.col.ref')}</th>
              <th scope="col">{t('insights.data.col.text')}</th>
              <th scope="col">{t('insights.data.col.account')}</th>
              <th scope="col" className="num">
                {t('insights.data.col.amount')}
              </th>
            </tr>
          </thead>
          <tbody>
            {part.rows.map((row, i) => {
              const c = rowCells(row, t);
              return (
                <tr key={i}>
                  <td>{c.entryId === undefined ? c.date : <Link to={entryHref(c.entryId)} state={back} title={t('insights.data.openEntry')}>{c.date}</Link>}</td>
                  <td>{c.ref}</td>
                  <td>{c.text}</td>
                  <td>{c.account}</td>
                  <td className="num">{money(row.amountMinor)}</td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" colSpan={4}>
                {t('insights.data.total')}
              </th>
              <td className="num">{money(part.totalMinor)}</td>
            </tr>
          </tfoot>
        </table>
      )}
      {part.truncated ? <p className="insights-data__note">{t('insights.data.truncated', { shown: part.rows.length, count: part.rowCount })}</p> : null}
      {deeper === undefined ? null : (
        <p className="insights-data__note">
          <Link to={deeper.path + vatPeriodQuery(part.source?.input)} state={back}>{t('insights.data.deeper', { page: t(deeper.labelKey) })}</Link>
        </p>
      )}
    </section>
  );
}

export function DataPanel({ chart, value, valueLabel, onClose, closeName }: DataPanelProps) {
  const { t, locale } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [answer, setAnswer] = useState<DrillOne | DrillAll | null>(null);
  const [error, setError] = useState<Err | null>(null);

  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    setAnswer(null);
    setError(null);
    const input: Record<string, unknown> = { workspaceId, chartId: chart.id };
    if (value !== null) {
      input['key'] = value.key;
      input['series'] = value.series;
    }
    void client.call('insights_drill', input).then((res) => {
      if (!live) return;
      if (isErr(res.body)) setError(res.body);
      else setAnswer(res.body as unknown as DrillOne | DrillAll);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, chart.id, value?.key, value?.series, value]);

  const name = draftedTitle(chart.title, t);
  const title = t('insights.data.title', { title: name });
  return (
    <section className="insights-data" aria-label={title}>
      <header className="insights-data__head">
        <h3 className="insights-data__title">{title}</h3>
        <IconButton icon="close" name={closeName ?? t('insights.data.close')} context={name} onClick={onClose} small />
      </header>
      {error !== null ? <ErrorBanner error={error} context="read" /> : null}
      {answer === null && error === null ? <Skeleton rows={4} /> : null}
      {answer !== null && answer.key !== null ? (
        <>
          <p className="insights-data__value">
            {t('insights.data.value', { label: valueLabel ?? value?.key ?? '', value: answer.value === null ? '–' : formatValue(answer.value, answer.unit, answer.currency) })}
          </p>
          {answer.parts.map((p) => (
            <PartTable key={p.role} part={p} currency={answer.currency} />
          ))}
        </>
      ) : null}
      {answer !== null && answer.key === null
        ? answer.values.map((v) => (
            <div key={v.key} className="insights-data__group">
              <p className="insights-data__value">{t('insights.data.value', { label: v.label[locale], value: formatValue(v.value, answer.unit, answer.currency) })}</p>
              {v.parts.map((p) => (
                <PartTable key={`${v.key}:${p.role}`} part={p} currency={answer.currency} />
              ))}
            </div>
          ))
        : null}
    </section>
  );
}
