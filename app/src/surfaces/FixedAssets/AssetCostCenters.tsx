/**
 * Kostenstellen einer Anlage (H01 US-H01.27/28; the owner's answer of 26.12.2026: all three views are built, «In der
 * Zeile» is the default, the other two sit behind the page's gear as `assets.cost_center_view`).
 *
 * This file holds the two views of the opened asset: «In der Zeile» (the shares are fields of the asset) and
 * «Zeitachse» (a band of months; a click on a month sets the day). Both use one editor and one history, and both
 * store at once when the shares sum to 100 %: no save button, a toast with the way back (S23, S24). A day in a month
 * that a posted run charged is refused with the first free day beside it (S2). Nobody types a reason.
 *
 * Every Rappen comes from the engine; the browser adds only percents.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';

import { Link } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { amountsShown, leavable, shut } from './shareDesk';
import { dayInField, showsDay, useRowLeave } from './useRowLeave';
import { deskOf, undoOf, useDesk, useDeskView, type DeskStore, type Said } from './shareDeskStore';
import { formatMoney, useT } from '../../i18n';
import { useCalendarFormat } from '../../lib/format';
import { bookDayOf, bookToday } from '../../lib/bookDay';
import { DateField } from '../../components/DateField';
import { IconButton } from '../../components/IconButton';
import { Select } from '../../components/Select';
import { ErrorBanner, Skeleton } from '../../components/states';
import type { UndoToast } from '../../components/UndoToast';
import { StatusWarnGlyph } from '../../components/icons';
import { LockGlyph } from '../../components/states/glyphs';
import { settingOn } from './AssetRegister';
import {
  WHOLE,
  counting,
  dayBefore,
  firstFreeDay,
  nextMonth,
  parsePercent,
  percentLabel,
  percentText,
  sharesOn,
  stretchesOf,
  type Share,
  type ShareSet,
  type SharesAnswer,
} from './costCenterShares';

export interface CostCenterChoice {
  value: string;
  label: string;
  archived?: boolean;
}

export interface CostCenterAsset {
  id: string;
  number: string;
  costCenterId: string | null;
  acquisitionDate: string;
  depreciationStartDate: string | null;
  lastDepreciationPeriod?: string | null;
  status: string;
}

export type CostCenterView = 'in_row' | 'timeline' | 'key';

/** Whether the company has several cost centres per asset switched on (`assets.cost_center_shares`). */
export function useCostCenterShares(workspaceId: string | null): boolean {
  const client = useClient();
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void client.call('settings_get', { workspaceId, key: 'assets.cost_center_shares' }).then(({ body }) => {
      if (live && !isErr(body)) setOn(settingOn(body));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  return on;
}

/** The refusals of the book this part says in its own words. */
export const REFUSALS: readonly string[] = ['cost_center_archived', 'setting_off', 'asset_terminal', 'period_already_charged', 'invalid_input'];

interface Row {
  costCenterId: string;
  text: string;
}

const rowsOf = (shares: readonly Share[]): Row[] => shares.map((s) => ({ costCenterId: s.costCenterId ?? '', text: percentText(s.bp) }));

/** The typed rows as shares, or null while a percent is no number. */
function typed(rows: readonly Row[]): Share[] | null {
  const out: Share[] = [];
  for (const r of rows) {
    const bp = parsePercent(r.text);
    if (bp === null) return null;
    // A field says no cost centre as '', the book as null.
    out.push({ costCenterId: r.costCenterId === '' ? null : r.costCenterId, bp });
  }
  return out;
}

export function sharesText(shares: readonly Share[], nameOf: (id: string | null) => string): string {
  if (shares.length === 1) return nameOf(shares[0]?.costCenterId ?? null);
  return shares.map((s) => `${nameOf(s.costCenterId)} ${percentLabel(s.bp)}`).join(' · ');
}

/** The desk speaks through the screen that is open: what was stored with its way back, what was refused. */
export function useDeskVoice(store: DeskStore, toast: UndoToast, nameOf: (id: string | null) => string, ready = true): void {
  const t = useT();
  const cal = useCalendarFormat();
  useEffect(() => {
    // A screen that does not know the cost centres' names yet says nothing: the words wait for it.
    if (!ready) return undefined;
    const voice = {
      said: (say: Said, undo: () => Promise<boolean>) => {
        const number = store.numbers.get(say.asset) ?? '';
        if (say.what === 'stored') {
          const record = store.desk.records.find((r) => r.id === say.record);
          if (record === undefined) return;
          toast.say(t('assets.cc.stored', { number, shares: sharesText(record.wrote, nameOf), day: cal.date(record.day) }), undo, `${store.desk.id}|${record.id}`);
        } else if (say.what === 'failed' || (say.what === 'refused' && say.record !== null)) toast.refuse(t('assets.cc.undoFailed', { number }));
        // The asset first: the row it belongs to may be on no screen any more.
        else if (say.what === 'refused' && say.text !== null && REFUSALS.includes(say.text)) toast.refuse(`${t('assets.cc.unsaved', { number })} ${t(`assets.cc.refusal.${say.text}`)}`);
        else if (say.what === 'changed') toast.refuse(t('assets.cc.changed', { number }));
        else toast.refuse(t('assets.cc.unsaved', { number }));
      },
    };
    return store.speakThrough(voice);
  }, [store, toast, t, cal, nameOf, ready]);
}

export interface AssetCostCentersPartProps {
  workspaceId: string;
  asset: CostCenterAsset;
  costCenters: readonly CostCenterChoice[];
  canWrite: boolean;
  view: CostCenterView;
  /** «Verteilschlüssel»: where the shares are changed; the opened asset then shows what counted when. */
  keyHref?: string;
  toast: UndoToast;
  /** The name of a person of the company, for who set the shares. */
  personLabel?: (id: string) => string;
  /** Told after a store, so the register reads its column again. */
  onStored?: () => void;
}

export function AssetCostCentersPart({ workspaceId, asset, costCenters, canWrite, view, keyHref, toast, onStored, personLabel }: AssetCostCentersPartProps) {
  const t = useT();
  const cal = useCalendarFormat();
  const client = useClient();
  const headId = useId();
  const viewId = `editor:${asset.id}:${useId()}`;
  const start = asset.depreciationStartDate ?? asset.acquisitionDate;
  const free = firstFreeDay(asset.lastDepreciationPeriod, start);
  const terminal = asset.status === 'disposed' || asset.status === 'archived';
  const locked = !canWrite || terminal;

  /**
   * The desk decides what is stored (docs/planning/design/asset-cost-centre-store-paper.md). This screen draws its
   * state and hands in what the person does: it holds no copy of the book and sends nothing itself.
   */
  const store = deskOf(client, workspaceId);
  const desk = useDesk(store);
  useDeskView(store, viewId, 'editor', asset.id, free, free);
  const v = desk.views[viewId];
  const line = v?.rows[asset.id];
  const known = line?.book?.kind === 'list' ? line.book.answer : null;
  // While the book is read again the last answer stays on the page, shut and without amounts (R1).
  const seen = useRef<SharesAnswer | null>(null);
  if (known !== null) seen.current = known;
  const answer = known ?? seen.current;
  // The asset's one cost centre as the book reads it: its own, else its category's.
  const own = answer?.own === undefined ? asset.costCenterId : answer.own;
  const day = v === undefined || v.startFree !== null ? null : v.day;
  const asked = v?.dayAsked ?? day;
  const isShut = v === undefined || shut(desk, viewId, asset.id);
  const busy = isShut && !locked && v?.failed !== true;
  /** «Zeitachse»: the editor shows once a month is chosen. */
  const [bandMonth, setBandMonth] = useState<string | null>(null);

  const nameOf = useCallback(
    (id: string | null): string => (id === null || id === '' ? t('assets.cc.none') : (costCenters.find((c) => c.value === id)?.label ?? id)),
    [costCenters, t],
  );

  // The desk speaks through the screen that is open: what was stored with its way back, what was refused.
  store.numbers.set(asset.id, asset.number);
  useDeskVoice(store, toast, nameOf);

  // Told after every store and undo, so the register reads its column again.
  const changes = desk.records.length + desk.records.filter((r) => r.undone).length;
  const told = useRef(changes);
  useEffect(() => {
    if (told.current === changes) return;
    told.current = changes;
    onStored?.();
  }, [changes, onStored]);

  const sets = useMemo(() => answer?.sets ?? [], [answer]);
  const draft = (line?.draft ?? null) as Row[] | null;
  const rows = useMemo(() => draft ?? (day === null ? [] : rowsOf(sharesOn(sets, day, own))), [draft, sets, day, own]);
  const shares = typed(rows);
  const sum = shares === null ? null : shares.reduce((n, s) => n + s.bp, 0);
  const booked = asked !== null && asked < free;

  /** What the person typed, handed to the desk: whole (100 %, every line with a cost centre) or not yet. */
  const type = (next: Row[]) => {
    const as = typed(next);
    const whole = as !== null && as.reduce((n, s) => n + s.bp, 0) === WHOLE && !as.some((s) => s.bp <= 0 || s.costCenterId === null);
    store.dispatch({ e: 'type', view: viewId, asset: asset.id, draft: next, content: whole ? as : null });
  };
  const root = useRef<HTMLDivElement | null>(null);
  /** The row is left: the desk stores it when it is whole and differs (R2), on the day «Ab» shows and on no other. */
  const leave = () => {
    if (!locked && !booked && showsDay(root, store.desk.views[viewId]?.day ?? null)) store.dispatch({ e: 'leave', view: viewId, asset: asset.id, blocked: false });
  };
  const asks = useRowLeave(
    {
      each: true,
      place: (el) => {
        if (undoOf(store, el) === asset.id) return { row: asset.id, part: true };
        if (root.current?.contains(el) !== true) return null;
        if (el.closest('[data-cc-part]') !== null) return { row: asset.id, part: true };
        return el.closest('.fa-cc-pct') !== null ? { row: asset.id, part: false } : null;
      },
      drafts: () => (leavable(store.desk, viewId, asset.id) ? [asset.id] : []),
      leave,
      // A day typed and not yet handed on, and the screen goes: the whole draft goes along with that day, as «Ab» does.
      goes: () => {
        const said = dayInField(root);
        if (!locked && said !== null && said >= free && said >= start && said !== store.desk.views[viewId]?.day && leavable(store.desk, viewId, asset.id)) store.dispatch({ e: 'day', view: viewId, day: said });
      },
    },
    desk,
  );
  const takeDay = (d: string | null) => {
    if (d !== null && !locked) store.dispatch({ e: 'day', view: viewId, day: d });
  };
  const setRow = (i: number, patch: Partial<Row>) => {
    type(rows.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  };
  if (v?.failed === true && answer === null) return <ErrorBanner context="read" error={{ ok: false, error: 'transport_error' } as Err} onRetry={() => store.dispatch({ e: 'reload', view: viewId })} />;
  if (answer === null || day === null || asked === null) return <Skeleton rows={3} />;

  const used = rows.map((r) => r.costCenterId);
  const choices = (current: string) =>
    costCenters.filter((c) => c.value === current || (c.archived !== true && !used.includes(c.value))).map((c) => ({ value: c.value, label: c.label }));
  const canAdd = !locked && costCenters.some((c) => c.archived !== true && !used.includes(c.value));
  const rest = sum === null ? null : WHOLE - sum;
  const next = counting(sets).find((s) => s.validFrom > day);

  // The amounts stand only while the fields say what is stored for that day: a typed share has no amount yet.
  const monthParts = view === 'key' ? null : (amountsShown(desk, viewId, asset.id) as Map<string | null, number> | null);
  const monthOf = (id: string): string => {
    const amount = monthParts?.get(id === '' ? null : id);
    return amount === undefined ? '' : formatMoney(amount, 'CHF').slice('CHF '.length);
  };

  const editor = (
    <div className="fa-cc-editor" role="group" aria-labelledby={headId} aria-busy={busy}>
      <div className="fa-cc-head">
        <strong id={headId}>{t('assets.cc.title')}</strong>
        <label className="fa-cc-from" data-cc-part="">
          {t('assets.cc.from')}
          <span>
            <DateField value={asked} onChange={takeDay} ariaLabel={t('assets.cc.from')} min={start} disabled={locked} invalid={booked} />
          </span>
        </label>
        {locked && <span className="fa-cc-readonly">{terminal ? t('assets.cc.terminal') : t('assets.cc.readOnly')}</span>}
      </div>
      {booked && !locked && (
        <div className="fa-cc-note" role="status">
          <StatusWarnGlyph size={16} aria-hidden="true" />
          <span>{t('assets.cc.booked', { month: cal.month(asset.lastDepreciationPeriod ?? ''), day: cal.date(free) })}</span>
          <button type="button" className="btn btn--secondary btn--sm" data-cc-part="" onClick={() => takeDay(free)}>
            {t('assets.cc.takeDay', { day: cal.date(free) })}
          </button>
        </div>
      )}
      {line?.refused != null && (
        <div>
          <ErrorBanner
            error={{ ok: false, error: line.refused } as Err}
            onRetry={() => store.dispatch({ e: 'retry', view: viewId, asset: asset.id })}
            {...(REFUSALS.includes(line.refused) ? { message: t(`assets.cc.refusal.${line.refused}`) } : {})}
          />
        </div>
      )}
      {line?.unsaved != null && (
        <div>
          <ErrorBanner error={{ ok: false, error: 'transport_error' } as Err} message={t('assets.cc.unsaved', { number: asset.number })} onRetry={() => store.dispatch({ e: 'retry', view: viewId, asset: asset.id })} />
        </div>
      )}
      {v?.failed === true && <ErrorBanner context="read" error={{ ok: false, error: 'transport_error' } as Err} onRetry={() => store.dispatch({ e: 'reload', view: viewId })} />}
      <div className="fa-cc-rows">
        <div className="fa-cc-row fa-cc-row--head">
          <span>{t('assets.cc.center')}</span>
          <span className="fa-cc-num">{t('assets.cc.share')}</span>
          <span className="fa-cc-num">{t('assets.cc.perMonth')}</span>
          <span>
            {!locked && rest !== null && rest !== 0 && (
              <button
                type="button"
                className="btn btn--ghost btn--sm fa-cc-rest"
                disabled={rest < 0 || rows.length === 0 || isShut}
                onClick={() => {
                  // The rest goes to the last row, so one click makes the shares whole.
                  const last = rows.length - 1;
                  const bp = (parsePercent(rows[last]?.text ?? '') ?? 0) + rest;
                  if (bp > 0) setRow(last, { text: percentText(bp) });
                }}
              >
                <StatusWarnGlyph size={14} aria-hidden="true" />
                {rest > 0 ? t('assets.cc.rest', { percent: percentLabel(rest) }) : t('assets.cc.over', { percent: percentLabel(-rest) })}
              </button>
            )}
          </span>
        </div>
        {rows.map((r, i) => (
          <div className="fa-cc-row" key={`${r.costCenterId}-${i}`}>
            <Select
              value={r.costCenterId}
              onChange={(v) => setRow(i, { costCenterId: v })}
              options={choices(r.costCenterId)}
              ariaLabel={t('assets.cc.center')}
              placeholder={t('assets.cc.none')}
              disabled={locked || isShut}
            />
            <span className="fa-cc-pct">
              <input
                className="field t-num"
                inputMode="decimal"
                value={r.text}
                aria-label={t('assets.cc.shareOf', { center: nameOf(r.costCenterId) })}
                aria-invalid={parsePercent(r.text) === null}
                disabled={locked || isShut}
                onChange={(e) => setRow(i, { text: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                }}
              />
              <span aria-hidden="true">%</span>
            </span>
            <span className="fa-cc-num t-num">{monthOf(r.costCenterId)}</span>
            <span data-cc-part="">
              {!locked && rows.length > 1 && (
                <IconButton
                  icon="close"
                  small
                  name={t('assets.cc.remove')}
                  context={nameOf(r.costCenterId)}
                  disabled={isShut}
                  onClick={() => {
                    type(rows.filter((_, k) => k !== i));
                  }}
                />
              )}
            </span>
          </div>
        ))}
        {canAdd && (
          <div className="fa-cc-row">
            <Select
              value=""
              disabled={isShut}
              onChange={(picked) => {
                type([...rows, { costCenterId: picked, text: rest !== null && rest > 0 ? percentText(rest) : '' }]);
              }}
              options={choices('')}
              ariaLabel={t('assets.cc.add')}
              placeholder={t('assets.cc.addShort')}
              className="fa-cc-add"
            />
          </div>
        )}
      </div>
      {next !== undefined && !booked && (
        <p className="fa-cc-until">{t('assets.cc.until', { day: cal.date(dayBefore(next.validFrom)), shares: sharesText(next.shares.map((s) => ({ costCenterId: s.costCenterId ?? own, bp: s.bp })), nameOf) })}</p>
      )}
    </div>
  );

  return (
    <div className="fa-cc" data-view={view} ref={root}>
      {view === 'timeline' && (
        <Band
          sets={sets}
          own={own}
          rule={answer.monthRule}
          start={start}
          free={free}
          chosen={bandMonth}
          nameOf={nameOf}
          places={costCenters.map((c) => c.value)}
          onMonth={(period) => {
            // The open month's row is left first, on its own day (a tap clicks before any timer, so it is asked now);
            // what is still a draft goes with that month, so nothing typed for one month rides on the next one.
            asks();
            store.dispatch({ e: 'type', view: viewId, asset: asset.id, draft: null, content: null });
            if (bandMonth === period) return setBandMonth(null);
            setBandMonth(period);
            const first = `${period}-01`;
            if (!locked) store.dispatch({ e: 'day', view: viewId, day: first < free ? free : first < start ? start : first, carry: false });
          }}
          onBooked={(period) => toast.refuse(t('assets.cc.bookedMonth', { month: cal.month(period), day: cal.date(free) }))}
        />
      )}
      {view === 'key' && (
        <div className="fa-cc-head">
          <strong id={headId}>{t('assets.cc.title')}</strong>
          {keyHref !== undefined && (
            <Link className="btn btn--secondary btn--sm fa-cc-tokey" to={keyHref}>
              {t('assets.cc.key.change')}
            </Link>
          )}
        </div>
      )}
      {/* A store that was refused or got no answer keeps its editor on the page, whatever month is open. */}
      {(view === 'in_row' || (view === 'timeline' && (bandMonth !== null || line?.refused != null || line?.unsaved != null))) && editor}
      <History sets={sets} own={own} start={start} nameOf={nameOf} always={view === 'key'} {...(personLabel === undefined ? {} : { personLabel })} />
    </div>
  );
}

/** The months of this and the next business year, each split by the shares that count in it. */
function Band(props: {
  sets: readonly ShareSet[];
  own: string | null;
  rule: 'by_days' | 'month_end';
  start: string;
  free: string;
  chosen: string | null;
  nameOf: (id: string | null) => string;
  /** The cost centres in their own order: the place gives the tone. */
  places: readonly string[];
  onMonth: (period: string) => void;
  onBooked: (period: string) => void;
}) {
  const t = useT();
  const cal = useCalendarFormat();
  const year = Number(bookToday().slice(0, 4));
  const months: string[] = [];
  for (let p = `${year}-01`; months.length < 24; p = nextMonth(p)) months.push(p);
  // One tone per cost centre, in the order they first appear; the tones are steps of the ink, never a hue.
  const order: (string | null)[] = [];
  const seen = (id: string | null) => {
    if (!order.includes(id)) order.push(id);
  };
  seen(props.own);
  for (const s of counting(props.sets)) for (const r of s.shares) seen(r.costCenterId ?? props.own);
  // As picked: a cost centre keeps its tone on every asset, by its place among the cost centres.
  const tone = (id: string | null) => {
    const at = props.places.indexOf(id ?? '');
    return Math.min(at < 0 ? order.indexOf(id) : at, 4);
  };
  const startPeriod = props.start.slice(0, 7);
  const freePeriod = props.free.slice(0, 7);
  return (
    <div className="fa-cc-band-wrap">
      <ul className="fa-cc-legend">
        {order.map((id) => (
          <li key={id ?? 'own'}>
            <i className={`fa-cc-tone fa-cc-tone--${tone(id)}`} aria-hidden="true" />
            {props.nameOf(id)}
          </li>
        ))}
      </ul>
      <div className="fa-cc-years" aria-hidden="true">
        <span>{year}</span>
        <span>{year + 1}</span>
      </div>
      <div className="fa-cc-band" role="group" aria-label={t('assets.cc.band')}>
        {months.map((p) => {
          const before = p < startPeriod;
          const charged = !before && p < freePeriod;
          const first = p === startPeriod ? Number(props.start.slice(8)) : 1;
          const stretches = before ? [] : stretchesOf(props.sets, p, props.own, props.rule, first);
          const words = `${cal.month(p)}: ${before ? t('assets.cc.notYet') : stretches.map((s) => sharesText(s.shares, props.nameOf)).join(' / ')}${charged ? `, ${t('assets.cc.charged')}` : ''}`;
          return (
            <button
              key={p}
              type="button"
              className="fa-cc-month"
              aria-label={words}
              aria-pressed={props.chosen === p}
              data-charged={charged}
              disabled={before}
              onClick={() => (charged ? props.onBooked(p) : props.onMonth(p))}
            >
              <span className="fa-cc-cols">
                {stretches.map((s) => (
                  <span key={s.fromDay} className="fa-cc-col" style={{ flexGrow: s.toDay - s.fromDay + 1 }}>
                    {s.shares.map((r) => (
                      <i key={r.costCenterId ?? 'own'} className={`fa-cc-tone fa-cc-tone--${tone(r.costCenterId)}`} style={{ flexGrow: r.bp }} />
                    ))}
                  </span>
                ))}
              </span>
              <span className="fa-cc-month-name">
                {cal.month(p).slice(0, 1)}
                <span className="fa-cc-month-rest">{cal.month(p).slice(1, 3)}</span>
              </span>
              <span className="fa-cc-lock">{charged && <LockGlyph size={12} aria-hidden="true" />}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Which shares counted from when to when, newest first; a replaced set stays readable. */
function History({ sets, own, start, nameOf, always = false, personLabel = (id) => id }: { sets: readonly ShareSet[]; own: string | null; start: string; nameOf: (id: string | null) => string; always?: boolean; personLabel?: (id: string) => string }) {
  const t = useT();
  const cal = useCalendarFormat();
  if (sets.length === 0 && !always) return null;
  const first = counting(sets)[0];
  const full = (s: ShareSet) => s.shares.map((r) => ({ costCenterId: r.costCenterId ?? own, bp: r.bp }));
  return (
    <table className="fa-cc-history">
      <caption className="visually-hidden">{t('assets.cc.history')}</caption>
      <thead>
        <tr>
          <th scope="col">{t('assets.cc.col.from')}</th>
          <th scope="col">{t('assets.cc.col.until')}</th>
          <th scope="col">{t('assets.cc.col.shares')}</th>
          <th scope="col">{t('assets.cc.col.set')}</th>
        </tr>
      </thead>
      <tbody>
        {sets.map((s) => (
          <tr key={s.setId} data-replaced={s.replaced}>
            <td className="t-num">{cal.date(s.validFrom)}</td>
            <td className="t-num">{s.replaced ? t('assets.cc.replaced') : s.validUntil === null ? '' : cal.date(s.validUntil)}</td>
            <td>
              {/* A share never ends a line between its number and its sign; the line breaks as the words run. */}
              {sharesText(full(s), nameOf).replace(/ %/g, '\u00a0%')}
            </td>
            <td className="fa-cc-by">{[s.setBy === null ? null : personLabel(s.setBy), s.setAt === null ? null : cal.date(bookDayOf(s.setAt))].filter((x) => x !== null).join(', ')}</td>
          </tr>
        ))}
        {(first === undefined || first.validFrom > start) && (
          <tr>
            <td className="t-num">{cal.date(start)}</td>
            <td className="t-num">{first === undefined ? '' : cal.date(dayBefore(first.validFrom))}</td>
            <td>{nameOf(own)}</td>
            <td className="fa-cc-by">{t('assets.cc.withAsset')}</td>
          </tr>
        )}
      </tbody>
    </table>
  );
}
