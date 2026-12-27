/**
 * THE BAND UNDER THE BOX (the owner's pick of 24.12.2026, «Band under the box», `insights.data_open = band`).
 *
 * A figure that was clicked opens its bookings in a band over the full width of the board, on another ground, right
 * under the line its box stands in: box and band read as one shape, the way an opened row does in a list. The same band
 * opens under a key figure of the Übersicht, with a way on to Insights.
 *
 *  - Wide: every value of the figure on the left (a month, a stage of age, an account), its bookings on the right. A
 *    click on a value shows its bookings; the first line shows them all.
 *  - Narrow (a phone, a board beside something else): the values first, then the bookings of the one that was chosen,
 *    and one step back.
 *  - A value nothing was booked on is folded away behind one line that counts them (S32).
 *  - A booking opens in the Journal; the page that carries the figure on is one button in the band's head.
 *
 * It reads `insights_drill` and nothing else, so its sums are the chart's to the Rappen.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { formatMoney, useI18n } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { entryHref, incomeHref } from '../../lib/addresses';
import { useWorkspaceId } from '../../app/workspace';
import { IconButton } from '../../components/IconButton';
import { useBackHere } from '../../components/SurfaceHeader';
import { ChevronRightGlyph, SortDownGlyph, SortUpGlyph } from '../../components/icons';
import type { BandJoin } from '../../components/workspace/bandLine';
import { ErrorBanner } from '../../components/states/ErrorBanner';
import { Skeleton } from '../../components/states/Skeleton';
import { PAGE_OF_SOURCE, rowCells, vatPeriodQuery } from './DataPanel';
import { formatValue, type DrillAll, type DrillOne, type DrillPart, type DrillRow, type InsightValueRef } from './model';

/** The chart whose figures open: one on the person's board, or one that is not saved (a key figure of the Übersicht). */
export type BandSource = { chartId: string } | { chart: Record<string, unknown> };

export interface DataBandProps {
  source: BandSource;
  /** What the band belongs to, for a screen reader («Umsatz pro Monat»). */
  name: string;
  /** The value that stands open, or null for all of them. */
  value: InsightValueRef | null;
  onValue: (value: InsightValueRef | null, label?: string) => void;
  onClose: () => void;
  /** The page a booking leads back to («Insights», «Übersicht»). */
  backName: string;
  /** Further ways on, before the page of the figure («In Insights öffnen» on the Übersicht). */
  ways?: ReactNode;
  /** Where the band meets its box: the top corner there is square. */
  joined?: BandJoin;
  /** The grid line the band stands on. */
  row?: number;
  /** The page that carries the figure on, where the caller knows it (a key figure's own page); else the measure's. */
  page?: { to: string; state: unknown };
}

/** The lines a value shows before «weitere». */
const FIRST = 8;
/** Below this width of its own the band shows one thing at a time. */
const WIDE = 600;
/** From this width on a booking shows its account too. */
const ROOMY = 900;

type SortKey = 'date' | 'ref' | 'text' | 'account' | 'amount';
type Answer = (DrillOne | DrillAll) & { measure?: string; series?: string };

/** Measures whose values are a state on a day or a share: adding them up says nothing. */
const NO_TOTAL = new Set(['bank_balance', 'balance_sheet', 'equity_ratio', 'liquidity']);

const INCOME = new Set(['revenue', 'material', 'personnel', 'other_expense', 'expense', 'result', 'gross_margin', 'personnel_ratio', 'income_statement']);

/** The last day of a month («2026-02» gives «2026-02-28»). */
function monthEnd(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
}

/** The page that carries a figure on, by what it measures; a month opens the income statement on that month. */
export function pageOfMeasure(measure: string | undefined, key: string | null): { path: string; labelKey: string } | null {
  if (measure === undefined) return null;
  if (INCOME.has(measure)) {
    const month = key !== null && /^\d{4}-\d{2}$/.test(key) ? incomeHref({ from: `${key}-01`, to: monthEnd(key) }) : '/reports?report=income';
    return { path: month, labelKey: 'insights.band.page.income' };
  }
  if (measure === 'balance_sheet' || measure === 'equity_ratio') return { path: '/reports?report=balance', labelKey: 'insights.band.page.balance' };
  if (measure === 'bank_balance') return { path: '/bank', labelKey: 'nav.bankInbox' };
  if (measure === 'ar_aging') return { path: '/open-items', labelKey: 'nav.openItems' };
  if (measure === 'vat_due') return { path: '/mwst', labelKey: 'nav.mwst.group' };
  if (measure === 'liquidity') return { path: '/creditor-payments?view=plan', labelKey: 'nav.creditorPayments' };
  return null;
}

/** An amount under a head that names its currency. */
const bare = (minor: number): string => formatMoney(minor, '').trim();

/** All values at once: their rows stand in one table per role, not in one per value. */
function merged(parts: readonly DrillPart[]): DrillPart[] {
  const byRole = new Map<string, DrillPart>();
  for (const p of parts) {
    const have = byRole.get(p.role);
    if (have === undefined) byRole.set(p.role, { ...p, rows: [...p.rows] });
    else {
      have.rows.push(...p.rows);
      have.totalMinor += p.totalMinor;
      have.rowCount += p.rowCount;
      have.truncated = have.truncated || p.truncated;
      if (have.source === undefined && p.source !== undefined) have.source = p.source;
    }
  }
  return [...byRole.values()];
}

const countOf = (parts: readonly DrillPart[]): number => parts.reduce((n, p) => n + p.rowCount, 0);

/** What the rows are called: invoices where every one is an open item, bookings where every one is a journal line. */
function nounOf(parts: readonly DrillPart[]): 'invoice' | 'booking' | 'line' {
  const rows = parts.flatMap((p) => p.rows);
  if (rows.length > 0 && rows.every((r) => r.kind === 'open_item')) return 'invoice';
  if (rows.length === 0 || rows.every((r) => r.kind === 'line' || r.kind === 'flow' || r.kind === 'carry')) return 'booking';
  return 'line';
}

interface Cells {
  row: DrillRow;
  date: string;
  /** The day as it sorts. */
  day: string;
  ref: string;
  text: string;
  account: string;
  entryId?: string;
}

const dayOf = (row: DrillRow): string => ('date' in row ? row.date : row.kind === 'open_item' ? (row.dueDate ?? '') : '');

function sorted(rows: readonly Cells[], by: SortKey | null, dir: 1 | -1): readonly Cells[] {
  if (by === null) return rows;
  const pick = (c: Cells): string | number => (by === 'amount' ? c.row.amountMinor : by === 'date' ? c.day : c[by]);
  return [...rows].sort((a, b) => {
    const x = pick(a);
    const y = pick(b);
    return (x < y ? -1 : x > y ? 1 : 0) * dir;
  });
}

export function DataBand({ source, name, value, onValue, onClose, backName, ways, joined = 'none', row, page }: DataBandProps) {
  const { t, locale } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const back = useBackHere(backName);
  const [all, setAll] = useState<(DrillAll & { measure?: string; series?: string }) | null>(null);
  const [one, setOne] = useState<(DrillOne & { measure?: string }) | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [by, setBy] = useState<SortKey | null>(null);
  const [dir, setDir] = useState<1 | -1>(1);
  const [more, setMore] = useState(false);
  const [emptiesOpen, setEmptiesOpen] = useState(false);
  const [width, setWidth] = useState(1200);
  const wide = width >= WIDE;
  const el = useRef<HTMLElement | null>(null);
  const sourceKey = JSON.stringify(source);

  useLayoutEffect(() => {
    const node = el.current;
    if (node === null || typeof ResizeObserver === 'undefined') return undefined;
    const read = () => {
      if (node.clientWidth > 0) setWidth(node.clientWidth);
    };
    read();
    const seen = new ResizeObserver(read);
    seen.observe(node);
    return () => seen.disconnect();
  }, []);

  // Every value of the figure, once per figure.
  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    setAll(null);
    setError(null);
    void client.call('insights_drill', { workspaceId, ...(JSON.parse(sourceKey) as BandSource) }).then((res) => {
      if (!live) return;
      if (isErr(res.body)) setError(res.body);
      else {
        const body = res.body as unknown as DrillAll & { measure?: string; series?: string };
        setAll({ ...body, values: Array.isArray(body.values) ? body.values : [] });
      }
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, sourceKey]);

  // A value of another series (the year before, the line of a key figure) is not among them: it is read by itself.
  const inAll = value === null || all === null ? undefined : (all.series ?? value.series) === value.series ? all.values.find((v) => v.key === value.key) : undefined;
  const readsOne = value !== null && all !== null && inAll === undefined;
  const oneKey = value?.key;
  const oneSeries = value?.series;
  useEffect(() => {
    if (workspaceId === null || !readsOne || oneKey === undefined) return undefined;
    let live = true;
    setOne(null);
    void client.call('insights_drill', { workspaceId, ...(JSON.parse(sourceKey) as BandSource), key: oneKey, series: oneSeries }).then((res) => {
      if (!live) return;
      // A value the figure does not have (the period moved on, an address from another day): all of them instead.
      if (isErr(res.body) && res.body.error === 'unknown_value') onValue(null);
      else if (isErr(res.body)) setError(res.body);
      else setOne(res.body as unknown as DrillOne);
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the page's callback is not what changes
  }, [client, workspaceId, sourceKey, readsOne, oneKey, oneSeries]);

  // A new value starts at its first lines, in the order it came.
  useEffect(() => {
    setMore(false);
  }, [value?.key, value?.series, sourceKey]);

  const answer: Answer | null = all;
  const unit = answer?.unit ?? 'money';
  const currency = answer?.currency ?? '';
  const money = (v: number) => formatValue(v, 'money', currency);
  const figure = (v: number) => formatValue(v, unit, currency);

  const parts: readonly DrillPart[] | null = useMemo(() => {
    if (all === null) return null;
    if (value === null) return merged(all.values.flatMap((v) => v.parts));
    if (inAll !== undefined) return inAll.parts;
    return one === null ? null : one.parts;
  }, [all, value, inAll, one]);

  const filled = all === null ? [] : all.values.filter((v) => countOf(v.parts) > 0 || v.value !== 0);
  const empties = all === null ? [] : all.values.filter((v) => countOf(v.parts) === 0 && v.value === 0);
  const total = all === null || unit !== 'money' || NO_TOTAL.has(all.measure ?? '') ? null : all.values.reduce((n, v) => n + v.value, 0);
  // A figure of one value (the month of a key figure) has nothing to choose from: its bookings have the whole band.
  const single = all !== null && all.values.length === 1 && (value === null || inAll !== undefined);
  const chosen = value === null ? null : (inAll ?? null);
  const chosenValue = value === null ? total : inAll !== undefined ? inAll.value : (one?.value ?? null);
  const chosenLabel = value === null ? t('insights.band.all') : (chosen?.label[locale] ?? value.key);

  /** What the figure's rows are, whatever is chosen: a value without any is «ohne Rechnung» under invoices. */
  const allNoun = all === null ? 'booking' : nounOf(all.values.flatMap((v) => v.parts));
  const count = parts === null ? null : countOf(parts);
  const noun = parts === null ? 'booking' : nounOf(parts);
  const countWords = count === null ? '\u00a0' : count === 0 ? t(`insights.band.none.${noun}`) : t(`insights.band.count.${noun}.${count === 1 ? 'one' : 'many'}`, { count });

  const deeperPart = parts?.find((p) => p.source !== undefined && PAGE_OF_SOURCE[p.source.tool] !== undefined);
  const deeper =
    deeperPart?.source !== undefined
      ? { path: PAGE_OF_SOURCE[deeperPart.source.tool]!.path + vatPeriodQuery(deeperPart.source.input), labelKey: PAGE_OF_SOURCE[deeperPart.source.tool]!.labelKey }
      : pageOfMeasure(all?.measure, value?.key ?? null);

  const sortBy = (key: SortKey) => {
    setDir(by === key ? (dir === 1 ? -1 : 1) : 1);
    setBy(key);
  };

  const head = (key: SortKey, words: string, num = false) => (
    <th scope="col" className={num ? 'num' : undefined} aria-sort={by === key ? (dir === 1 ? 'ascending' : 'descending') : 'none'}>
      <button type="button" className="insights-band__sort" onClick={() => sortBy(key)}>
        {words}
        {by === key ? dir === 1 ? <SortUpGlyph size={16} /> : <SortDownGlyph size={16} /> : null}
      </button>
    </th>
  );

  const rowsOf = (part: DrillPart): readonly Cells[] => sorted(part.rows.map((r) => ({ row: r, day: dayOf(r), ...rowCells(r, t) })), by, dir);

  /** The bookings of what is chosen: a table where there is room, two lines each where there is not. */
  const lines = (): ReactNode => {
    if (parts === null) return <Skeleton rows={4} />;
    if (count === 0) return <p className="insights-band__empty">{t(`insights.band.none.${noun}`)}</p>;
    let left = more ? Infinity : FIRST;
    const hidden = Math.max(0, parts.reduce((n, p) => n + p.rows.length, 0) - FIRST);
    return (
      <>
        {parts.map((part, pi) => {
          if (part.rows.length === 0 || left <= 0) return null;
          const cells = rowsOf(part).slice(0, left);
          left -= cells.length;
          const several = parts.length > 1;
          const hasRef = cells.some((c) => c.ref !== '');
          // The account has a column where there is room, and always where it is all a row says.
          const hasAccount = cells.some((c) => c.account !== '') && (width >= ROOMY || cells.every((c) => c.text === ''));
          const hasDate = cells.some((c) => c.date !== '');
          const dateHead = noun === 'invoice' ? t('insights.band.col.due') : t('insights.data.col.date');
          return (
            <section key={`${pi}:${part.role}:${part.label[locale]}`} className="insights-band__part" aria-label={part.label[locale]}>
              {several ? (
                <h4 className="insights-band__part-head">
                  <span>
                    {part.role === 'value' ? null : <span className="insights-band__dim">{t(`insights.data.${part.role}`)} · </span>}
                    {part.label[locale]}
                  </span>
                  <span className="num">{money(part.totalMinor)}</span>
                </h4>
              ) : null}
              {wide ? (
                <table className="insights-band__table">
                  <thead>
                    <tr>
                      {hasDate ? head('date', dateHead) : null}
                      {hasRef ? head('ref', t('insights.data.col.ref')) : null}
                      {head('text', t('insights.data.col.text'))}
                      {hasAccount ? head('account', t('insights.data.col.account')) : null}
                      {head('amount', `${t('insights.data.col.amount')} ${currency}`.trim(), true)}
                    </tr>
                  </thead>
                  <tbody>
                    {cells.map((c, i) => (
                      <tr key={i}>
                        {hasDate ? <td className="num insights-band__nowrap">{c.date}</td> : null}
                        {hasRef ? (
                          <td className="num insights-band__nowrap">
                            {c.entryId === undefined || c.ref === '' ? c.ref : <Link to={entryHref(c.entryId)} state={back} title={t('insights.data.openEntry')}>{c.ref}</Link>}
                          </td>
                        ) : null}
                        <td className="insights-band__text">{c.entryId !== undefined && c.ref === '' ? <Link to={entryHref(c.entryId)} state={back} title={t('insights.data.openEntry')}>{c.text}</Link> : c.text}</td>
                        {hasAccount ? <td className="insights-band__nowrap">{c.account}</td> : null}
                        <td className="num">{bare(c.row.amountMinor)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <ul className="insights-band__list">
                  {cells.map((c, i) => {
                    const inside = (
                      <>
                        <span className="insights-band__text">{c.text !== '' ? c.text : c.account}</span>
                        <span className="num">{bare(c.row.amountMinor)}</span>
                        <span className="insights-band__dim num">{[c.date, c.ref].filter((x) => x !== '').join(' · ')}</span>
                      </>
                    );
                    return (
                      <li key={i}>
                        {c.entryId === undefined ? (
                          <div className="insights-band__row">{inside}</div>
                        ) : (
                          <Link className="insights-band__row" to={entryHref(c.entryId)} state={back} title={t('insights.data.openEntry')}>
                            {inside}
                          </Link>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {part.truncated ? <p className="insights-band__note">{t('insights.data.truncated', { shown: part.rows.length, count: part.rowCount })}</p> : null}
            </section>
          );
        })}
        {!more && hidden > 0 ? (
          <button type="button" className="btn btn--ghost btn--sm insights-band__more" onClick={() => setMore(true)}>
            {t('insights.band.more', { count: hidden })}
          </button>
        ) : null}
      </>
    );
  };

  /** Every value of the figure, the first line for all of them. */
  const values = (withAll: boolean): ReactNode =>
    all === null ? (
      <Skeleton rows={4} />
    ) : (
      <ul className="insights-band__values">
        {withAll ? (
          <li>
            <button type="button" className="insights-band__value" aria-current={value === null ? 'true' : undefined} onClick={() => onValue(null)}>
              <span>{t('insights.band.all')}</span>
              <span className="num">{total === null ? '' : figure(total)}</span>
            </button>
          </li>
        ) : null}
        {filled.map((v) => (
          <li key={v.key}>
            <button
              type="button"
              className="insights-band__value"
              aria-current={value !== null && inAll !== undefined && value.key === v.key ? 'true' : undefined}
              onClick={() => onValue({ series: all.series ?? value?.series ?? 'current', key: v.key }, v.label[locale])}
            >
              <span>{v.label[locale]}</span>
              <span className="num">{withAll && total !== null ? bare(v.value) : figure(v.value)}</span>
              {wide ? null : <ChevronRightGlyph size={16} />}
            </button>
          </li>
        ))}
        {empties.length === 0 ? null : (
          <li>
            <button type="button" className="insights-band__value insights-band__value--fold" aria-expanded={emptiesOpen} onClick={() => setEmptiesOpen((x) => !x)}>
              <span>{t(`insights.band.empties.${allNoun}.${empties.length === 1 ? 'one' : 'many'}`, { count: empties.length })}</span>
            </button>
          </li>
        )}
        {emptiesOpen
          ? empties.map((v) => (
              <li key={v.key} className="insights-band__value insights-band__value--nil">
                <span>{v.label[locale]}</span>
              </li>
            ))
          : null}
      </ul>
    );

  const close = <IconButton icon="close" name={t('insights.data.close')} context={name} onClick={onClose} small />;
  const waysOut = (
    <span className="insights-band__ways">
      {ways}
      {page !== undefined ? (
        <Link className="btn btn--secondary btn--sm" to={page.to} state={page.state}>
          {t(deeper?.labelKey ?? 'insights.band.page.open')}
        </Link>
      ) : deeper === null ? null : (
        <Link className="btn btn--secondary btn--sm" to={deeper.path} state={back}>
          {t(deeper.labelKey)}
        </Link>
      )}
    </span>
  );

  return (
    <section
      ref={el}
      className={`insights-band${wide ? '' : ' is-narrow'}${joined === 'start' || joined === 'both' ? ' is-joined-start' : ''}${joined === 'end' || joined === 'both' ? ' is-joined-end' : ''}`}
      style={row === undefined ? undefined : { gridRow: row }}
      aria-label={t('insights.data.title', { title: name })}
      data-band=""
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        e.stopPropagation();
        onClose();
      }}
    >
      <header className="insights-band__head">
        {wide ? (
          <>
            <h3 className="insights-band__title">{countWords}</h3>
            {single && chosenValue !== null ? <span className="insights-band__dim num">{figure(chosenValue)}</span> : null}
          </>
        ) : (
          <div className="insights-band__names">
            <h3 className="insights-band__title">{chosenLabel}</h3>
            <p className="insights-band__dim">{countWords}</p>
          </div>
        )}
        {!wide && chosenValue !== null ? <span className="insights-band__figure num">{figure(chosenValue)}</span> : null}
        <span className="insights-band__gap" />
        {waysOut}
        {close}
      </header>
      {error !== null ? <ErrorBanner error={error} context="read" /> : null}
      {error !== null ? null : single ? (
        <div className="insights-band__lines">{lines()}</div>
      ) : wide ? (
        <div className="insights-band__wide">
          {values(true)}
          <div className="insights-band__lines">{lines()}</div>
        </div>
      ) : value === null ? (
        values(false)
      ) : (
        <>
          <button type="button" className="btn btn--ghost btn--sm insights-band__back" onClick={() => onValue(null)}>
            <span className="insights-band__back-glyph">
              <ChevronRightGlyph size={16} />
            </span>
            {t('insights.band.all')}
          </button>
          {lines()}
        </>
      )}
    </section>
  );
}
