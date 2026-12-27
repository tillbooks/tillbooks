/**
 * Verteilschlüssel (H01 US-H01.28; the owner's answer of 26.12.2026: the third way to change the cost centres of the
 * assets, behind the page's gear as `assets.cost_center_view` = `key`).
 *
 * One table for one day: every asset in use beside every cost centre, percents in the cells. A row stores at once when
 * its percents sum to 100 %, with the way back in a toast (S23, S24); no save button. A row whose month a posted run
 * charged is read only, and the first free day is one click away (S2).
 *
 * Every Rappen is the engine's (`asset_cost_center_key`): the month of each asset, and what a full month under the
 * shares of the day costs each cost centre. The browser adds only the percents a person types.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { formatMoney, useT } from '../../i18n';
import { useCalendarFormat } from '../../lib/format';
import { DataTable, type DataTableColumn, type DataTableFooterCell } from '../../components/DataTable';
import { DateField } from '../../components/DateField';
import { ErrorBanner, Skeleton } from '../../components/states';
import type { UndoToast } from '../../components/UndoToast';
import { StatusWarnGlyph } from '../../components/icons';
import { LockGlyph } from '../../components/states/glyphs';
import { AssetCostCentersPart, REFUSALS, sharesText, useDeskVoice, type CostCenterAsset } from './AssetCostCenters';
import { amountsShown, leavable, shut, type Book } from './shareDesk';
import { showsDay, useRowLeave } from './useRowLeave';
import { deskOf, undoOf, useDesk, useDeskView, type TableRead } from './shareDeskStore';
import { WHOLE, nextMonth, parsePercent, percentLabel, percentText, type Share } from './costCenterShares';
import { usePhone } from './usePhone';

const figure = (rappen: number): string => formatMoney(rappen, 'CHF').slice('CHF '.length);
export interface KeyAsset {
  assetId: string;
  number: string;
  name: string;
  ownCostCenterId: string | null;
  lastDepreciationPeriod: string | null;
  validUntil: string | null;
  shares: Share[];
  monthAmountRappen: number | null;
}

export interface KeyCenter {
  costCenterId: string | null;
  label: string | null;
  archived: boolean;
  monthAmountRappen: number;
}

export interface KeyAnswer {
  on: string;
  lastDepreciationPeriod: string | null;
  latestValidFrom: string | null;
  costCenters: KeyCenter[];
  assets: KeyAsset[];
  monthAmountRappen: number;
}

const rec = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(rec).filter((r): r is Record<string, unknown> => r !== null) : []);

export function parseKey(body: unknown): KeyAnswer | null {
  const b = rec(body);
  const on = str(b?.on);
  if (b === null || on === null) return null;
  return {
    on,
    lastDepreciationPeriod: str(b.lastDepreciationPeriod),
    latestValidFrom: str(b.latestValidFrom),
    monthAmountRappen: int(b.monthAmountRappen) ?? 0,
    costCenters: list(b.costCenters).map((c) => ({
      costCenterId: str(c.costCenterId),
      // The pick says a cost centre by its name; its number stands on the cost centres' own page.
      label: str(c.name) ?? str(c.code),
      archived: c.archived === true,
      monthAmountRappen: int(c.monthAmountRappen) ?? 0,
    })),
    assets: list(b.assets).flatMap((a) => {
      const assetId = str(a.assetId);
      if (assetId === null) return [];
      return [
        {
          assetId,
          number: str(a.number) ?? '',
          name: str(a.name) ?? '',
          ownCostCenterId: str(a.ownCostCenterId),
          lastDepreciationPeriod: str(a.lastDepreciationPeriod),
          validUntil: str(a.validUntil),
          shares: list(a.shares).map((s) => ({ costCenterId: str(s.costCenterId), bp: Math.round((typeof s.percent === 'number' ? s.percent : 0) * 100) })),
          monthAmountRappen: int(a.monthAmountRappen),
        },
      ];
    }),
  };
}

/** The first day a new set may count from, for every listed asset: the month after the newest charged one. */
export const keyFreeDay = (lastDepreciationPeriod: string | null, on: string): string =>
  lastDepreciationPeriod === null ? `${on.slice(0, 7)}-01` : `${nextMonth(lastDepreciationPeriod)}-01`;

/** The day the table opens on: the newest set while it can still change, else the first free day. */
export function keyFirstDay(a: Pick<KeyAnswer, 'lastDepreciationPeriod' | 'latestValidFrom' | 'on'>): string {
  const free = keyFreeDay(a.lastDepreciationPeriod, a.on);
  return a.latestValidFrom !== null && a.latestValidFrom > free ? a.latestValidFrom : free;
}

type Draft = Record<string, string>;

const VIEW = 'table';

/** The table's read for the desk: the row of every asset, and the whole answer the screen draws the rest from. */
export function readTable(body: unknown): TableRead | null {
  const whole = parseKey(body);
  if (whole === null) return null;
  const books: Record<string, Book> = {};
  for (const a of whole.assets) books[a.assetId] = { kind: 'row', shares: a.shares, row: a, own: a.ownCostCenterId };
  return { books, whole };
}

export interface AssetCostCenterKeyProps {
  workspaceId: string;
  /** The register's own assets, for the opened row of a phone. */
  assets: readonly CostCenterAsset[];
  canWrite: boolean;
  toast: UndoToast;
}

export function AssetCostCenterKey({ workspaceId, assets, canWrite, toast }: AssetCostCenterKeyProps) {
  const t = useT();
  const cal = useCalendarFormat();
  const client = useClient();
  const phone = usePhone();
  /**
   * The desk decides what is stored (docs/planning/design/asset-cost-centre-store-paper.md). The table draws its state
   * and hands in what the person does: a typed cell, a row that is left, a day that is chosen.
   */
  const store = deskOf(client, workspaceId);
  const desk = useDesk(store);
  // It opens where a person goes on: the newest set that can still change, else the first free day.
  const [first, setFirst] = useState<string | null>(null);
  const [firstFailed, setFirstFailed] = useState(0);
  useEffect(() => {
    let live = true;
    setFirst(null);
    void client.call('asset_cost_center_key', { workspaceId }).then(({ body }) => {
      if (!live) return;
      const parsed = isErr(body) ? null : parseKey(body);
      if (parsed === null) setFirstFailed((n) => (n <= 0 ? 1 : n));
      else setFirst(keyFirstDay(parsed));
    });
    return () => {
      live = false;
    };
    // A click on «Erneut versuchen» asks again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, workspaceId, firstFailed < 0 ? firstFailed : 0]);
  store.readsTableWith(readTable);
  useDeskView(store, VIEW, 'table', null, first);
  const v = desk.views[VIEW];
  const whole = (store.wholes[VIEW] ?? null) as KeyAnswer | null;
  // The rows are the book's rows of the day on screen; while one is read again its last figures stay, shut (R1).
  const answer = useMemo(() => {
    if (whole === null || v === undefined) return null;
    return { ...whole, assets: whole.assets.map((a) => (v.rows[a.assetId]?.book?.kind === 'row' ? (v.rows[a.assetId]?.book as { row: KeyAsset }).row : a)) };
  }, [whole, v]);
  const day = v === undefined || whole === null ? null : v.day;
  const asked = v?.dayAsked ?? day;
  const isShut = (assetId: string): boolean => shut(desk, VIEW, assetId);
  /** The CHF of the table stand only while every row is the book's answer for the day on screen (R1, R4). */
  const figures = v !== undefined && answer !== null && answer.assets.every((a) => amountsShown(desk, VIEW, a.assetId) !== null || v.rows[a.assetId]?.draft != null) && !answer.assets.some((a) => v.rows[a.assetId]?.book == null);
  /** What each cost centre carries is the book's sum of the book's shares: beside a typed row it does not stand. */
  const sums = figures && v !== undefined && !Object.values(v.rows).some((r) => r.draft !== null);
  const draftOf = (assetId: string): Draft | undefined => (v?.rows[assetId]?.draft ?? undefined) as Draft | undefined;

  const takeDay = (d: string | null) => {
    if (d !== null) store.dispatch({ e: 'day', view: VIEW, day: d });
  };

  const centers = useMemo(() => (answer?.costCenters ?? []).filter((c): c is KeyCenter & { costCenterId: string } => c.costCenterId !== null), [answer]);
  /** What no cost centre carries, when the book says such a column (the owner's pick of 26.12.2026: last, only then). */
  const none = useMemo(() => (answer?.costCenters ?? []).find((c) => c.costCenterId === null) ?? null, [answer]);
  const nameOf = useCallback(
    (id: string | null): string => (id === null ? t('assets.cc.none') : (centers.find((c) => c.costCenterId === id)?.label ?? id)),
    [centers, t],
  );
  for (const a of answer?.assets ?? []) store.numbers.set(a.assetId, a.number);
  useDeskVoice(store, toast, nameOf, answer !== null);

  const bpOf = (a: KeyAsset, cc: string | null): number => a.shares.find((s) => s.costCenterId === cc)?.bp ?? 0;
  const textOf = (a: KeyAsset, cc: string): string => {
    // A typed row holds all its cells as they stood, so what is on screen is what is stored, whatever the book reads
    // meanwhile (check 2, finding 6).
    const draft = draftOf(a.assetId);
    return draft === undefined ? percentText(bpOf(a, cc)) : (draft[cc] ?? '');
  };
  /** The row as it stands in its fields, or null while a field is no number. */
  const typed = (a: KeyAsset, draft: Draft | undefined = draftOf(a.assetId)): Share[] | null => {
    if (draft === undefined) return a.shares;
    const out: Share[] = [];
    for (const c of centers) {
      const bp = parsePercent(draft[c.costCenterId] ?? '');
      if (bp === null) return null;
      if (bp > 0) out.push({ costCenterId: c.costCenterId, bp });
    }
    return out;
  };
  const chargedOn = (a: KeyAsset): boolean => day !== null && a.lastDepreciationPeriod !== null && day.slice(0, 7) <= a.lastDepreciationPeriod;

  /** What the person typed in a row, handed to the desk: whole (100 %) or not yet. */
  const type = (a: KeyAsset, cells: Draft) => {
    const draft: Draft = { ...Object.fromEntries(centers.map((c) => [c.costCenterId, textOf(a, c.costCenterId)])), ...cells };
    const as = typed(a, draft);
    const whole100 = as !== null && as.reduce((n, s) => n + s.bp, 0) === WHOLE;
    store.dispatch({ e: 'type', view: VIEW, asset: a.assetId, draft, content: whole100 ? as : null });
  };
  /** A row is left: the desk stores it when it is whole and differs (R2), on the day «Ab» shows and on no other. */
  const root = useRef<HTMLElement | null>(null);
  const asks = useRowLeave(
    {
      each: false,
      place: (el) => {
        const undo = undoOf(store, el);
        if (undo !== null) return { row: undo, part: true };
        const row = root.current?.contains(el) === true ? el.closest('.fa-cc-pct')?.getAttribute('data-cc-row') : null;
        return row == null ? null : { row, part: false };
      },
      drafts: () => (answer?.assets ?? []).map((a) => a.assetId).filter((id) => leavable(store.desk, VIEW, id)),
      leave: (id) => {
        const a = answer?.assets.find((x) => x.assetId === id);
        if (a !== undefined && canWrite && !chargedOn(a) && showsDay(root, store.desk.views[VIEW]?.day ?? null)) store.dispatch({ e: 'leave', view: VIEW, asset: id, blocked: false });
      },
    },
    desk,
  );
  // A phone turned upright has no table: its rows are left there and then. A whole draft that could not go (its day is
  // not readable) goes with the table, as when the screen is left, so it is never stored later over something newer.
  useEffect(() => {
    if (!phone) return;
    asks();
    for (const id of Object.keys(store.desk.views[VIEW]?.rows ?? {})) if (leavable(store.desk, VIEW, id)) store.dispatch({ e: 'type', view: VIEW, asset: id, draft: null, content: null });
  }, [phone, asks, store]);

  if (firstFailed > 0 && first === null) return <ErrorBanner context="read" error={{ ok: false, error: 'transport_error' } as Err} onRetry={() => setFirstFailed((n) => -Math.abs(n) - 1)} />;
  if (v?.failed === true && answer === null) return <ErrorBanner context="read" error={{ ok: false, error: 'transport_error' } as Err} onRetry={() => store.dispatch({ e: 'reload', view: VIEW })} />;
  if (answer === null || day === null || v === undefined) return <Skeleton rows={6} />;

  const refusedRow = answer.assets.find((a) => v.rows[a.assetId]?.refused != null);
  const unsavedRow = answer.assets.find((a) => v.rows[a.assetId]?.unsaved != null);

  const free = keyFreeDay(answer.lastDepreciationPeriod, answer.on);
  const anyCharged = answer.assets.some(chargedOn);
  const withUntil = answer.assets.some((a) => a.validUntil !== null);

  const head = (
    <div className="fa-cc-key-head">
      <strong>{t('assets.cc.key.title')}</strong>
      <label className="fa-cc-from">
        {t('assets.cc.from')}
        <DateField value={asked} onChange={takeDay} ariaLabel={t('assets.cc.from')} invalid={anyCharged} />
      </label>
      {!canWrite && (
        <span className="fa-cc-readonly">
          <LockGlyph size={14} aria-hidden="true" />
          {t('assets.cc.readOnly')}
        </span>
      )}
    </div>
  );
  const notes = (
    <>
      {anyCharged && canWrite && (
        <div className="fa-cc-note" role="status">
          <StatusWarnGlyph size={16} aria-hidden="true" />
          <span>{t('assets.cc.booked', { month: cal.month(answer.lastDepreciationPeriod ?? ''), day: cal.date(free) })}</span>
          <button type="button" className="btn btn--secondary btn--sm" onClick={() => takeDay(free)}>
            {t('assets.cc.takeDay', { day: cal.date(free) })}
          </button>
        </div>
      )}
      {refusedRow !== undefined && (
        <div>
          <ErrorBanner
            error={{ ok: false, error: v.rows[refusedRow.assetId]?.refused ?? '' } as Err}
            onRetry={() => store.dispatch({ e: 'retry', view: VIEW, asset: refusedRow.assetId })}
            {...(REFUSALS.includes(v.rows[refusedRow.assetId]?.refused ?? '') ? { message: t(`assets.cc.refusal.${v.rows[refusedRow.assetId]?.refused ?? ''}`) } : {})}
          />
        </div>
      )}
      {unsavedRow !== undefined && (
        <div>
          <ErrorBanner error={{ ok: false, error: 'transport_error' } as Err} message={t('assets.cc.unsaved', { number: unsavedRow.number })} onRetry={() => store.dispatch({ e: 'retry', view: VIEW, asset: unsavedRow.assetId })} />
        </div>
      )}
      {(v.failed || v.dayFailed) && <ErrorBanner context="read" error={{ ok: false, error: 'transport_error' } as Err} onRetry={() => store.dispatch({ e: 'reload', view: VIEW })} />}
    </>
  );

  if (phone) {
    const columns: DataTableColumn<KeyAsset>[] = [
      {
        key: 'name',
        header: t('assets.cc.key.asset'),
        fill: true,
        render: (a) => (
          <span className="fa-cc-key-two">
            <span className="fa-lead">{a.name}</span>
            <span className="fa-cc-key-second">{sharesText(a.shares, nameOf)}</span>
          </span>
        ),
      },
      {
        key: 'amount',
        header: t('assets.cc.key.perMonth'),
        unit: 'CHF',
        numeric: true,
        // As picked: the amount, its currency below it.
        render: (a) =>
          a.monthAmountRappen === null || !figures ? (
            ''
          ) : (
            <span className="fa-cc-key-two fa-cc-key-two--end">
              <span>{figure(a.monthAmountRappen)}</span>
              <span className="fa-cc-key-second">CHF</span>
            </span>
          ),
      },
    ];
    return (
      <section className="fa-cc-key" ref={root}>
        <div className="fa-card fa-cc-key-table fa-cc-key-table--phone">
        {head}
        {notes}
        <DataTable<KeyAsset>
          caption={t('assets.cc.key.title')}
          columns={columns}
          rows={answer.assets}
          rowKey={(a) => a.assetId}
          emptyState={t('assets.cc.key.empty')}
          expand={{
            label: (a) => `${a.number} ${a.name}`,
            render: (a) => {
              const asset = assets.find((x) => x.id === a.assetId);
              if (asset === undefined) return null;
              return <AssetCostCentersPart workspaceId={workspaceId} asset={asset} costCenters={centers.map((c) => ({ value: c.costCenterId, label: c.label ?? c.costCenterId, archived: c.archived }))} canWrite={canWrite} view="in_row" toast={toast} />;
            },
          }}
        />
        </div>
      </section>
    );
  }

  if (centers.length === 0) {
    return (
      <section className="fa-cc-key" ref={root}>
        {head}
        <p className="fa-hint">{t('assets.cc.key.noCenters')}</p>
      </section>
    );
  }

  const sumCell = (a: KeyAsset) => {
    const now = typed(a);
    if (now === null) return '';
    const sum = now.reduce((n, s) => n + s.bp, 0);
    // An asset that serves no cost centre at all stands whole on none: nothing is missing there until somebody types.
    if (sum === WHOLE || (draftOf(a.assetId) === undefined && a.shares.every((s) => s.costCenterId === null))) return percentLabel(WHOLE);
    if (!canWrite || chargedOn(a)) return percentLabel(sum);
    const last = [...centers].reverse().find((c) => (parsePercent(textOf(a, c.costCenterId)) ?? 0) > 0) ?? centers.find((c) => c.costCenterId === a.ownCostCenterId) ?? centers[0];
    return (
      <button
        type="button"
        className="btn btn--ghost btn--sm fa-cc-rest"
        disabled={sum > WHOLE || last === undefined || isShut(a.assetId)}
        onClick={() => {
          if (last === undefined) return;
          type(a, { ...(draftOf(a.assetId) ?? {}), [last.costCenterId]: percentText((parsePercent(textOf(a, last.costCenterId)) ?? 0) + WHOLE - sum) });
        }}
      >
        <StatusWarnGlyph size={14} aria-hidden="true" />
        {sum < WHOLE ? t('assets.cc.rest', { percent: percentLabel(WHOLE - sum) }) : t('assets.cc.over', { percent: percentLabel(sum - WHOLE) })}
      </button>
    );
  };

  const columns: DataTableColumn<KeyAsset>[] = [
    { key: 'number', header: t('assets.cc.key.number'), render: (a) => a.number },
    { key: 'name', header: t('assets.cc.key.asset'), fill: true, rowHeader: true, render: (a) => a.name },
    ...centers.map(
      (c): DataTableColumn<KeyAsset> => ({
        key: `cc:${c.costCenterId}`,
        header: c.label ?? c.costCenterId,
        numeric: true,
        control: true,
        width: '106px',
        render: (a) => (
          <span className="fa-cc-pct" data-cc-row={a.assetId}>
            <input
              className="field t-num"
              inputMode="decimal"
              value={textOf(a, c.costCenterId)}
              aria-label={t('assets.cc.key.cell', { center: c.label ?? c.costCenterId, number: a.number })}
              aria-invalid={parsePercent(textOf(a, c.costCenterId)) === null}
              disabled={!canWrite || chargedOn(a) || (c.archived && bpOf(a, c.costCenterId) === 0) || isShut(a.assetId)}
              onChange={(e) => type(a, { ...(draftOf(a.assetId) ?? {}), [c.costCenterId]: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur();
              }}
            />
            <span aria-hidden="true">%</span>
          </span>
        ),
      }),
    ),
    // The owner's pick of 26.12.2026: a last column, only when an asset stands on no cost centre, so the columns add up.
    ...(none === null
      ? []
      : [
          {
            key: 'cc:none',
            header: t('assets.cc.key.none'),
            numeric: true,
            width: '106px',
            render: (a: KeyAsset) => (draftOf(a.assetId) === undefined && bpOf(a, null) > 0 ? percentLabel(bpOf(a, null)) : ''),
          } satisfies DataTableColumn<KeyAsset>,
        ]),
    { key: 'sum', header: t('assets.cc.key.sum'), numeric: true, control: true, render: sumCell },
    { key: 'amount', header: t('assets.cc.key.perMonth'), unit: 'CHF', numeric: true, render: (a) => (a.monthAmountRappen === null || !figures ? '' : figure(a.monthAmountRappen)) },
    ...(withUntil ? [{ key: 'until', header: t('assets.cc.key.until'), render: (a: KeyAsset) => (a.validUntil === null ? '' : cal.date(a.validUntil)) }] : []),
  ];
  const footer: DataTableFooterCell[] = [
    { key: 'name', content: `${t('assets.cc.key.fullMonth')} CHF` },
    ...centers.map((c) => ({ key: `cc:${c.costCenterId}`, content: sums ? figure(c.monthAmountRappen) : '' })),
    ...(none === null ? [] : [{ key: 'cc:none', content: sums ? figure(none.monthAmountRappen) : '' }]),
    { key: 'amount', content: figures ? figure(answer.monthAmountRappen) : '' },
  ];

  return (
    <section className="fa-cc-key" ref={root}>
      <div className="fa-card fa-cc-key-table">
        {head}
        {notes}
        <DataTable<KeyAsset> tableId="assets.cost_center_key" caption={t('assets.cc.key.title')} columns={columns} rows={answer.assets} rowKey={(a) => a.assetId} emptyState={t('assets.cc.key.empty')} footer={footer} />
      </div>
    </section>
  );
}
