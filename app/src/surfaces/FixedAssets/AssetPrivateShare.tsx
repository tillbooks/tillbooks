/**
 * D241 an-ch-private-use (US-H01.25, US-H04.15): the Privatanteil of the business vehicles, booked per period.
 *
 * It sits beside the depreciation runs because it is the same kind of act: pick a month, a quarter or a year, see
 * what would be booked, book it once, take it back by a reversing entry. Opened from the runs screen's header while
 * `assets.private_use` is on.
 *
 *  - `asset_private_share_preview` (a pure read) lists one line per flagged asset and month: gross and the VAT it
 *    contains. Every figure is the engine's; the total is the preview's own total, never a sum in the browser.
 *  - A line is left out by asset ("Position entfernen"); the engine requires a reason for that, so the reason field
 *    appears with the first left-out asset and the post waits for it.
 *  - `asset_private_share_post` books it in one entry; `asset_private_share_reverse` takes a posting back with the
 *    reason the engine requires. A Saldo or unregistered book books gross and says so (`private_share_vat_by_hand`).
 *
 * The postings, standing and reversed, come from `asset_private_share_list` and are read again after every post or
 * reverse, so an older posting is reversed here too.
 */
import { MonthField } from '../../components/MonthField';
import { useEffect, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { formatMoney, useT } from '../../i18n';
import { useCalendarFormat } from '../../lib/format';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { Segmented } from '../../components/Segmented';
import { IconButton } from '../../components/IconButton';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Modal } from '../../components/Modal';
import { DataTable } from '../../components/DataTable';
import { useTableList, type TableColumn } from '../../components/TableList';
import type { OverflowMenuItem } from '../../components/OverflowMenu';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { Status } from '../../components/Status';
import { ErrorBanner } from '../../components/states';
import { frequenciesOf, periodHolding, quartersOf, runPeriods, useFiscalYearStart, type RunFrequency } from './runPeriod';
import { bookThisMonth, bookThisMonthNumber, bookThisYear } from '../../lib/bookDay';
import { Chf } from './Chf';

const money = (rappen: number): string => formatMoney(rappen, 'CHF');
const newKey = () => crypto.randomUUID();
const ALERT_DIALOG = 'alertdialog' as const;

/** One line of the preview: an asset and a month. */
export interface PrivateShareLine {
  assetId: string;
  assetNumber: string;
  month: string;
  grossRappen: number;
  taxRappen: number;
}

/** The preview as the engine answers it. */
export interface PrivateSharePreview {
  period: string;
  lines: PrivateShareLine[];
  totalRappen: number;
  taxRappen: number;
  warnings: string[];
}

const num = (v: unknown): number => (typeof v === 'number' ? v : 0);

/** `asset_private_share_preview` (its `preview`) or the post answer (flat), unknown rows dropped. */
export function parsePrivateSharePreview(body: unknown): PrivateSharePreview | null {
  const raw = (body as { preview?: unknown })?.preview ?? body;
  if (raw === null || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  if (!Array.isArray(p.lines)) return null;
  return {
    period: String(p.period ?? ''),
    lines: p.lines
      .filter((l): l is Record<string, unknown> => l !== null && typeof l === 'object' && typeof l.assetId === 'string' && typeof l.month === 'string')
      .map((l) => ({ assetId: String(l.assetId), assetNumber: String(l.assetNumber ?? ''), month: String(l.month), grossRappen: num(l.grossRappen), taxRappen: num(l.taxRappen) })),
    totalRappen: num(p.totalRappen),
    taxRappen: num(p.taxRappen),
    warnings: Array.isArray(p.warnings)
      ? p.warnings
          .map((w) => (w !== null && typeof w === 'object' ? String((w as { code?: unknown }).code ?? '') : ''))
          .filter((c) => c !== '')
      : [],
  };
}

/** The refusals with a sentence of their own (`assets.privateShare.refusal.<code>`); anything else is the banner. */
const REFUSALS = ['setting_off', 'invalid_period', 'invalid_account', 'period_locked', 'already_reversed', 'not_found'] as const;

export function privateShareRefusalKey(error: Err | null): string | undefined {
  if (error === null) return undefined;
  const code = String(error.error ?? '');
  if (code === 'invalid_input' && (error as { field?: unknown }).field === 'excludeReason') return 'assets.privateShare.refusal.excludeReason';
  if (code === 'invalid_input' && (error as { field?: unknown }).field === 'reason') return 'assets.privateShare.refusal.reverseReason';
  return (REFUSALS as readonly string[]).includes(code) ? `assets.privateShare.refusal.${code}` : undefined;
}

/** A posting made while the drawer was open. */
interface SessionPost {
  id: string;
  period: string;
  totalRappen: number;
  reversed: boolean;
}

export interface PrivateShareDrawerProps {
  workspaceId: string;
  canPost: boolean;
  /** Taking a posting back needs the right to cancel bookings as well. */
  canCancel: boolean;
  onClose: () => void;
}

export function PrivateShareDrawer({ workspaceId, canPost, canCancel, onClose }: PrivateShareDrawerProps) {
  const t = useT();
  const cal = useCalendarFormat();
  const client = useClient();
  const [frequency, setFrequency] = useState<RunFrequency>('month');
  const [month, setMonth] = useState(bookThisMonth());
  const [year, setYear] = useState(String(bookThisYear()));
  const [quarter, setQuarter] = useState(String(Math.floor((bookThisMonthNumber() - 1) / 3) + 1));
  // The business year by its own name where that is no calendar year; the year typed stays the one of the quarter.
  const yearStart = useFiscalYearStart(workspaceId) ?? '01-01';
  const [businessYear, setBusinessYear] = useState<string | null>(null);
  const pickYear = frequency === 'year' && yearStart !== '01-01';
  const pickedYear = businessYear ?? periodHolding('year', bookThisMonth(), yearStart);
  const quarters = quartersOf(yearStart).map(String);
  const pickedQuarter = quarters.includes(quarter) ? quarter : (quarters.at(-1) ?? '4');
  const typedYear = /^\d{4}$/.test(year) ? year : null;
  const period =
    frequency === 'month' ? (month === '' ? null : month) : pickYear ? pickedYear : typedYear === null ? null : frequency === 'year' ? typedYear : `${typedYear}-Q${pickedQuarter}`;

  const [all, setAll] = useState<PrivateSharePreview | null>(null);
  const [effective, setEffective] = useState<PrivateSharePreview | null>(null);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  const [excludeReason, setExcludeReason] = useState('');
  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);
  const [nothing, setNothing] = useState(false);
  const [posts, setPosts] = useState<SessionPost[]>([]);
  const [reversing, setReversing] = useState<SessionPost | null>(null);
  const [reverseReason, setReverseReason] = useState('');
  const [reverseError, setReverseError] = useState<Err | null>(null);
  // Bumped after a post or a reverse, so the preview reads again what is still open.
  const [round, setRound] = useState(0);

  // The whole preview (every line, so a left-out asset can be put back) for the chosen period.
  useEffect(() => {
    setAll(null);
    setNothing(false);
    if (period === null) return undefined;
    let live = true;
    void client.call('asset_private_share_preview', { workspaceId, period }).then((res) => {
      if (!live) return;
      if (isErr(res.body)) {
        setError(res.body);
        return;
      }
      setError(null);
      setAll(parsePrivateSharePreview(res.body));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, period, round]);

  // Every posting of the book, read again after each post or reverse (`asset_private_share_list`).
  useEffect(() => {
    let live = true;
    void client.call('asset_private_share_list', { workspaceId, includeReversed: true }).then((res) => {
      if (!live || isErr(res.body)) return;
      const raw = (res.body as { posts?: unknown }).posts;
      if (!Array.isArray(raw)) return;
      setPosts(
        raw
          .filter((p): p is Record<string, unknown> => p !== null && typeof p === 'object' && typeof (p as { id?: unknown }).id === 'string')
          .map((p) => ({ id: String(p.id), period: String(p.period ?? ''), totalRappen: num(p.totalRappen), reversed: p.reversed === true })),
      );
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, round]);

  // A left-out asset goes to the engine with its reason; without one the total waits (the engine requires it).
  const excludeIds = useMemo(() => [...excluded].sort(), [excluded]);
  const reasonText = excludeReason.trim();
  useEffect(() => {
    if (excludeIds.length === 0) {
      setEffective(all);
      return undefined;
    }
    setEffective(null);
    if (period === null || reasonText === '') return undefined;
    let live = true;
    void client.call('asset_private_share_preview', { workspaceId, period, excludeAssetIds: excludeIds, excludeReason: reasonText }).then((res) => {
      if (live) setEffective(isErr(res.body) ? null : parsePrivateSharePreview(res.body));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, period, all, excludeIds, reasonText]);

  const toggle = (assetId: string) =>
    setExcluded((cur) => {
      const next = new Set(cur);
      if (next.has(assetId)) next.delete(assetId);
      else next.add(assetId);
      return next;
    });

  const post = async () => {
    if (period === null) return;
    setBusy(true);
    setError(null);
    const res = await client.call('asset_private_share_post', {
      workspaceId,
      period,
      ...(excludeIds.length > 0 ? { excludeAssetIds: excludeIds, excludeReason: reasonText } : {}),
      idempotencyKey: newKey(),
    });
    setBusy(false);
    if (isErr(res.body)) {
      setError(res.body);
      return;
    }
    const body = res.body as { post?: { id?: unknown } | null; period?: unknown; totalRappen?: unknown };
    if (body.post === null || body.post === undefined || typeof body.post.id !== 'string') {
      setNothing(true);
    } else {
      const id = body.post.id;
      setPosts((cur) => [...cur, { id, period: String(body.period ?? period), totalRappen: num(body.totalRappen), reversed: false }]);
    }
    setExcluded(new Set());
    setExcludeReason('');
    setRound((r) => r + 1);
  };

  const reverse = async () => {
    if (reversing === null) return;
    setBusy(true);
    setReverseError(null);
    const res = await client.call('asset_private_share_reverse', {
      workspaceId,
      postId: reversing.id,
      reason: reverseReason.trim(),
      idempotencyKey: newKey(),
    });
    setBusy(false);
    if (isErr(res.body)) {
      setReverseError(res.body);
      return;
    }
    const id = reversing.id;
    setPosts((cur) => cur.map((p) => (p.id === id ? { ...p, reversed: true } : p)));
    setReversing(null);
    setReverseReason('');
    setRound((r) => r + 1);
  };

  const periodLabel = (p: string): string => {
    if (/^\d{4}-\d{2}$/.test(p)) return cal.month(p);
    const q = /^(\d{4})-Q([1-4])$/.exec(p);
    if (q !== null) return t('assets.depreciationRun.quarterLabel', { q: q[2] ?? '', year: q[1] ?? '' });
    return p;
  };

  const refusal = privateShareRefusalKey(error);
  const lines = all?.lines ?? [];
  const missingReason = excludeIds.length > 0 && reasonText === '';
  const canBook = canPost && !busy && period !== null && !missingReason && effective !== null && effective.lines.length > 0;
  const byHand = (effective ?? all)?.warnings.includes('private_share_vat_by_hand') === true;

  const statusOf = (p: SessionPost): string => (p.reversed ? t('assets.privateShare.reversed') : t('assets.privateShare.posted'));
  const postColumns = useMemo<TableColumn<SessionPost>[]>(
    () => [
    // Sorted by the period itself («2026-03», «2026-Q1»), so the months stand in their order and not by their names.
    {
      key: 'period',
      header: t('assets.privateShare.col.period'),
      name: true,
      value: (p) => p.period,
      bucket: (p) => ({ key: p.period, label: periodLabel(p.period), text: periodLabel(p.period), order: p.period }),
      render: (p) => periodLabel(p.period),
    },
    { key: 'total', header: t('assets.privateShare.col.gross'), kind: 'amount', value: (p) => ({ minor: p.totalRappen, currency: 'CHF' }), render: (p) => <Chf minor={p.totalRappen} /> },
    {
      key: 'status',
      header: t('assets.privateShare.col.status'),
      kind: 'status',
      value: statusOf,
      render: (p) => <Status kind={p.reversed ? 'inactive' : 'success'} label={statusOf(p)} />,
    },
  ],
    [t, cal]
  );
  const postList = useTableList<SessionPost>({ id: 'asset-private-share', name: t('assets.privateShare.posts'), columns: postColumns, rows: posts, rowKey: (p) => p.id, loads: 'all' });
  const postActions = (p: SessionPost): OverflowMenuItem[] =>
    p.reversed
      ? []
      : [
          {
            key: 'reverse',
            label: t('assets.privateShare.reverse'),
            danger: true,
            disabled: !canCancel,
            onSelect: () => {
              setReverseError(null);
              setReverseReason('');
              setReversing(p);
            },
          },
        ];

  return (
    <>
      <DetailDrawer
        open
        onClose={onClose}
        title={t('assets.privateShare.title')}
        closeLabel={t('assets.common.close')}
        width="wide"
        trapActive={reversing === null}
        headerExtra={<IconButton icon="info" small context={t('assets.privateShare.info')} />}
        footer={
          <button
            type="button"
            className="btn btn--accent"
            data-money-commit="asset_private_share_post"
            disabled={!canBook}
            onClick={() => void post()}
          >
            {t('assets.privateShare.post')}
          </button>
        }
      >
        <div className="fa-filters">
          <Segmented
            label={t('assets.depreciationRun.frequency')}
            value={frequency}
            onChange={setFrequency}
            options={frequenciesOf(yearStart).map((f) => ({ value: f, label: t(`assets.depreciationRun.frequencyOf.${f}`) }))}
          />
          {frequency === 'month' ? (
            <Field label={t('assets.depreciationRun.period')} id="fa-ps-month" size="date">
              <MonthField id="fa-ps-month" value={month} onChange={(v) => setMonth(v)} />
            </Field>
          ) : (
            <Field label={t('assets.depreciationRun.year')} id="fa-ps-year" size="code">
              {pickYear ? (
                <Select
                  id="fa-ps-year"
                  value={pickedYear}
                  onChange={setBusinessYear}
                  options={runPeriods('year', bookThisYear(), yearStart).map((p) => ({ value: p, label: p }))}
                  ariaLabel={t('assets.depreciationRun.year')}
                />
              ) : (
                <input className="field" id="fa-ps-year" type="number" min={1900} max={2999} value={year} onChange={(e) => setYear(e.target.value)} />
              )}
            </Field>
          )}
          {frequency === 'quarter' && (
            <Field label={t('assets.depreciationRun.quarter')} id="fa-ps-quarter" size="code">
              <Select
                id="fa-ps-quarter"
                value={pickedQuarter}
                onChange={setQuarter}
                options={quarters.map((q) => ({ value: q, label: `Q${q}` }))}
                ariaLabel={t('assets.depreciationRun.quarter')}
              />
            </Field>
          )}
        </div>

        {error !== null && <ErrorBanner error={error} {...(refusal === undefined ? {} : { message: t(refusal) })} />}
        {byHand && (
          <p role="status" className="fa-locked-note">
            {t('assets.privateShare.warning.private_share_vat_by_hand')}
          </p>
        )}
        {nothing && <p role="status" className="fa-hint">{t('assets.privateShare.nothing')}</p>}

        {all !== null && lines.length === 0 && !nothing && <p className="fa-hint">{t('assets.privateShare.empty')}</p>}
        {lines.length > 0 && (
          <table className="fa-private-lines" aria-label={t('assets.privateShare.lines')}>
            <thead>
              <tr>
                <th scope="col">{t('assets.privateShare.col.asset')}</th>
                <th scope="col">{t('assets.privateShare.col.month')}</th>
                <th scope="col" className="fa-num">{t('assets.privateShare.col.gross')}</th>
                <th scope="col" className="fa-num">{t('assets.privateShare.col.tax')}</th>
                <th scope="col">
                  <span className="visually-hidden">{t('assets.privateShare.col.actions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l) => {
                const out = excluded.has(l.assetId);
                const what = t('assets.privateShare.lineOf', { asset: l.assetNumber, month: cal.month(l.month) });
                return (
                  <tr key={`${l.assetId}:${l.month}`} data-excluded={out ? 'true' : 'false'}>
                    <th scope="row">
                      <span className="fa-code">{l.assetNumber}</span>
                    </th>
                    <td>{cal.month(l.month)}</td>
                    <td className="fa-num t-money">{money(l.grossRappen)}</td>
                    <td className="fa-num t-money">{money(l.taxRappen)}</td>
                    <td>
                      {out ? (
                        <IconButton icon="show" small name={t('assets.privateShare.include')} context={what} onClick={() => toggle(l.assetId)} />
                      ) : (
                        <IconButton icon="remove" small name={t('assets.privateShare.exclude')} context={what} onClick={() => toggle(l.assetId)} />
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row" colSpan={2}>
                  {t('assets.privateShare.total')}
                </th>
                <td className="fa-num t-money" data-testid="fa-ps-total">
                  {effective === null ? '' : money(effective.totalRappen)}
                </td>
                <td className="fa-num t-money" data-testid="fa-ps-tax">
                  {effective === null ? '' : money(effective.taxRappen)}
                </td>
                <td />
              </tr>
            </tfoot>
          </table>
        )}
        {excludeIds.length > 0 && (
          <Field
            label={t('assets.privateShare.excludeReason')}
            id="fa-ps-exclude-reason"
            size="full"
            error={refusal === 'assets.privateShare.refusal.excludeReason' ? t(refusal) : undefined}
          >
            <input className="field" id="fa-ps-exclude-reason" value={excludeReason} maxLength={200} onChange={(e) => setExcludeReason(e.target.value)} />
          </Field>
        )}
        <ConsequenceLine verb="asset_private_share_post" />

        {posts.length > 0 && (
          <section aria-label={t('assets.privateShare.posts')}>
            <h4 className="fa-drawer-subtitle">{t('assets.privateShare.posts')}</h4>
            <DataTable
              list={postList}
              rowActions={postActions}
              rowActionsLabel={(p) => t('assets.privateShare.postActionsFor', { period: periodLabel(p.period) })}
            />
          </section>
        )}
      </DetailDrawer>

      <Modal
        open={reversing !== null}
        role={ALERT_DIALOG}
        onClose={() => setReversing(null)}
        title={reversing === null ? '' : t('assets.privateShare.reverseTitle', { period: periodLabel(reversing.period) })}
        closeLabel={t('assets.common.close')}
        describedById="fa-ps-reverse-body"
        footer={
          <button
            type="button"
            className="btn btn--danger"
            disabled={!canCancel || busy || reverseReason.trim() === ''}
            onClick={() => void reverse()}
          >
            {t('assets.privateShare.reverseConfirm')}
          </button>
        }
      >
        <div id="fa-ps-reverse-body">
          <p>{t('assets.privateShare.reverseBody')}</p>
          <ConsequenceLine verb="asset_private_share_reverse" />
          {reverseError !== null && (
            <ErrorBanner
              error={reverseError}
              {...(privateShareRefusalKey(reverseError) === undefined ? {} : { message: t(privateShareRefusalKey(reverseError) as string) })}
            />
          )}
          <Field label={t('assets.privateShare.reverseReason')} id="fa-ps-reverse-reason" size="full">
            <input className="field" id="fa-ps-reverse-reason" value={reverseReason} maxLength={200} onChange={(e) => setReverseReason(e.target.value)} />
          </Field>
        </div>
      </Modal>
    </>
  );
}
