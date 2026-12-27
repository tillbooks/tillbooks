/**
 * Geplante Anschaffungen on the page Anlagen (H01 US-H01.29; the owner's pick of 26.12.2026: «Ausblick» the default, the
 * other two behind the gear as `assets.plan_view`). Three views of the same plans:
 *
 *  - `outlook`  «Ausblick»: a year in twelve columns, what is planned on top of what is in the books, the plans below.
 *  - `register` «Im Verzeichnis»: the list of plans above the register.
 *  - `year`     «Jahresplan»: a row per plan over twelve months; a purchase is moved with the mouse or the arrow keys.
 *
 * A plan stands apart from the register and its sums. Every Rappen is the engine's (`asset_plan_list`,
 * `asset_depreciation_forecast`); the screen adds up months and columns.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useI18n, useT } from '../../i18n';
import { useCalendarFormat } from '../../lib/format';
import { usePref } from '../../lib/prefs';
import { DataTable, type DataTableColumn, type DataTableFooterCell } from '../../components/DataTable';
import { HeadCell, HeaderFilterEmpty, useHeaderFilter, type HeaderColumn } from '../../components/HeaderFilter';
import { IconButton } from '../../components/IconButton';
import { Segmented } from '../../components/Segmented';
import { ErrorBanner, Skeleton } from '../../components/states';
import { Tooltip } from '../../components/Tooltip';
import type { TaxCodeLike } from '../../components/TaxCodeCombobox';
import type { UndoToast } from '../../components/UndoToast';
import { ChevronDownGlyph, DoneCheckGlyph, ChevronRightGlyph, StatusWarnGlyph, VOCABULARY } from '../../components/icons';
import { PayDayGlyph } from '../../components/icons/marks';
import { LockGlyph } from '../../components/states/glyphs';
import { WaitMark } from './AnlagenPage';
import { AssetPlanBody, type PlanAsset } from './AssetPlanBody';
import { counts, figure, monthsBetween, monthsOf, movedBy, parseYear, paymentsOf, sum, type MonthLine, type Plan, type PlanPatch, type PlanYearView } from './assetPlans';
import { asMeant, NEW, usePlanDesk, type PlanDesk } from './usePlanDesk';
import { usePhone } from './usePhone';

const AddGlyph = VOCABULARY.add.glyph;

export type PlanView = 'outlook' | 'register' | 'year';
/** This year and the four after it: the forecast's own horizon of 60 months. */
const YEARS = 5;

/** «Beendete zeigen» in the page's gear, with its state. */
export function PlanEndedChoice() {
  const t = useT();
  const [on, setOn] = usePref<boolean>('assets.plan_ended');
  return (
    <button type="button" role="switch" aria-checked={on === true} className="fa-pl-ended-choice" data-pref="assets.plan_ended" onClick={() => void setOn(on !== true)}>
      <span className="fa-pl-check" aria-hidden="true">{on === true && <DoneCheckGlyph size={16} />}</span>
      {t('assets.plan.showEnded')}
      <span className="fa-pl-state">{t(on === true ? 'assets.plan.on' : 'assets.plan.off')}</span>
    </button>
  );
}
/** The month as one or three letters of its name, in the person's language. */
const monthName = (locale: string, i: number, letters: number): string => new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'de-CH', { month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2026, i, 1))).slice(0, letters);

/** The year in which the next purchase begins says most; without one it is this year. */
const firstYear = (plans: readonly Plan[], today: string): number => Math.min(Number(today.slice(0, 4)) + YEARS - 1, Number((plans.find(counts)?.plannedOn ?? today).slice(0, 4)));

export interface AssetPlansProps {
  workspaceId: string;
  view: PlanView;
  assets: readonly PlanAsset[];
  canWrite: boolean;
  toast: UndoToast;
}

interface Shared {
  desk: PlanDesk;
  plans: Plan[];
  open: string | null;
  setOpen: (id: string | null) => void;
  body: (plan: Plan | null) => ReactNode;
  canWrite: boolean;
  /** The new plan, above the others. */
  fresh: ReactNode;
  phone: boolean;
  add: ReactNode;
  toast: UndoToast;
}

/** A company's own code for what it buys to keep, else the first rated input code, else none. */
function firstCode(codes: readonly TaxCodeLike[]): string | null {
  return (codes.find((c) => c.code === 'VST-I') ?? codes.find((c) => c.kind === 'input'))?.code ?? null;
}

function readCodes(body: unknown): TaxCodeLike[] {
  const rows = (body as { taxCodes?: unknown }).taxCodes;
  if (!Array.isArray(rows)) return [];
  return (rows as Record<string, unknown>[])
    .filter((r) => typeof r.code === 'string' && r.active !== false)
    .map((r) => ({ code: String(r.code), kind: String(r.kind ?? ''), rateBp: Number(r.rateBp ?? 0), label: String(r.label ?? r.code), ...(typeof r.formLine === 'string' ? { formLine: r.formLine } : {}) }));
}

/** Who gives rights in this company, by name, for a person who lacks one; null when it cannot be read or nobody has a name. */
function useGrantedBy(workspaceId: string, asked: boolean): string | null {
  const client = useClient();
  const [names, setNames] = useState<string | null>(null);
  useEffect(() => {
    if (!asked) return undefined;
    let live = true;
    void client.call('explain_member_access', { workspaceId, capability: 'manage_members' }).then(({ body }) => {
      const holders = (body as { holders?: unknown }).holders;
      if (!live || isErr(body) || !Array.isArray(holders)) return;
      const known = (holders as Record<string, unknown>[]).filter((h) => h.kind !== 'agent').map((h) => h.displayName).filter((n): n is string => typeof n === 'string' && n !== '');
      setNames(known.length === 0 ? null : known.slice(0, 2).join(', '));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, asked]);
  return names;
}

/** How long the focus may be nowhere before it counts as gone: a list that closes hands it back to its field. */
const LEFT_AFTER_MS = 150;

/**
 * The place of the new plan. It knows whether the person is in it, also in a list or calendar opened from it. It is left
 * once the press that took the focus away has ended (else the row under the pointer moves), and not while a field says
 * what is wrong with its text.
 */
function NewPlan({ onInside, children }: { onInside: (inside: boolean) => void; children: ReactNode }) {
  const timer = useRef(0);
  const pressed = useRef(false);
  const place = useRef<HTMLDivElement | null>(null);
  const tell = useRef(onInside);
  tell.current = onInside;
  const gone = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      const here = place.current;
      // Another window in front: the cursor is still here.
      if (here === null || here.contains(document.activeElement) || here.querySelector('[aria-invalid="true"]') !== null) return;
      if (pressed.current) gone();
      else tell.current(false);
    }, LEFT_AFTER_MS);
  };
  useEffect(() => {
    const down = () => {
      pressed.current = true;
    };
    const up = () => {
      pressed.current = false;
    };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('pointerup', up, true);
    document.addEventListener('pointercancel', up, true);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('pointerup', up, true);
      document.removeEventListener('pointercancel', up, true);
      window.clearTimeout(timer.current);
      tell.current(false);
    };
  }, []);
  // A button that held the focus can go («Verwerfen», once the book has the plan): no blur says so.
  useEffect(() => {
    if (document.activeElement === document.body) gone();
  });
  return (
    <div
      ref={place}
      className="fa-pl-new"
      onFocus={() => {
        window.clearTimeout(timer.current);
        tell.current(true);
      }}
      onBlur={gone}
    >
      {children}
    </div>
  );
}

/** What a filter leaves in the list: the open plan, so nobody loses the field they type in, and one that holds something unsaved. */
function useKept(open: string | null, failed: PlanDesk['failed']): (p: Plan) => boolean {
  return useCallback((p) => p.id === open || failed[p.id] !== undefined, [open, failed]);
}

export function AssetPlans({ workspaceId, view, assets, canWrite, toast }: AssetPlansProps) {
  const t = useT();
  const client = useClient();
  const phone = usePhone();
  const [open, setOpen] = useState<string | null>(null);
  const [showEnded] = usePref<boolean>('assets.plan_ended');
  const [codes, setCodes] = useState<TaxCodeLike[]>([]);
  // Whether the person stands in the fields of the new plan: then they stay under the cursor when the book has it.
  const [inside, setInside] = useState(false);
  const desk = usePlanDesk(workspaceId, (id) => (inside ? undefined : openIfNone(id)));
  // Only the person closes a row: what the page opens by itself waits until none stands open. The mark is on the closed row.
  const openIfNone = (id: string) => setOpen((now) => (now !== null && desk.plans?.some((p) => p.id === now && p.status === 'planned') === true ? now : id));
  useEffect(() => {
    let live = true;
    void client.call('vat_codes', { workspaceId }).then(({ body }) => {
      if (live && !isErr(body)) setCodes(readCodes(body));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);

  // What was not stored is said on the plan itself, so every failure opens its plan, the second of the same one too.
  const told = useRef<PlanDesk['failed']>({});
  useEffect(() => {
    const fresh = Object.keys(desk.failed).filter((id) => id !== NEW && desk.failed[id] !== told.current[id]);
    told.current = desk.failed;
    const id = fresh.at(-1);
    if (id !== undefined && !inside) openIfNone(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new failure only
  }, [desk.failed]);
  const grantedBy = useGrantedBy(workspaceId, !canWrite);

  if (desk.loadError !== null && desk.plans === null) return <ErrorBanner context="read" error={desk.loadError} onRetry={desk.reload} />;
  if (desk.plans === null) return <div className="fa-card"><Skeleton rows={6} /></div>;

  const plans = desk.plans.filter((p) => p.status === 'planned');
  const ended = desk.plans.filter((p) => p.status !== 'planned');
  const became = inside && desk.draft === null ? (plans.find((p) => p.id === desk.became) ?? null) : null;
  const body = (plan: Plan | null, key = plan?.id) => <AssetPlanBody key={key} desk={desk} plan={plan} codes={codes} assets={assets} canWrite={canWrite} grantedBy={grantedBy} />;
  const add = canWrite ? (
    <button
      type="button"
      className="btn btn--secondary fa-pl-add"
      onClick={() => {
        setOpen(null);
        // What is being written down stays: one new plan at a time.
        if (desk.draft === null) desk.start({ taxCode: firstCode(codes) });
      }}
    >
      <AddGlyph size={16} aria-hidden="true" />
      {t('assets.plan.add')}
    </button>
  ) : (
    <Tooltip content={grantedBy === null ? t('assets.plan.noRight') : t('assets.plan.noRightBy', { name: grantedBy })}>
      <button type="button" className="btn btn--secondary fa-pl-add" aria-disabled="true">
        <LockGlyph size={16} aria-hidden="true" />
        {t('assets.plan.add')}
      </button>
    </Tooltip>
  );
  const fresh =
    desk.draft === null && became === null ? null : (
      <NewPlan
        onInside={(now) => {
          setInside(now);
          // Left: it opens as a row of the list, as any plan.
          if (!now && became !== null) openIfNone(became.id);
        }}
      >
        {body(became, `new-${desk.begun}`)}
      </NewPlan>
    );
  // Its own row chosen, the new plan leaves its place above the list.
  const choose = (id: string | null) => {
    if (id !== null && id === became?.id) setInside(false);
    setOpen(id);
  };
  const shared: Shared = { desk, plans, open: open === became?.id ? null : open, setOpen: choose, body, fresh, canWrite, phone, add, toast };
  // Read again without an answer: what stands there may be old, and says so.
  const old = desk.loadError !== null && <ErrorBanner context="read" error={desk.loadError} onRetry={desk.reload} />;
  const endedList = showEnded === true && ended.length > 0 ? <Ended desk={desk} plans={ended} canWrite={canWrite} card={view === 'year'} /> : null;

  if (view === 'register') return <>{old}<PlanList {...shared} ended={endedList} /></>;
  if (view === 'year') return <>{old}<YearPlan {...shared} workspaceId={workspaceId} ended={endedList} /></>;
  return (
    <>
      {old}
      <Outlook {...shared} workspaceId={workspaceId} />
      <PlanList {...shared} ended={endedList} />
    </>
  );
}

/** The depreciation of one year, read again after every change of a plan. The year on screen stays while the next is read. */
function useYear(workspaceId: string, year: number, version: number): { view: PlanYearView | null; error: Err | null; again: () => void } {
  const client = useClient();
  const [view, setView] = useState<PlanYearView | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    let live = true;
    void client.call('asset_depreciation_forecast', { workspaceId, fromPeriod: `${year}-01`, toPeriod: `${year}-12`, includeBooked: true, includeDetail: true }).then(({ body }) => {
      if (!live) return;
      const parsed = isErr(body) ? null : parseYear(body, year);
      setError(parsed !== null ? null : isErr(body) ? body : ({ ok: false, error: 'transport_error' } as Err));
      if (parsed !== null) setView(parsed);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, year, version, asked]);
  return { view: view?.year === year ? view : null, error, again: () => setAsked((n) => n + 1) };
}

function YearNav({ year, first, onYear }: { year: number; first: number; onYear: (year: number) => void }) {
  const t = useT();
  return (
    <span className="fa-pl-year">
      <IconButton icon="previous" small context="" name={t('assets.plan.yearBack')} disabled={year <= first} onClick={() => onYear(year - 1)} />
      <strong className="t-num">{year}</strong>
      <IconButton icon="next" small context="" name={t('assets.plan.yearOn')} disabled={year >= first + YEARS - 1} onClick={() => onYear(year + 1)} />
    </span>
  );
}

/** Beside a chat the list leaves the category out, so a name stands whole; the opened plan says it. */
const NARROW = 1050;
function useNarrow(): { ref: (el: HTMLElement | null) => void; narrow: boolean } {
  const [narrow, setNarrow] = useState(false);
  const seen = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: HTMLElement | null) => {
    seen.current?.disconnect();
    seen.current = null;
    if (el === null || typeof ResizeObserver === 'undefined') return;
    const look = () => setNarrow(el.clientWidth > 0 && el.clientWidth < NARROW);
    seen.current = new ResizeObserver(look);
    seen.current.observe(el);
    look();
  }, []);
  return { ref, narrow };
}

/** The day of use, or the amber mark of a day that has passed. */
function PlanDay({ plan }: { plan: Plan }) {
  const cal = useCalendarFormat();
  if (!plan.late) return <>{cal.date(plan.plannedOn)}</>;
  return (
    <span className="fa-pl-late">
      <StatusWarnGlyph size={14} aria-hidden="true" />
      {cal.date(plan.plannedOn)}
    </span>
  );
}

/** On a row whose plan holds something the book did not take; the opened plan says it in words. */
function PlanName({ desk, plan }: { desk: PlanDesk; plan: Plan }) {
  const t = useT();
  const name = <span className="fa-lead" title={plan.name}>{plan.name}</span>;
  if (desk.failed[plan.id] === undefined) return name;
  return (
    <span className="fa-pl-named">
      {name}{' '}
      <WaitMark words={t('assets.plan.unsavedMark')} />
    </span>
  );
}

/* ---------- «Geplant»: the list ---------- */

function PlanList({ desk, plans, open, setOpen, body, fresh, phone, add, ended }: Shared & { ended: ReactNode }) {
  const t = useT();
  const cal = useCalendarFormat();
  const heads = useMemo<HeaderColumn<Plan>[]>(
    () => [
      { key: 'name', label: t('assets.plan.name'), kind: 'text', value: (p) => p.name, filterable: false },
      { key: 'category', label: t('assets.plan.category'), kind: 'text', value: (p) => p.categoryName },
      { key: 'usedFrom', label: t('assets.plan.usedFrom'), kind: 'date', value: (p) => p.plannedOn, bucket: (p) => ({ key: p.plannedOn.slice(0, 4), label: p.plannedOn.slice(0, 4), text: p.plannedOn.slice(0, 4), order: p.plannedOn.slice(0, 4) }) },
      { key: 'payOn', label: t('assets.plan.payOn'), kind: 'date', value: (p) => p.payOn, filterable: false },
      { key: 'pay', label: t('assets.plan.pay'), kind: 'amount', align: 'end', value: (p) => p.payRappen, filterable: false },
      { key: 'price', label: t('assets.plan.price'), kind: 'amount', align: 'end', value: (p) => p.costRappen, filterable: false },
      { key: 'month', label: t('assets.plan.perMonth'), kind: 'amount', align: 'end', value: (p) => p.depreciation?.firstRappen ?? null, filterable: false },
    ],
    [t],
  );
  const keep = useKept(open, desk.failed);
  const { rows, view } = useHeaderFilter(plans, heads, { id: 'assets.plans', defaultSort: { key: 'usedFrom', dir: 'asc' }, keep });
  const { ref, narrow } = useNarrow();
  const counted = rows.filter(counts);
  const late = rows.filter((p) => p.late);
  const total =
    late.length === 0 ? (
      t('assets.plan.sum')
    ) : (
      <Tooltip align="start" content={t('assets.plan.sumWithout', { names: late.map((p) => p.name).join(', ') })}>
        <span tabIndex={0}>{t('assets.plan.sumOf', { n: String(counted.length), of: String(rows.length) })}</span>
      </Tooltip>
    );
  // A payment the book cannot work out makes the sum unknown, not smaller.
  const pay = counted.some((p) => p.payRappen === null) ? null : sum(counted.map((p) => p.payRappen ?? 0));
  const phoneColumns: DataTableColumn<Plan>[] = [
    {
      key: 'name',
      header: t('assets.plan.name'),
      fill: true,
      render: (p) => (
        <span className="fa-cc-key-two">
          <PlanName desk={desk} plan={p} />
          <span className="fa-cc-key-second"><PlanDay plan={p} /></span>
        </span>
      ),
    },
    {
      key: 'pay',
      header: t('assets.plan.pay'),
      unit: 'CHF',
      numeric: true,
      render: (p) => (
        <span className="fa-cc-key-two fa-cc-key-two--end">
          <span>{p.payRappen === null ? '' : figure(p.payRappen)}</span>
          <span className="fa-cc-key-second">{t('assets.plan.chfOn', { day: cal.date(p.payOn) })}</span>
        </span>
      ),
    },
  ];
  const columns: DataTableColumn<Plan>[] = [
    { key: 'name', header: t('assets.plan.name'), fill: true, rowHeader: true, render: (p) => <PlanName desk={desk} plan={p} /> },
    ...(narrow ? [] : [{ key: 'category', header: t('assets.plan.category'), render: (p: Plan) => p.categoryName }]),
    { key: 'usedFrom', header: t('assets.plan.usedFrom'), render: (p) => <PlanDay plan={p} /> },
    { key: 'payOn', header: t('assets.plan.payOn'), render: (p) => cal.date(p.payOn) },
    { key: 'pay', header: t('assets.plan.pay'), unit: 'CHF', numeric: true, render: (p) => (p.payRappen === null ? '' : figure(p.payRappen)) },
    { key: 'price', header: t('assets.plan.price'), unit: 'CHF', numeric: true, render: (p) => figure(p.costRappen) },
    { key: 'month', header: t('assets.plan.perMonth'), unit: 'CHF', numeric: true, render: (p) => (p.depreciation === null ? '' : figure(p.depreciation.firstRappen)) },
  ];
  const footer: DataTableFooterCell[] = phone
    ? [{ key: 'name', content: total }, { key: 'pay', content: pay === null ? '' : `CHF ${figure(pay)}` }]
    : [
        { key: 'name', content: total },
        { key: 'pay', content: pay === null ? '' : figure(pay) },
        { key: 'price', content: figure(sum(counted.map((p) => p.costRappen))) },
        { key: 'month', content: figure(sum(counted.map((p) => p.depreciation?.firstRappen ?? 0))) },
      ];
  return (
    <section ref={ref} data-narrow={narrow && !phone ? '' : undefined} className={`fa-card fa-pl-card fa-pl-list${phone ? ' fa-pl-phone' : ''}`} aria-label={t('assets.plan.title')}>
      <div className="fa-pl-bar">
        <strong>{t('assets.plan.title')}</strong>
        {plans.length > 0 && <span className="fa-pl-dim">{t(plans.length === 1 ? 'assets.plan.countOne' : 'assets.plan.count', { n: String(plans.length) })}</span>}
        <span className="fa-pl-space" />
        {add}
      </div>
      {fresh}
      {plans.length === 0 ? (
        desk.draft === null && <p className="fa-pl-empty">{t('assets.plan.none')}</p>
      ) : (
        <DataTable<Plan>
          tableId="assets.plans"
          signs={false}
          caption={t('assets.plan.title')}
          columns={phone ? phoneColumns : columns}
          rows={rows}
          rowKey={(p) => p.id}
          headerFilter={view}
          {...(rows.length === 0 ? {} : { footer })}
          emptyState={<HeaderFilterEmpty view={view} />}
          expand={{ render: (p) => body(p), label: (p) => p.name, openKey: open, onOpenChange: setOpen }}
        />
      )}
      {ended}
    </section>
  );
}

/** «Beendete zeigen»: how each ended, and the way back. */
function Ended({ desk, plans, canWrite, card }: { desk: PlanDesk; plans: Plan[]; canWrite: boolean; card: boolean }) {
  const t = useT();
  const how = (p: Plan) => (p.status === 'dropped' ? t('assets.plan.dropped') : p.assetNumber === null ? t('assets.plan.boughtShort') : t('assets.plan.boughtAs', { number: p.assetNumber }));
  const list = (
    <div className="fa-pl-ended">
      <table className="fa-pl-sub">
        <thead>
          <tr>
            <th scope="col">{t(card ? 'assets.plan.name' : 'assets.plan.ended')}</th>
            <th scope="col">{t('assets.plan.how')}</th>
            {!card && <th scope="col" className="t-num">{t('assets.plan.price')} CHF</th>}
            {canWrite && <td />}
          </tr>
        </thead>
        <tbody>
          {plans.map((p) => (
            <tr key={p.id}>
              <th scope="row">{p.name}</th>
              <td>{how(p)}</td>
              {!card && <td className="t-num">{figure(p.costRappen)}</td>}
              {canWrite && (
                <td className="t-num">
                  <button type="button" className="btn btn--secondary btn--sm" onClick={() => desk.change(p.id, { status: 'planned', assetId: null }, t('assets.plan.saidAgain', { name: p.name }))}>
                    {t('assets.plan.again')}
                  </button>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      {plans.map((p) => (desk.failed[p.id] === undefined ? null : <ErrorBanner key={p.id} error={desk.failed[p.id]?.error} onRetry={() => desk.retry(p.id)} />))}
    </div>
  );
  if (!card) return list;
  return (
    <section className="fa-card fa-pl-card" aria-label={t('assets.plan.ended')}>
      <div className="fa-pl-bar">
        <strong>{t('assets.plan.ended')}</strong>
      </div>
      {list}
    </section>
  );
}

/* ---------- «Ausblick» ---------- */

function Outlook({ desk, plans, phone, workspaceId }: Shared & { workspaceId: string }) {
  const t = useT();
  const { locale } = useI18n();
  const cal = useCalendarFormat();
  const first = Number(desk.today.slice(0, 4));
  const [year, setYear] = useState(() => firstYear(plans, desk.today));
  const [what, setWhat] = useState<'dep' | 'pay'>('dep');
  const [month, setMonth] = useState<number | null>(null);
  const { view, error, again } = useYear(workspaceId, year, desk.version);
  const pays = useMemo(() => paymentsOf(plans, year), [plans, year]);
  const zero = monthsOf(year).map(() => 0);
  const own = what === 'dep' ? (view?.own ?? zero) : zero;
  const planned = what === 'dep' ? (view?.planned ?? zero) : pays.months;
  const lines = what === 'dep' ? view?.lines : pays.lines;
  const max = Math.max(1, ...own.map((v, i) => v + (planned[i] ?? 0)));
  const waiting = what === 'dep' && view === null;
  const picked = month === null ? null : (lines?.[month] ?? []);
  return (
    <section className="fa-card fa-pl-card" aria-label={t('assets.page.view.outlook')}>
      <div className="fa-pl-bar">
        <YearNav
          year={year}
          first={first}
          onYear={(y) => {
            setYear(y);
            setMonth(null);
          }}
        />
        <Segmented<'dep' | 'pay'>
          label={t('assets.plan.what')}
          value={what}
          onChange={setWhat}
          options={[
            { value: 'dep', label: t('assets.plan.dep') },
            { value: 'pay', label: t('assets.plan.pays') },
          ]}
        />
        <span className="fa-pl-space" />
        {!waiting && (
          <dl className="fa-pl-keys">
            {what === 'dep' && (
              <div>
                <dt>
                  <i className="fa-pl-tone fa-pl-tone--own" aria-hidden="true" />
                  {t('assets.plan.own')}
                  {view !== null && view.withoutUnits.length > 0 && <WaitMark words={t('assets.plan.withoutUnits', { assets: view.withoutUnits.join(', ') })} />}
                </dt>
                <dd className="t-num">CHF {figure(sum(own))}</dd>
              </div>
            )}
            <div>
              <dt>
                <i className="fa-pl-tone fa-pl-tone--plan" aria-hidden="true" />
                {t('assets.plan.title')}
              </dt>
              <dd className="t-num">CHF {figure(sum(planned))}</dd>
            </div>
            {what === 'dep' && (
              <div>
                <dt>{t('assets.plan.inYear')}</dt>
                <dd className="t-num">CHF {figure(sum(own) + sum(planned))}</dd>
              </div>
            )}
          </dl>
        )}
      </div>
      {error !== null && desk.loadError === null && what === 'dep' && <ErrorBanner context="read" error={error} onRetry={again} />}
      {waiting ? (
        error === null && <Skeleton rows={5} />
      ) : (
        <>
          <div className="fa-pl-unit">{t('assets.plan.chfMonth')}</div>
          <div className="fa-pl-chart" role="group" aria-label={`${t(what === 'dep' ? 'assets.plan.dep' : 'assets.plan.pays')} ${year}`}>
            {monthsOf(year).map((m, i) => {
              const [a, b] = [own[i] ?? 0, planned[i] ?? 0];
              return (
                <button key={m} type="button" className="fa-pl-col" aria-expanded={month === i} aria-label={`${cal.month(m)}, CHF ${figure(a + b)}`} onClick={() => setMonth(month === i ? null : i)}>
                  <span className="fa-pl-col-sum t-num">{a + b === 0 ? '' : figure(a + b)}</span>
                  <span className="fa-pl-col-bar">
                    {b > 0 && <i className="fa-pl-tone fa-pl-tone--plan" style={{ height: `${(b / max) * 100}%` }} />}
                    {a > 0 && <i className="fa-pl-tone fa-pl-tone--own" style={{ height: `${(a / max) * 100}%` }} />}
                  </span>
                  <span className="fa-pl-col-name">{monthName(locale, i, phone ? 1 : 3)}</span>
                </button>
              );
            })}
          </div>
          {month !== null && picked !== null && (
            <div className="fa-pl-month">
              <div className="fa-pl-bar">
                <strong>{cal.month(monthsOf(year)[month] ?? '')}</strong>
                <span className="fa-pl-space" />
                <IconButton icon="close" small context="" name={t('assets.common.close')} onClick={() => setMonth(null)} />
              </div>
              {picked.length === 0 ? <p className="fa-pl-empty">{t(what === 'dep' ? 'assets.plan.noDep' : 'assets.plan.noPay')}</p> : <MonthTable key={what} what={what} lines={picked} phone={phone} />}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function MonthTable({ what, lines, phone }: { what: 'dep' | 'pay'; lines: MonthLine[]; phone: boolean }) {
  const t = useT();
  const stand = useCallback((l: MonthLine) => t(l.planned ? 'assets.plan.title' : 'assets.plan.own'), [t]);
  const heads = useMemo<HeaderColumn<MonthLine>[]>(
    () => [
      { key: 'name', label: t(what === 'dep' ? 'assets.plan.asset' : 'assets.plan.name'), kind: 'text', value: (l) => l.name, filterable: false },
      ...(what === 'dep' ? [{ key: 'stand', label: t('assets.plan.stand'), kind: 'text' as const, value: stand }] : []),
      { key: 'amount', label: t('assets.plan.amount'), kind: 'amount', align: 'end', value: (l) => l.amountRappen, filterable: false },
    ],
    [t, what, stand],
  );
  const { rows, view } = useHeaderFilter(lines, heads, { id: `assets.plans.month.${what}` });
  const columns: DataTableColumn<MonthLine>[] = phone
    ? [
        {
          key: 'name',
          header: t(what === 'dep' ? 'assets.plan.asset' : 'assets.plan.name'),
          fill: true,
          render: (l) => (
            <span className="fa-cc-key-two">
              <span className="fa-lead">{l.name}</span>
              <span className="fa-cc-key-second">{stand(l)}</span>
            </span>
          ),
        },
        {
          key: 'amount',
          header: t('assets.plan.amount'),
          unit: 'CHF',
          numeric: true,
          render: (l) => (
            <span className="fa-cc-key-two fa-cc-key-two--end">
              <span>{figure(l.amountRappen)}</span>
              <span className="fa-cc-key-second">CHF</span>
            </span>
          ),
        },
      ]
    : [
        { key: 'name', header: t(what === 'dep' ? 'assets.plan.asset' : 'assets.plan.name'), fill: true, rowHeader: true, render: (l) => l.name },
        ...(what === 'dep' ? [{ key: 'stand', header: t('assets.plan.stand'), render: stand }] : []),
        { key: 'amount', header: t('assets.plan.amount'), unit: 'CHF', numeric: true, render: (l) => figure(l.amountRappen) },
      ];
  const total = figure(sum(rows.map((l) => l.amountRappen)));
  const planned = sum(rows.filter((l) => l.planned).map((l) => l.amountRappen));
  return (
    <div className={phone ? 'fa-pl-phone' : undefined}>
      <DataTable<MonthLine>
        tableId={`assets.plans.month.${what}`}
        signs={false}
        caption={t('assets.plan.month')}
        rows={rows}
        rowKey={(l) => l.key}
        headerFilter={view}
        emptyState={<HeaderFilterEmpty view={view} />}
        columns={columns}
        footer={[
          { key: 'name', content: t('assets.plan.sum') },
          { key: 'amount', content: phone ? `CHF ${total}` : total },
        ]}
      />
      {what === 'dep' && planned > 0 && <p className="fa-pl-of">{t('assets.plan.ofPlanned', { amount: figure(planned) })}</p>}
    </div>
  );
}

/* ---------- «Jahresplan» ---------- */

function YearPlan({ desk, plans: stored, open, setOpen, body, fresh, canWrite, phone, add, workspaceId, ended, toast }: Shared & { workspaceId: string; ended: ReactNode }) {
  const t = useT();
  const { locale } = useI18n();
  const cal = useCalendarFormat();
  const first = Number(desk.today.slice(0, 4));
  // A block stands where the person put it while the book is asked; what the book did not take stands where it was.
  const plans = useMemo(() => stored.map((p) => asMeant(p, desk.waiting[p.id], desk.today)), [stored, desk.waiting, desk.today]);
  const [year, setYear] = useState(() => firstYear(plans, desk.today));
  const { view, error, again } = useYear(workspaceId, year, desk.version);
  // The figures are the book's, those of the payments too.
  const pays = useMemo(() => paymentsOf(stored, year), [stored, year]);
  const heads = useMemo<HeaderColumn<Plan>[]>(
    () => [
      { key: 'name', label: t('assets.plan.name'), kind: 'text', value: (p) => p.name, filterable: false },
      { key: 'usedFrom', label: t('assets.plan.date'), kind: 'date', value: (p) => p.plannedOn, filterable: false },
      { key: 'category', label: t('assets.plan.category'), kind: 'text', value: (p) => p.categoryName, sortable: false },
    ],
    [t],
  );
  const keep = useKept(open, desk.failed);
  const { rows: filtered, view: head } = useHeaderFilter(plans, heads, { id: 'assets.plans.year', defaultSort: { key: 'usedFrom', dir: 'asc' }, keep });
  // A phone has no column heads here, so a filter set in a wide window would hide plans unseen.
  const rows = phone ? plans : filtered;

  const move = (p: Plan, n: number) => {
    if (n === 0 || !canWrite) return;
    // Counted to the month beside the block, from the days as they were typed: a payment day not stored yet moves along.
    const meant = asMeant(p, desk.meant[p.id], desk.today);
    const patch: PlanPatch = movedBy(meant, monthsBetween(meant.plannedOn, p.plannedOn) + n);
    const day = patch.plannedOn ?? p.plannedOn;
    if (day < desk.today) {
      toast.refuse(t('assets.plan.past', { day: cal.date(day) }));
      return;
    }
    const to = Number(day.slice(0, 4));
    if (to !== year && to >= first && to < first + YEARS) setYear(to);
    desk.change(p.id, patch, patch.payOn == null ? t('assets.plan.saidMoved', { name: p.name, day: cal.date(day) }) : t('assets.plan.saidMovedPay', { name: p.name, day: cal.date(day), pay: cal.date(patch.payOn) }));
  };

  const zero = monthsOf(year).map(() => 0);
  const planned = view?.planned ?? zero;
  const own = view?.own ?? zero;
  const all = planned.map((v, i) => v + (own[i] ?? 0));
  const bar = (
    <div className="fa-pl-bar">
      <YearNav year={year} first={first} onYear={setYear} />
      <span className="fa-pl-space" />
      {add}
    </div>
  );
  const notes = (
    <>
      {fresh}
      {error !== null && desk.loadError === null && <ErrorBanner context="read" error={error} onRetry={again} />}
    </>
  );
  const none = plans.length === 0 && desk.draft === null && <p className="fa-pl-empty">{t('assets.plan.none')}</p>;

  if (phone) {
    const cell = (v: number) => (view === null || v === 0 ? '' : figure(v));
    return (
      <>
        <section className="fa-card fa-pl-card" aria-label={t('assets.page.view.year')}>
          {bar}
          {notes}
          {rows.map((p) => (
            <div key={p.id} className="fa-pl-prow-wrap">
              <button type="button" className="fa-pl-prow" aria-expanded={open === p.id} onClick={() => setOpen(open === p.id ? null : p.id)}>
                <span className="fa-cc-key-two">
                  <PlanName desk={desk} plan={p} />
                  <span className="fa-cc-key-second"><PlanDay plan={p} /></span>
                </span>
                <span className="fa-cc-key-two fa-cc-key-two--end">
                  <span className="t-num">{p.payRappen === null ? '' : figure(p.payRappen)}</span>
                  <span className="fa-cc-key-second">{t('assets.plan.chfOn', { day: cal.date(p.payOn) })}</span>
                </span>
                {open === p.id ? <ChevronDownGlyph size={16} aria-hidden="true" /> : <ChevronRightGlyph size={16} aria-hidden="true" />}
              </button>
              {open === p.id && <div className="fa-pl-new">{body(p)}</div>}
            </div>
          ))}
          {none}
        </section>
        <section className="fa-card fa-pl-card" aria-label={String(year)}>
          <table className="fa-pl-months">
            <thead>
              <tr>
                <th scope="col">CHF</th>
                <th scope="col">{t('assets.plan.payShort')}</th>
                <th scope="col">{t('assets.plan.title')}</th>
                <th scope="col">{t('assets.plan.own')}</th>
              </tr>
            </thead>
            <tbody>
              {monthsOf(year).map((m, i) => (
                <tr key={m}>
                  <th scope="row">{monthName(locale, i, 12)}</th>
                  <td className="t-num">{(pays.months[i] ?? 0) === 0 ? '' : figure(pays.months[i] ?? 0)}</td>
                  <td className="t-num">{cell(planned[i] ?? 0)}</td>
                  <td className="t-num">{cell(own[i] ?? 0)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">{year}</th>
                <td className="t-num">{figure(sum(pays.months))}</td>
                <td className="t-num">{view === null ? '' : figure(sum(planned))}</td>
                <td className="t-num">{view === null ? '' : figure(sum(own))}</td>
              </tr>
            </tfoot>
          </table>
        </section>
        {ended}
      </>
    );
  }

  const depreciation = (
    <>
      <span className="fa-pl-long">{t('assets.plan.foot.dep')}</span>
      <span className="fa-pl-short">{t('assets.plan.foot.depShort')}</span>
    </>
  );
  const foot: { key: string; label: ReactNode; values: number[]; strong: boolean; known: boolean }[] = [
    { key: 'pay', label: t('assets.plan.foot.pay'), values: pays.months, strong: true, known: true },
    { key: 'planned', label: <>{depreciation} {t('assets.plan.foot.planned')}</>, values: planned, strong: false, known: view !== null },
    { key: 'own', label: <>{depreciation} {t('assets.plan.foot.own')}</>, values: own, strong: false, known: view !== null },
    { key: 'all', label: <>{depreciation} {t('assets.plan.foot.all')}</>, values: all, strong: true, known: view !== null },
  ];
  return (
    <>
    <section className="fa-card fa-pl-card" aria-label={t('assets.page.view.year')}>
      {bar}
      {notes}
      <div className="fa-pl-plan">
        <div className="fa-pl-row fa-pl-row--head">
          <span className="fa-pl-heads">
            {heads.map((c) => (
              <HeadCell key={c.key} view={head} column={c} />
            ))}
          </span>
          {monthsOf(year).map((m, i) => (
            <span key={m}>{monthName(locale, i, 3)}</span>
          ))}
        </div>
        {rows.map((p) => (
          <PlanRow key={p.id} plan={p} year={year} open={open === p.id} onOpen={() => setOpen(open === p.id ? null : p.id)} canWrite={canWrite} onMove={(n) => move(p, n)} name={<PlanName desk={desk} plan={p} />}>
            {open === p.id && <div className="fa-pl-new">{body(stored.find((s) => s.id === p.id) ?? p)}</div>}
          </PlanRow>
        ))}
        {none}
        {foot.map((r) => (
          <div key={r.key} className={`fa-pl-row fa-pl-row--foot${r.strong ? ' fa-pl-row--strong' : ''}`}>
            <span>{r.label}</span>
            {r.values.map((v, i) => (
              <span key={i} className="t-num">
                {!r.known || v === 0 ? '' : figure(v)}
              </span>
            ))}
          </div>
        ))}
      </div>
      </section>
      {ended}
    </>
  );
}

/** One plan over twelve months: its block in the month of use, a line for the months it is written off, the payment's mark. */
function PlanRow({ plan, year, open, onOpen, canWrite, onMove, name, children }: { name: ReactNode; plan: Plan; year: number; open: boolean; onOpen: () => void; canWrite: boolean; onMove: (months: number) => void; children: ReactNode }) {
  const t = useT();
  const cal = useCalendarFormat();
  const row = useRef<HTMLDivElement | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const held = useRef(false);
  const start = `${year}-01`;
  const used = monthsBetween(start, plan.plannedOn.slice(0, 7));
  const paid = monthsBetween(start, plan.payOn.slice(0, 7));
  const ends = plan.depreciation?.endsOn == null ? null : monthsBetween(start, plan.depreciation.endsOn);
  // A declining plan without a residual goes on; one that charges nothing has no line.
  const runs = (i: number): boolean => !plan.late && plan.depreciation !== null && i >= used && (ends === null || i <= ends);

  const monthAt = (x: number): number | null => {
    const cells = [...(row.current?.querySelectorAll<HTMLElement>('[data-month]') ?? [])];
    const hit = cells.findIndex((c) => {
      const b = c.getBoundingClientRect();
      return x >= b.left && x < b.right;
    });
    return hit < 0 ? null : hit;
  };
  // A press that never left its month opens the plan; one that did moves it, and the click after it does nothing.
  const dragged = useRef(false);
  const down = (e: PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    held.current = true;
    dragged.current = false;
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const drag = (e: PointerEvent<HTMLButtonElement>) => {
    if (!held.current) return;
    const at = monthAt(e.clientX);
    if (at !== used) dragged.current = true;
    setOver(at === used ? null : at);
  };
  const letGo = () => {
    held.current = false;
    setOver(null);
  };
  const up = (e: PointerEvent<HTMLButtonElement>) => {
    if (!held.current) return;
    letGo();
    const at = monthAt(e.clientX);
    if (dragged.current && at !== null && at !== used) onMove(at - used);
  };
  // The one place where the page moves the cursor (asset-plan-cursor-paper.md, C2): it stood on the block, this draw took the
  // block away, and it is nowhere. It goes to the block in its new month, or to the plan's name. Decided in this draw only.
  const onBlock = useRef(false);
  const block = useRef<HTMLButtonElement | null>(null);
  const lead = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (!onBlock.current || (block.current !== null && document.activeElement === block.current)) return;
    onBlock.current = false;
    if (document.activeElement === document.body) (block.current ?? lead.current)?.focus({ preventScroll: true });
  });
  const keys = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    onMove(e.key === 'ArrowRight' ? 1 : -1);
  };
  const second = plan.late ? <PlanDay plan={plan} /> : used < 0 ? t('assets.plan.since', { day: cal.date(plan.plannedOn) }) : used > 11 ? t('assets.plan.from', { day: cal.date(plan.plannedOn) }) : plan.categoryName;
  return (
    <>
      <div className="fa-pl-row fa-pl-row--plan" data-open={open ? '' : undefined} ref={row} onClick={(e) => (e.target instanceof Element && e.target.closest('button') !== null ? undefined : onOpen())}>
        <button type="button" className="fa-pl-name" ref={lead} aria-expanded={open} onClick={onOpen}>
          {name}
          <span className="fa-pl-second" data-category={!plan.late && used >= 0 && used <= 11 ? '' : undefined}>{second}</span>
        </button>
        {monthsOf(year).map((m, i) => (
          <span key={m} className="fa-pl-cell" data-month={i} data-over={over === i ? '' : undefined}>
            {runs(i) && <i className={`fa-pl-run${i === used ? ' fa-pl-run--start' : ''}`} aria-hidden="true" />}
            {i === used && !plan.late && (
              <button
                type="button"
                className="fa-pl-block"
                ref={block}
                disabled={!canWrite}
                aria-label={t('assets.plan.block', { name: plan.name, month: cal.month(plan.plannedOn.slice(0, 7)) })}
                onPointerDown={down}
                onPointerMove={drag}
                onPointerUp={up}
                onPointerCancel={letGo}
                onKeyDown={keys}
                onFocus={() => {
                  onBlock.current = true;
                }}
                onBlur={(e) => {
                  // Another window in front: the cursor is still here.
                  if (document.activeElement !== e.currentTarget) onBlock.current = false;
                }}
                onClick={() => {
                  if (!dragged.current) onOpen();
                  dragged.current = false;
                }}
              >
                {plan.plannedOn.slice(8, 10)}.{paid === i && <PayDayGlyph size={14} strokeWidth={2} />}
              </button>
            )}
            {i === paid && paid !== used && !plan.late && (
              <Tooltip content={t('assets.plan.fact.payOn', { day: cal.date(plan.payOn) })}>
                <span className="fa-pl-pay" role="img" tabIndex={0} aria-label={t('assets.plan.fact.payOn', { day: cal.date(plan.payOn) })}>
                  <PayDayGlyph size={14} strokeWidth={2} />
                </span>
              </Tooltip>
            )}
          </span>
        ))}
      </div>
      {children}
    </>
  );
}
