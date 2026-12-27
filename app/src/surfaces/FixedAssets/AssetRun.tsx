/**
 * assets-3 (H04 §2c, the owner's pick A «In the register»): the depreciation run IN the register. «Abschreiben» turns
 * the list itself into the run: until which month, the assets charged, their months, what is booked and what is left.
 *
 *  - THE LIST IS THE REVIEW. Every figure is `asset_depreciation_run_preview`, which writes nothing, and the button
 *    books exactly those figures: the create carries the preview's selection hash, so a register that moved in between
 *    is `run_changed` and the new figures show first. No sum is taken in the browser.
 *  - STAND HEUTE AND WHAT IS WORKED OUT (D315): the heads say which figures are the books' and which are calculated,
 *    the opened row says from what. The one thing to type, units, is a field in a block of its own above the list.
 *  - NOBODY IS ASKED TO SAVE: an asset left out, units, the text and the choices are stored for the period the moment
 *    they are made (`asset_depreciation_run_input_save`) and are there on the next visit. An asset left out can be
 *    taken back at once. The one button books.
 *  - AN ASSET LEFT OUT stays due. The next run of the same month holds exactly the assets left out.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { useColumnEdge } from './useColumnEdge';
import { Link } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { formatMoney, useT, useTStrict } from '../../i18n';
import { bookThisMonth, bookThisYear } from '../../lib/bookDay';
import { ActionFeedback } from '../../components/ActionFeedback';
import { IconButton } from '../../components/IconButton';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { useColumnChoice } from '../../components/TableList';
import { Field } from '../../components/Field';
import { HeaderFilterEmpty, useHeaderFilter, type HeaderColumn } from '../../components/HeaderFilter';
import { Segmented } from '../../components/Segmented';
import { Select } from '../../components/Select';
import { ChevronRightGlyph } from '../../components/icons';
import { ErrorBanner, Skeleton } from '../../components/states';
import { LockGlyph } from '../../components/states/glyphs';
import { WaitMark } from './AnlagenPage';
import { usePhone } from './usePhone';
import { usePref } from '../../lib/prefs';
import { sharesText } from './AssetCostCenters';
import { counting, daysIn, parseShares, stretchesOf, type SharesAnswer } from './costCenterShares';
import {
  frequencyOf,
  frequenciesOf,
  frequencyOfPeriod,
  isRunPeriod,
  periodHolding,
  runPeriods,
  switchedTo,
  useFiscalYearStart,
  useRunPeriodLabel,
} from './runPeriod';

const money = (rappen: number): string => formatMoney(rappen, 'CHF');
/** The figure of a cell: every column here is in the book's one currency, which the button names. */
const RUN_MONTHS = { month: 1, quarter: 3, year: 12 } as const;
const figure = (rappen: number): string => money(rappen).slice('CHF '.length);
const CREATE_VERB = 'asset_depreciation_run_create';
const POST_VERB = 'asset_depreciation_run_post';
const DRAG_TYPE = 'application/x-till-asset';
/** The reasons a person can lift here: they are the person's own choice. */
const LEFT_OUT = 'left_out';
/** An asset that waits for its figure: a units method without this period's units. */
const NEEDS_UNITS = 'missing_production_data';

export interface RunLine {
  assetId: string;
  assetNumber: string;
  assetName: string;
  nbvBeforeRappen: number;
  amountRappen: number;
  nbvAfterRappen: number;
  isFinal: boolean;
  unitsProduced: number | null;
  fromPeriod: string | null;
  months: number;
  monthAmounts: { period: string; amountRappen: number }[];
  glDeprExpenseAccountId: string;
  glAccumDeprAccountId: string;
  /** What the amount charges each cost centre (26.12.2026); absent while the asset charges one cost centre alone. */
  costCenterParts?: { costCenterId: string | null; amountRappen: number }[];
}

export interface RunCenter {
  costCenterId: string | null;
  label: string | null;
  /** The name alone, for the short say in the list. */
  name: string | null;
  assets: number;
  amountRappen: number;
  lines: { assetId: string; amountRappen: number }[];
}

export interface NotIncluded {
  assetId: string;
  assetNumber: string;
  reason: string;
}

export interface RunInput {
  excludeAssetIds: string[];
  unitsByAsset: Record<string, number>;
  description: string | null;
  categoryId: string | null;
  costCenterId: string | null;
  postingGranularity: string | null;
}

export interface RunPreview {
  period: string;
  postingGranularity: string;
  lines: RunLine[];
  notIncluded: NotIncluded[];
  totalAmountRappen: number;
  totalNbvBeforeRappen: number;
  totalNbvAfterRappen: number;
  /** The same lines by cost centre, summed by the book («Je Kostenstelle», 26.12.2026). */
  byCostCenter: RunCenter[];
  gapMonths: Map<string, string[]>;
  /** What the run says about the business year and what was booked or typed before it was one, by its code. */
  yearNotes: { code: string; period: string; months: string[]; amountRappen: number; unitsAssets: string[]; input: RunInput }[];
  /** Of an asset written off by units: the first and last month whose units are still asked for. */
  openMonths: Map<string, [string, string]>;
  selectionHash: string;
  blocked: string | null;
  bookedThrough: string | null;
  behindAssetIds: string[];
  /** The company's own text, period filled in: what is booked when none is typed. */
  defaultText: string;
  input: RunInput;
}

export const EMPTY_INPUT: RunInput = { excludeAssetIds: [], unitsByAsset: {}, description: null, categoryId: null, costCenterId: null, postingGranularity: null };

const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(rec) : []);

function readInput(raw: unknown): RunInput {
  const input = rec(raw);
  return {
    excludeAssetIds: Array.isArray(input.excludeAssetIds) ? input.excludeAssetIds.filter((x): x is string => typeof x === 'string') : [],
    unitsByAsset: Object.fromEntries(Object.entries(rec(input.unitsByAsset)).filter((e): e is [string, number] => typeof e[1] === 'number')),
    description: strOrNull(input.description),
    categoryId: strOrNull(input.categoryId),
    costCenterId: strOrNull(input.costCenterId),
    postingGranularity: strOrNull(input.postingGranularity),
  };
}

export function parsePreview(body: unknown): RunPreview | null {
  const b = rec(body);
  if (typeof b.selectionHash !== 'string' || !Array.isArray(b.lines)) return null;
  return {
    period: str(b.period),
    postingGranularity: str(b.postingGranularity) || 'detailed',
    lines: list(b.lines).map((l) => ({
      assetId: str(l.assetId),
      assetNumber: str(l.assetNumber),
      assetName: str(l.assetName),
      nbvBeforeRappen: num(l.nbvBeforeRappen),
      amountRappen: num(l.amountRappen),
      nbvAfterRappen: num(l.nbvAfterRappen),
      isFinal: l.isFinal === true,
      unitsProduced: typeof l.unitsProduced === 'number' ? l.unitsProduced : null,
      fromPeriod: strOrNull(l.fromPeriod),
      months: num(l.months),
      monthAmounts: list(l.monthAmounts).map((m) => ({ period: str(m.period), amountRappen: num(m.amountRappen) })),
      glDeprExpenseAccountId: str(l.glDeprExpenseAccountId),
      glAccumDeprAccountId: str(l.glAccumDeprAccountId),
      ...(Array.isArray(l.costCenterParts) && l.costCenterParts.length > 0
        ? { costCenterParts: list(l.costCenterParts).map((p) => ({ costCenterId: strOrNull(p.costCenterId), amountRappen: num(p.amountRappen) })) }
        : {}),
    })),
    notIncluded: list(b.notIncluded).map((s) => ({ assetId: str(s.assetId), assetNumber: str(s.assetNumber), reason: str(s.reason) })),
    totalAmountRappen: num(b.totalAmountRappen),
    totalNbvBeforeRappen: num(b.totalNbvBeforeRappen),
    totalNbvAfterRappen: num(b.totalNbvAfterRappen),
    byCostCenter: list(b.byCostCenter).map((c) => ({
      costCenterId: strOrNull(c.costCenterId),
      label: strOrNull(c.code) === null && strOrNull(c.name) === null ? null : [strOrNull(c.code), strOrNull(c.name)].filter((x) => x !== null).join(' '),
      name: strOrNull(c.name) ?? strOrNull(c.code),
      assets: num(c.assets),
      amountRappen: num(c.amountRappen),
      lines: list(c.lines).map((l) => ({ assetId: str(l.assetId), amountRappen: num(l.amountRappen) })),
    })),
    gapMonths: new Map(
      list(b.warnings)
        .filter((w) => w.code === 'period_gap' && Array.isArray(w.months))
        .map((w) => [str(w.assetId), (w.months as unknown[]).filter((m): m is string => typeof m === 'string')]),
    ),
    yearNotes: list(b.warnings)
      .filter((w) => w.code === 'earlier_year_in_year' || w.code === 'input_under_old_name')
      .map((w) => ({
        code: str(w.code),
        period: str(w.period),
        months: Array.isArray(w.months) ? w.months.filter((m): m is string => typeof m === 'string') : [],
        amountRappen: num(w.amountRappen),
        unitsAssets: Array.isArray(w.unitsAssetNumbers) ? w.unitsAssetNumbers.filter((n): n is string => typeof n === 'string') : [],
        input: readInput(w.input),
      })),
    openMonths: new Map(
      list(b.warnings)
        .filter((w) => w.code === 'units_open_months')
        .map((w) => [str(w.assetId), [str(w.from), str(w.to)]]),
    ),
    selectionHash: b.selectionHash,
    blocked: strOrNull(rec(b.blocked).error),
    bookedThrough: strOrNull(b.bookedThrough),
    behindAssetIds: Array.isArray(b.behindAssetIds) ? b.behindAssetIds.filter((x): x is string => typeof x === 'string') : [],
    defaultText: str(b.defaultText),
    input: readInput(b.input),
  };
}

/** The input as the preview, the create and the save take it: nothing chosen is nothing sent. */
export function inputArgs(input: RunInput): Record<string, unknown> {
  return {
    ...(input.excludeAssetIds.length > 0 ? { excludeAssetIds: input.excludeAssetIds } : {}),
    ...(Object.keys(input.unitsByAsset).length > 0 ? { unitsByAsset: input.unitsByAsset } : {}),
    ...(input.categoryId === null ? {} : { categoryId: input.categoryId }),
    ...(input.costCenterId === null ? {} : { costCenterId: input.costCenterId }),
    ...(input.postingGranularity === null ? {} : { postingGranularity: input.postingGranularity }),
  };
}

/** The same, with the text: what `asset_depreciation_run_input_save` keeps for the period. */
export function savedArgs(input: RunInput): Record<string, unknown> {
  return { ...inputArgs(input), ...(input.description === null ? {} : { description: input.description }) };
}

export interface RunAsset {
  id: string;
  number: string;
  name: string;
  categoryId: string;
  /** What its units are counted in (m², km); null when nobody named it. */
  unitName?: string | null;
  /** The first day it is written off, and its one cost centre: for the line that says how a month was divided. */
  depreciationStartDate?: string | null;
  acquisitionDate?: string;
  costCenterId?: string | null;
}
interface Choice {
  value: string;
  label: string;
}

/** What was booked, and what was typed for it, so that undoing the booking brings the run back as it was. */
export interface BookedRun {
  runId: string;
  period: string;
  amountRappen: number;
  input: RunInput;
}

export interface AssetRunProps {
  workspaceId: string;
  /** The period in the address; anything that is no run period opens the book's own. */
  period: string;
  onPeriod: (period: string) => void;
  onClose: () => void;
  onBooked: (booked: BookedRun) => void;
  assets: readonly RunAsset[];
  categories: readonly { id: string; code: string; name: string }[];
  costCenters: readonly Choice[];
  accounts: readonly { id: string; number: string; name: string }[];
}

export function AssetRun({ workspaceId, period: asked, onPeriod, onClose, onBooked, assets, categories, costCenters, accounts }: AssetRunProps) {
  const t = useT();
  const tStrict = useTStrict();
  const client = useClient();
  const phone = usePhone();
  // 26.12.2026: the same run by cost centre, for who reads it that way (`assets.run_grouping`, per person).
  const [grouping, setGrouping] = usePref<string>('assets.run_grouping');
  const byCenter = grouping === 'cost_center';
  const periodLabel = useRunPeriodLabel();
  const { can } = useCapabilities();
  const canPost = can(CAP.post);

  const [input, setInput] = useState<RunInput>(EMPTY_INPUT);
  const [preview, setPreview] = useState<RunPreview | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  // While new figures are on their way the ones on screen are old, so nothing is booked from them.
  const [reading, setReading] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [outOpen, setOutOpen] = useState(false);
  const [dragging, setDragging] = useState<'in' | 'out' | null>(null);
  const [undo, setUndo] = useState<{ words: string; before: RunInput } | null>(null);
  // Every read and every save is numbered; an answer that is not the newest is dropped, so a slow one never overwrites.
  const turn = useRef(0);
  const saving = useRef<Promise<unknown>>(Promise.resolve());
  // One key per attempt at the same figures (§H-IDEMPOTENT): a second click or a retry replays, it never books twice.
  const booking = useRef(false);
  const attempt = useRef<{ of: string; create: string; post: string } | null>(null);

  // A month is a month everywhere; a quarter or a year waits for the business year it is read by.
  const yearStart = useFiscalYearStart(workspaceId);
  const period = isRunPeriod(asked, yearStart ?? '') ? asked : null;

  // Without a period in the address: the one of the workspace's own frequency that holds this month.
  useEffect(() => {
    if (period !== null || yearStart === null) return undefined;
    let live = true;
    void client.call('settings_get', { workspaceId, key: 'assets.run_frequency' }).then((res) => {
      if (live) onPeriod(periodHolding(frequencyOf(isErr(res.body) ? null : rec(rec(res.body).setting).value), bookThisMonth(), yearStart));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, period, yearStart, onPeriod]);

  const read = useCallback(
    async (of: string, args: RunInput | null): Promise<void> => {
      const mine = (turn.current += 1);
      setReading(true);
      const call = async (a: RunInput) => client.call('asset_depreciation_run_preview', { workspaceId, period: of, ...inputArgs(a) });
      let res = await call(args ?? EMPTY_INPUT);
      let used = args ?? EMPTY_INPUT;
      if (args === null && !isErr(res.body)) {
        // First look at a period: what was typed for it before is taken up again.
        const kept = parsePreview(res.body)?.input ?? EMPTY_INPUT;
        if (mine === turn.current && Object.keys(inputArgs(kept)).length > 0) res = await call(kept);
        used = kept;
      }
      if (mine !== turn.current) return;
      setReading(false);
      if (isErr(res.body)) {
        setError(res.body);
        return;
      }
      const parsed = parsePreview(res.body);
      if (parsed === null) return;
      setError(null);
      setPreview(parsed);
      if (args === null) setInput(used);
    },
    [client, workspaceId],
  );

  useEffect(() => {
    if (period === null) return;
    setPreview(null);
    setInput(EMPTY_INPUT);
    setUndo(null);
    setChanged(false);
    void read(period, null);
  }, [period, read]);

  /** Take a choice: store it, then show what it changes. Saves run one after the other, so the last one stands. */
  const take = useCallback(
    (next: RunInput) => {
      if (period === null) return;
      setInput(next);
      setChanged(false);
      const save = async () => {
        const res = await client.call('asset_depreciation_run_input_save', { workspaceId, period, ...savedArgs(next), idempotencyKey: crypto.randomUUID() });
        if (isErr(res.body)) setError(res.body);
      };
      saving.current = saving.current.then(save, save);
      // The text changes no figure, so the figures stay as they stand.
      if (JSON.stringify(inputArgs(next)) !== JSON.stringify(inputArgs(input))) void read(period, next);
    },
    [client, workspaceId, period, read, input],
  );

  const byId = useMemo(() => new Map(assets.map((a) => [a.id, a])), [assets]);
  const categoryOf = useCallback(
    (assetId: string): string => categories.find((c) => c.id === byId.get(assetId)?.categoryId)?.name ?? '',
    [byId, categories],
  );
  const codeOf = (assetId: string): string => categories.find((c) => c.id === byId.get(assetId)?.categoryId)?.code ?? '';
  const accountOf = (id: string): string => {
    const a = accounts.find((x) => x.id === id);
    return a === undefined ? '' : `${a.number} ${a.name}`;
  };

  const leaveOut = (assetId: string) => {
    if (input.excludeAssetIds.includes(assetId)) return;
    const a = byId.get(assetId);
    setUndo({ words: t('assets.run.leftOut', { asset: `${a?.number ?? ''} ${a?.name ?? ''}`.trim() }), before: input });
    take({ ...input, excludeAssetIds: [...input.excludeAssetIds, assetId] });
  };
  const takeBack = (assetId: string) => {
    setUndo(null);
    take({ ...input, excludeAssetIds: input.excludeAssetIds.filter((id) => id !== assetId) });
  };

  const book = useCallback(async () => {
    // The ref, not the state: two clicks in one frame both still see `busy` as false.
    if (period === null || preview === null || booking.current) return;
    booking.current = true;
    setBusy(true);
    setError(null);
    setChanged(false);
    await saving.current;
    const of = `${period} ${preview.selectionHash} ${input.description ?? ''}`;
    if (attempt.current?.of !== of) attempt.current = { of, create: crypto.randomUUID(), post: crypto.randomUUID() };
    const keys = attempt.current;
    const created = await client.call(CREATE_VERB, {
      workspaceId,
      period,
      ...inputArgs(input),
      expectedSelectionHash: preview.selectionHash,
      idempotencyKey: keys.create,
    });
    // The very same lines may already wait as a draft (a prepared run): that draft is the run to book.
    const waiting = isErr(created.body) && created.body.error === 'run_already_exists' ? strOrNull(rec(created.body).runId) : null;
    const runId = isErr(created.body) ? waiting : strOrNull(rec(rec(created.body).run).id);
    if (runId === null) {
      attempt.current = null;
      booking.current = false;
      setBusy(false);
      if (isErr(created.body) && created.body.error !== 'run_changed') setError(created.body);
      else setChanged(true);
      await read(period, input);
      return;
    }
    const posted = await client.call(POST_VERB, {
      workspaceId,
      runId,
      ...(input.description === null ? {} : { description: input.description }),
      idempotencyKey: keys.post,
    });
    if (isErr(posted.body)) {
      booking.current = false;
      setBusy(false);
      attempt.current = null;
      // An asset moved between the two calls: the new figures, not an error.
      if (posted.body.error === 'stale_draft') {
        setChanged(true);
        await read(period, input);
      } else setError(posted.body);
      return;
    }
    // Booked: the button stays shut until the page leaves this view.
    onBooked({ runId, period, amountRappen: preview.totalAmountRappen, input });
  }, [client, input, onBooked, period, preview, read, workspaceId]);

  const lines = useMemo(() => preview?.lines ?? [], [preview]);
  const monthsOf = (l: RunLine): string =>
    l.months <= 1 || l.fromPeriod === null
      ? periodLabel(l.fromPeriod ?? period ?? '')
      : t('assets.run.monthsFrom', { n: String(l.months), from: periodLabel(l.fromPeriod) });

  const span = (from: string, to: string): string => (from === to ? periodLabel(from) : t('assets.run.span', { from: periodLabel(from), to: periodLabel(to) }));
  // What was typed under the old name is gone from view as soon as this year has figures of its own.
  const typed = Object.keys(inputArgs(input)).length > 0;
  const yearNotes = (preview?.yearNotes ?? []).filter((note) => note.code !== 'input_under_old_name' || !typed);
  const yearWords = (note: RunPreview['yearNotes'][number]): string => {
    const numberOf = (id: string): string => byId.get(id)?.number ?? '';
    if (note.code === 'earlier_year_in_year') {
      return [
        ...(note.months.length === 0 ? [] : [t('assets.run.earlierYear', { period: note.period, months: span(note.months[0] ?? '', note.months.at(-1) ?? ''), amount: money(note.amountRappen) })]),
        ...(note.unitsAssets.length === 0 ? [] : [t('assets.run.earlierYearUnits', { period: note.period, assets: note.unitsAssets.join(', ') })]),
      ].join(' ');
    }
    const old = note.input;
    const said = [
      ...Object.entries(old.unitsByAsset).map(([id, n]) => `${numberOf(id)} ${n} ${byId.get(id)?.unitName ?? t('assets.run.units')}`),
      ...(old.excludeAssetIds.length === 0 ? [] : [`${t('assets.run.notIncluded')} ${old.excludeAssetIds.map(numberOf).filter((n) => n !== '').join(', ')}`]),
      ...categories.filter((c) => c.id === old.categoryId).map((c) => `${t('assets.depreciationRun.category')} ${c.name}`),
      ...costCenters.filter((c) => c.value === old.costCenterId).map((c) => `${t('assets.depreciationRun.costCenter')} ${c.label}`),
      ...(old.description === null ? [] : [`${t('assets.run.text')} «${old.description}»`]),
      ...(old.postingGranularity === null ? [] : [`${t('assets.run.bookPer')} ${t(`assets.depreciationRun.granularityOf.${old.postingGranularity}`)}`]),
    ];
    // Everything typed there was taken back again: nothing to say.
    return said.length === 0 ? '' : t('assets.run.oldName', { period: note.period, said: said.join('; ') });
  };

  const usualMonths = period === null ? 1 : RUN_MONTHS[frequencyOfPeriod(period)];
  // The run's own months stand above it, so a row says only what differs: other months, or a month it catches up (which
  // can be as many as the run's own where the asset's life ends). Units are typed for the whole run, not per month.
  const saysMonths = (l: RunLine): boolean => preview?.gapMonths.has(l.assetId) === true || (l.months !== usualMonths && l.unitsProduced === null);
  // A single month is listed when it is not the run's own: December in the run of January.
  const listedMonths = (l: RunLine): RunLine['monthAmounts'] => (l.monthAmounts.length > 1 || saysMonths(l) ? l.monthAmounts : []);

  // The pick says a cost centre by its name: the preview's answer by cost centre carries it.
  const nameOfCenter = (id: string | null): string => (id === null ? t('assets.cc.none') : ((preview?.byCostCenter ?? []).find((c) => c.costCenterId === id)?.name ?? costCenters.find((c) => c.value === id)?.label ?? id));
  // Which cost centres the run charges for an asset, read from the preview's own answer by cost centre.
  const centersOf = new Map<string, { label: string; name: string; amountRappen: number }[]>();
  for (const c of preview?.byCostCenter ?? []) {
    for (const l of c.lines) centersOf.set(l.assetId, [...(centersOf.get(l.assetId) ?? []), { label: c.label ?? t('assets.cc.none'), name: c.name ?? t('assets.cc.none'), amountRappen: l.amountRappen }]);
  }
  // The column stands where the company divides an asset over cost centres.
  const divided = (preview?.lines ?? []).some((l) => l.costCenterParts !== undefined);

  const head: HeaderColumn<RunLine>[] = [
    { key: 'number', label: t('assets.register.col.number'), kind: 'text', value: (l) => l.assetNumber },
    { key: 'name', label: t('assets.register.col.name'), kind: 'text', value: (l) => l.assetName },
    { key: 'category', label: t('assets.register.col.category'), kind: 'category', value: (l) => [categoryOf(l.assetId), codeOf(l.assetId)] },
    ...(divided ? [{ key: 'cc', label: t('assets.depreciationRun.costCenter'), kind: 'category' as const, value: (l: RunLine) => (centersOf.get(l.assetId) ?? []).map((c) => c.name) }] : []),
    { key: 'nbv', label: t('assets.run.col.nbvToday'), kind: 'amount', value: (l) => ({ minor: l.nbvBeforeRappen, currency: 'CHF' }), align: 'end' },
    { key: 'amount', label: t('assets.run.col.amount'), kind: 'amount', value: (l) => ({ minor: l.amountRappen, currency: 'CHF' }), align: 'end' },
    { key: 'after', label: t('assets.run.col.nbvAfter'), kind: 'amount', value: (l) => ({ minor: l.nbvAfterRappen, currency: 'CHF' }), align: 'end' },
  ];
  // A filter only narrows what is read: the button and the total stay those of the whole run.
  const runColumns = useColumnChoice({ id: 'assets.run', name: t('assets.run.title'), columns: head, rowNames: ['name'], off: phone, listed: preview !== null && lines.length > 0 });
  const { rows: shownLines, view } = useHeaderFilter(lines, runColumns.of(head), { id: `assets.run.${workspaceId}`, clears: runColumns.has });

  const drag = (assetId: string, from: 'in' | 'out') =>
    canPost && !phone
      ? {
          draggable: true,
          onDragStart: (e: DragEvent) => {
            e.dataTransfer.setData(DRAG_TYPE, assetId);
            e.dataTransfer.effectAllowed = 'move';
            setDragging(from);
          },
          onDragEnd: () => setDragging(null),
        }
      : {};
  const drop = (from: 'in' | 'out', act: (assetId: string) => void) => ({
    onDragOver: (e: DragEvent) => {
      if (dragging === from) e.preventDefault();
    },
    onDrop: (e: DragEvent) => {
      if (dragging !== from) return;
      e.preventDefault();
      setDragging(null);
      act(e.dataTransfer.getData(DRAG_TYPE));
    },
  });

  const monthsMark = (line: RunLine): ReactNode => {
    const gap = preview?.gapMonths.get(line.assetId);
    return (
      <span className="fa-run-months" title={monthsOf(line)}>
        {gap !== undefined && <WaitMark words={t('assets.run.catchUp', { months: gap.map(periodLabel).join(', ') })} />}
        {line.months === 1 ? monthsOf(line) : t('assets.run.monthsMany', { n: String(line.months) })}
      </span>
    );
  };

  const all: Record<string, DataTableColumn<RunLine>> = {
    number: { key: 'number', header: t('assets.register.col.number'), rowHeader: true, render: (l) => <span className="fa-code">{l.assetNumber}</span> },
    name: {
      key: 'name',
      header: t('assets.register.col.name'),
      fill: '8rem',
      render: (l) => (
        <span className="fa-run-name">
          <span className="fa-lead fa-run-drag" title={l.assetName} {...drag(l.assetId, 'in')}>
            {l.assetName}
          </span>
          {saysMonths(l) && monthsMark(l)}
        </span>
      ),
    },
    category: { key: 'category', header: t('assets.register.col.category'), render: (l) => <span className="fa-place" title={`${codeOf(l.assetId)} ${categoryOf(l.assetId)}`}>{categoryOf(l.assetId)}</span> },
    nbv: { key: 'nbv', header: t('assets.run.col.nbvToday'), numeric: true, render: (l) => figure(l.nbvBeforeRappen) },
    amount: { key: 'amount', header: t('assets.run.col.amount'), numeric: true, render: (l) => figure(l.amountRappen) },
    after: { key: 'after', header: t('assets.run.col.nbvAfter'), numeric: true, render: (l) => figure(l.nbvAfterRappen) },
    // The cost centres this run charges for the asset, as the preview answers them: the largest, and how many more.
    cc: {
      key: 'cc',
      header: t('assets.depreciationRun.costCenter'),
      render: (l) => {
        // As picked: every cost centre by its name, in the order of the cost centres; what has no room is on hover.
        const words = (centersOf.get(l.assetId) ?? []).map((c) => c.name).join(' · ');
        if (words === '') return '';
        return <span className="fa-place fa-place--cc" title={words}>{words}</span>;
      },
    },
    act: {
      key: 'act',
      header: t('assets.run.leaveOut'),
      headerHidden: true,
      render: (l) => (
        <IconButton icon="remove" name={t('assets.run.leaveOut')} context={`${l.assetNumber} ${l.assetName}`} small onClick={() => leaveOut(l.assetId)} disabled={!canPost || busy} />
      ),
    },
  };
  // A phone leaves an asset out from its opened row: a second line per asset would double the list.
  const shown = phone ? ['name', 'amount'] : ['number', 'name', 'category', ...(divided ? ['cc'] : []), 'nbv', 'amount', 'after', 'act'];

  // What the figures of one line are made of: each month where there are several, then the two accounts it books on.
  const detail = (l: RunLine): ReactNode => (
    <div className="fa-run-detail">
      {phone && (
        <dl className="fa-run-facts">
          <div className="fa-run-fact">
            <dt>{t('assets.register.col.number')}</dt>
            <dd className="fa-code">{l.assetNumber}</dd>
          </div>
          <div className="fa-run-fact">
            <dt>{t('assets.register.col.category')}</dt>
            <dd>{categoryOf(l.assetId)}</dd>
          </div>
          <div className="fa-run-fact">
            <dt>{t('assets.run.col.nbvToday')}</dt>
            <dd className="fa-num t-money">{figure(l.nbvBeforeRappen)}</dd>
          </div>
          <div className="fa-run-fact">
            <dt>{t('assets.depreciationRun.col.nbvAfter')}</dt>
            <dd className="fa-num t-money">{figure(l.nbvAfterRappen)}</dd>
          </div>
        </dl>
      )}
      {(listedMonths(l).length > 0 || l.unitsProduced !== null) && <dl className="fa-run-facts" aria-label={t('assets.run.perMonth')}>
        {listedMonths(l).map((m) => (
          <div key={m.period} className="fa-run-fact">
            <dt>{periodLabel(m.period)}</dt>
            <dd className="fa-num t-money">{figure(m.amountRappen)}</dd>
          </div>
        ))}
        {l.unitsProduced !== null && (
          <div className="fa-run-fact">
            <dt>{t('assets.depreciationRun.col.units')}</dt>
            <dd className="fa-num">{[String(l.unitsProduced), byId.get(l.assetId)?.unitName ?? ''].join(' ').trim()}</dd>
          </div>
        )}
      </dl>}
      {l.costCenterParts !== undefined && (
        <div className="fa-run-parts-block">
        <PartsTable
          label={t('assets.run.costCenters')}
          heads={[t('assets.depreciationRun.costCenter'), `${t('assets.run.amount')} CHF`]}
          rows={l.costCenterParts.map((p) => ({ key: p.costCenterId ?? 'none', name: nameOfCenter(p.costCenterId), amount: figure(p.amountRappen) }))}
          sum={{ name: t('assets.run.assetSum', { number: l.assetNumber }), amount: figure(l.amountRappen) }}
        />
        {l.months === 1 && (
        <RunPartsNote
          workspaceId={workspaceId}
          assetId={l.assetId}
          period={l.monthAmounts[0]?.period ?? ''}
          own={byId.get(l.assetId)?.costCenterId ?? null}
          start={byId.get(l.assetId)?.depreciationStartDate ?? byId.get(l.assetId)?.acquisitionDate ?? null}
          nameOf={nameOfCenter}
        />
        )}
        </div>
      )}
      <dl className="fa-run-facts fa-run-accounts" aria-label={t('assets.run.accounts')}>
        <div className="fa-run-fact">
          <dt>{t('assets.acquisition.debit')}</dt>
          <dd>{accountOf(l.glDeprExpenseAccountId)}</dd>
        </div>
        <div className="fa-run-fact">
          <dt>{t('assets.acquisition.credit')}</dt>
          <dd>{accountOf(l.glAccumDeprAccountId)}</dd>
        </div>
      </dl>
      <Link className="fa-ref" to={`/assets?asset=${encodeURIComponent(l.assetId)}`}>
        {t('assets.run.openAsset')}
      </Link>
      {l.isFinal && <p className="fa-hint">{t('assets.run.final')}</p>}
      {phone && (
        <button type="button" className="btn btn--secondary btn--sm" onClick={() => leaveOut(l.assetId)} disabled={!canPost || busy}>
          {t('assets.run.leaveOut')}
        </button>
      )}
    </div>
  );

  // An asset that waits for its units stands above the list with the field, so it is not listed a second time below.
  const notIncluded = (preview?.notIncluded ?? []).filter((s) => s.reason !== NEEDS_UNITS);
  const needUnits = [
    ...(preview?.notIncluded ?? []).filter((s) => s.reason === NEEDS_UNITS).map((s) => ({ assetId: s.assetId, assetNumber: s.assetNumber, missing: true })),
    ...lines.filter((l) => l.unitsProduced !== null).map((l) => ({ assetId: l.assetId, assetNumber: l.assetNumber, missing: false })),
  ].sort((a, b) => (a.assetNumber < b.assetNumber ? -1 : 1));

  const outColumns: DataTableColumn<NotIncluded>[] = [
    { key: 'number', header: t('assets.register.col.number'), rowHeader: true, render: (s) => <span className="fa-code">{s.assetNumber}</span> },
    {
      key: 'name',
      header: t('assets.register.col.name'),
      fill: phone ? '8rem' : '12rem',
      render: (s) => (
        <span className="fa-lead" title={byId.get(s.assetId)?.name} {...(s.reason === LEFT_OUT ? drag(s.assetId, 'out') : {})}>
          {byId.get(s.assetId)?.name ?? ''}
        </span>
      ),
    },
    // The reason key is assembled from engine data: an untranslated one is loud in dev, never a dot-path on screen.
    { key: 'reason', header: t('assets.depreciationRun.col.reason'), render: (s) => tStrict(`assets.depreciationRun.skipped.reason.${s.reason}`) },
    {
      key: 'act',
      header: t('assets.run.takeBack'),
      headerHidden: true,
      render: (s) =>
        s.reason === LEFT_OUT ? (
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => takeBack(s.assetId)} disabled={!canPost || busy} aria-label={t('assets.run.takeBackFor', { asset: s.assetNumber })}>
            {t('assets.run.takeBack')}
          </button>
        ) : null,
    },
  ];
  const outHead: HeaderColumn<NotIncluded>[] = [
    { key: 'number', label: t('assets.register.col.number'), kind: 'text', value: (s) => s.assetNumber },
    { key: 'name', label: t('assets.register.col.name'), kind: 'text', value: (s) => byId.get(s.assetId)?.name ?? '' },
    { key: 'reason', label: t('assets.depreciationRun.col.reason'), kind: 'category', value: (s) => tStrict(`assets.depreciationRun.skipped.reason.${s.reason}`) },
  ];
  const outColumnsChosen = useColumnChoice({ id: 'assets.run.out', name: t('assets.run.notIncluded'), columns: outHead, rowNames: ['name', 'reason'], off: phone, listed: outOpen && notIncluded.length > 0 });
  const { rows: shownOut, view: outView } = useHeaderFilter(notIncluded, outColumnsChosen.of(outHead), { id: `assets.run.out.${workspaceId}`, clears: outColumnsChosen.has });

  const frequency = period === null ? 'month' : frequencyOfPeriod(period);
  const options = useMemo(() => {
    const periods = runPeriods(frequency, bookThisYear(), yearStart ?? '01-01');
    if (period !== null && !periods.includes(period)) periods.unshift(period);
    return periods.map((p) => ({ value: p, label: periodLabel(p) }));
  }, [frequency, period, periodLabel, yearStart]);
  const textDefault = preview?.defaultText ?? '';
  const chosen = [input.categoryId, input.costCenterId, input.description, input.postingGranularity].filter((v) => v !== null).length;
  const nothing = preview !== null && lines.length === 0;
  const blockedWords = !canPost
    ? t('assets.run.noRight')
    : preview?.blocked === 'period_gap'
      ? t('assets.run.blocked.gap')
      : preview?.blocked !== null && preview?.blocked !== undefined
        ? t('assets.run.blocked.locked', { period: periodLabel(preview.period) })
        : null;

  const bookButton =
    preview === null || nothing ? null : blockedWords !== null ? (
      <span className="fa-run-blocked">
        <LockGlyph size={16} />
        <span>{blockedWords}</span>
        {canPost && preview.blocked !== 'period_gap' && (
          <Link className="fa-ref" to="/periods">
            {t('assets.run.toClosing')}
          </Link>
        )}
      </span>
    ) : (
      <button type="button" className="btn btn--accent" data-money-commit="asset_depreciation_run_post" onClick={() => void book()} disabled={busy || reading}>
        {t('assets.run.book', { amount: money(preview.totalAmountRappen) })}
      </button>
    );

  return (
    <section className="fa-run fa-card" aria-label={t('assets.run.open')}>
      <div className="fa-run-bar">
        <span className="fa-run-period">
          <h2 className="fa-run-title">{t('assets.run.title')}</h2>
          <Select value={period ?? ''} onChange={onPeriod} options={options} ariaLabel={t('assets.run.until')} disabled={busy} fitLongest />
          {yearNotes
            .map((note) => ({ key: note.code + note.period, words: yearWords(note) }))
            .filter(({ words }) => words !== '')
            .map(({ key, words }) => (
              <WaitMark key={key} words={words} />
            ))}
          {/* Beside the period, not in a band above the list: the rows stay where they are while several are left out. */}
          {undo !== null && (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              title={undo.words}
              onClick={() => {
                take(undo.before);
                setUndo(null);
              }}
            >
              {t('assets.run.undo')}
            </button>
          )}
          <span role="status" className="visually-hidden">
            {undo?.words ?? ''}
          </span>
        </span>
        <span className="fa-run-acts">
          {costCenters.length > 0 && (
            <Segmented<'asset' | 'cost_center'>
              label={t('assets.run.grouping')}
              value={byCenter ? 'cost_center' : 'asset'}
              onChange={(g) => void setGrouping(g)}
              options={[
                { value: 'asset', label: t('assets.run.groupingOf.asset') },
                { value: 'cost_center', label: t('assets.run.groupingOf.cost_center') },
              ]}
            />
          )}
          <button type="button" className="btn btn--ghost" aria-expanded={optionsOpen} onClick={() => setOptionsOpen((o) => !o)}>
            {chosen === 0 ? t('assets.run.options') : `${t('assets.run.options')} ${chosen}`}
          </button>
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            {t('assets.run.close')}
          </button>
          {bookButton}
        </span>
      </div>

      {optionsOpen && (
        <section className="fa-filters fa-run-controls" aria-label={t('assets.run.options')}>
          <div className="form-row fa-run-choice">
            <span aria-hidden="true">{t('assets.depreciationRun.frequency')}</span>
            <Segmented
              label={t('assets.depreciationRun.frequency')}
              value={frequency}
              onChange={(f) => period !== null && yearStart !== null && onPeriod(switchedTo(f, period, yearStart))}
              options={frequenciesOf(yearStart ?? '01-01').map((f) => ({ value: f, label: t(`assets.depreciationRun.frequencyOf.${f}`) }))}
            />
          </div>
          <Field label={t('assets.depreciationRun.category')} id="fa-run-cat" size="amount">
            <Select
              id="fa-run-cat"
              value={input.categoryId ?? ''}
              onChange={(v) => take({ ...input, categoryId: v === '' ? null : v })}
              options={[{ value: '', label: t('assets.depreciationRun.allCategories') }, ...categories.map((c) => ({ value: c.id, label: `${c.code} ${c.name}` }))]}
              ariaLabel={t('assets.depreciationRun.category')}
              disabled={!canPost}
            />
          </Field>
          <Field label={t('assets.depreciationRun.costCenter')} id="fa-run-cc" size="amount">
            <Select
              id="fa-run-cc"
              value={input.costCenterId ?? ''}
              onChange={(v) => take({ ...input, costCenterId: v === '' ? null : v })}
              options={[{ value: '', label: t('assets.depreciationRun.allCostCenters') }, ...costCenters]}
              ariaLabel={t('assets.depreciationRun.costCenter')}
              disabled={!canPost}
            />
          </Field>
          <div className="form-row fa-run-choice">
            <span aria-hidden="true">{t('assets.run.bookPer')}</span>
            <Segmented<'detailed' | 'summarised'>
              label={t('assets.run.bookPer')}
              value={(input.postingGranularity ?? preview?.postingGranularity) === 'summarised' ? 'summarised' : 'detailed'}
              onChange={(g) => take({ ...input, postingGranularity: g })}
              disabled={!canPost}
              options={[
                { value: 'detailed', label: t('assets.depreciationRun.granularityOf.detailed') },
                { value: 'summarised', label: t('assets.depreciationRun.granularityOf.summarised') },
              ]}
            />
          </div>
          <Field label={t('assets.run.text')} id="fa-run-text">
            <LeaveField
              key={`${period ?? ''} ${input.description ?? textDefault}`}
              id="fa-run-text"
              value={input.description ?? textDefault}
              maxLength={500}
              disabled={!canPost}
              onLeave={(v) => take({ ...input, description: v.trim() === '' || v.trim() === textDefault ? null : v.trim() })}
            />
          </Field>
        </section>
      )}

      {error !== null && <ErrorBanner error={error} onRetry={() => period !== null && void read(period, input)} />}
      {changed && <ActionFeedback tone="warn" message={t('assets.run.changed')} />}

      {needUnits.length > 0 && period !== null && (
        <section className="fa-run-units" aria-label={t('assets.run.units')}>
          <h2 className="fa-drawer-subtitle">{t(needUnits.some((n) => n.missing) ? 'assets.run.unitsNeeded' : 'assets.run.units')}</h2>
          {needUnits.map((n) => {
            const name = byId.get(n.assetId)?.name ?? '';
            const unit = byId.get(n.assetId)?.unitName ?? null;
            const open = preview?.openMonths.get(n.assetId);
            return (
              <div key={n.assetId} className="fa-run-unit">
                {n.missing && <WaitMark words={t('assets.run.unitsMissing')} />}
                {open !== undefined && <WaitMark words={t('assets.run.unitsOpen', { months: span(open[0], open[1]) })} />}
                <label htmlFor={`fa-units-${n.assetId}`}>
                  <span className="fa-code">{n.assetNumber}</span> <span className="fa-lead">{name}</span>
                  {unit !== null && <span className="visually-hidden"> {unit}</span>}
                </label>
                <LeaveField
                  key={String(input.unitsByAsset[n.assetId] ?? '')}
                  id={`fa-units-${n.assetId}`}
                  value={String(input.unitsByAsset[n.assetId] ?? '')}
                  numeric
                  disabled={!canPost}
                  refuse={(v) => (v.trim() === '' || (/^\d+$/.test(v.trim()) && Number.isSafeInteger(Number(v.trim()))) ? null : t('assets.run.unitsWhole'))}
                  onLeave={(v) => {
                    const units = { ...input.unitsByAsset };
                    if (v.trim() === '') delete units[n.assetId];
                    else units[n.assetId] = Number(v.trim());
                    take({ ...input, unitsByAsset: units });
                  }}
                />
                {unit !== null && <span aria-hidden="true">{unit}</span>}
              </div>
            );
          })}
        </section>
      )}

      <div className="fa-run-list" data-by-center={byCenter ? '' : undefined} data-divided={divided && !byCenter ? '' : undefined} data-drop={dragging === 'out' ? '' : undefined} {...drop('out', takeBack)}>
        {preview === null ? (
          error === null && <Skeleton rows={6} />
        ) : nothing ? (
          // An asset that waits for its units is still to be written off, and says so above.
          !needUnits.some((u) => u.missing) && <p className="fa-mute">{t('assets.run.nothing', { period: periodLabel(preview.period) })}</p>
        ) : byCenter ? (
          <DataTable<RunCenter>
            columns={[
              { key: 'center', header: t('assets.depreciationRun.costCenter'), fill: true, render: (c) => c.name ?? t('assets.cc.none') },
              { key: 'assets', header: t('assets.run.assets'), numeric: true, render: (c) => String(c.assets) },
              { key: 'amount', header: t('assets.run.amount'), unit: 'CHF', numeric: true, render: (c) => figure(c.amountRappen) },
            ]}
            rows={preview.byCostCenter}
            rowKey={(c) => c.costCenterId ?? 'none'}
            caption={t('assets.run.title')}
            expand={{
              label: (c) => c.name ?? t('assets.cc.none'),
              render: (c) => (
                <CenterAssets
                  label={c.name ?? t('assets.cc.none')}
                  heads={[t('assets.cc.key.number'), t('assets.cc.key.asset'), `${t('assets.run.amount')} CHF`]}
                  rows={c.lines.map((l) => {
                    const line = preview.lines.find((x) => x.assetId === l.assetId);
                    return { key: l.assetId, number: line?.assetNumber ?? '', name: line?.assetName ?? '', amount: figure(l.amountRappen) };
                  })}
                />
              ),
            }}
            footer={[
              { key: 'center', content: t('assets.run.sum') },
              { key: 'amount', content: figure(preview.totalAmountRappen) },
            ]}
          />
        ) : (
          <DataTable
            tableId="assets.run"
            columns={runColumns.of(shown.map((k) => all[k]).filter((c): c is DataTableColumn<RunLine> => c !== undefined))}
            rows={shownLines}
            rowKey={(l) => l.assetId}
            caption={t('assets.run.title')}
            headerFilter={view}
            {...(view.activeCount > 0 ? { emptyState: <HeaderFilterEmpty view={view} /> } : {})}
            expand={{ render: detail, label: (l) => t('assets.register.rowOpen', { number: l.assetNumber, name: l.assetName }), name: (l) => `${l.assetNumber} ${l.assetName}` }}
            {...(divided && view.activeCount === 0
              ? {
                  footer: [
                    { key: 'name', content: t('assets.run.sum') },
                    { key: 'amount', content: figure(preview.totalAmountRappen) },
                  ],
                }
              : {})}
            // The button says the sum. A row says it only where no button does, or where a filter makes it look like less.
            {...(view.activeCount > 0 || blockedWords !== null
              ? {
                  footer: runColumns.foot([
                    { key: shown[0] ?? 'number', content: <strong>{t(view.activeCount > 0 ? 'assets.run.totalWhole' : 'assets.depreciationRun.total')}</strong> },
                    { key: 'amount', content: <strong>{figure(preview.totalAmountRappen)}</strong> },
                  ]),
                }
              : {})}
          />
        )}
      </div>

      {notIncluded.length > 0 && (
        <section className="fa-run-out" data-drop={dragging === 'in' ? '' : undefined} {...drop('in', leaveOut)} aria-label={t('assets.run.notIncluded')}>
          <button type="button" className="btn btn--ghost btn--sm fa-run-fold" aria-expanded={outOpen} onClick={() => setOutOpen((o) => !o)}>
            <ChevronRightGlyph size={14} className={outOpen ? 'fa-run-chevron fa-run-chevron--open' : 'fa-run-chevron'} />
            {t('assets.run.notIncluded')} {notIncluded.length}
          </button>
          {outOpen && (
            <DataTable
              tableId="assets.run.out"
              columns={outColumnsChosen.of(outColumns)}
              rows={shownOut}
              rowKey={(s) => s.assetId}
              caption={t('assets.run.notIncluded')}
              headerFilter={outView}
              {...(outView.activeCount > 0 ? { emptyState: <HeaderFilterEmpty view={outView} /> } : {})}
            />
          )}
        </section>
      )}
    </section>
  );
}

/**
 * How the month of a divided line was divided (26.12.2026): the days of each set when the shares changed inside the
 * month, or that the whole month went by its last day. Percents only; the amounts above are the book's.
 */
/** What an asset's amount charges each cost centre, as picked: a small table, the amounts under the amounts of the rows. */
function PartsTable({ label, heads, rows, sum }: { label: string; heads: [string, string]; rows: { key: string; name: string; amount: string }[]; sum: { name: string; amount: string } }) {
  const edge = useColumnEdge('amount');
  return (
    <table ref={edge.ref} className="fa-run-sub fa-run-sub--parts" aria-label={label} style={edge.width === null ? undefined : { width: edge.width }}>
      <thead>
        <tr>
          <th scope="col">{heads[0]}</th>
          <th scope="col" className="fa-num">{heads[1]}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.key}>
            <td>{r.name}</td>
            <td className="fa-num t-money">{r.amount}</td>
          </tr>
        ))}
        <tr className="fa-run-sub-sum">
          <td>{sum.name}</td>
          <td className="fa-num t-money">{sum.amount}</td>
        </tr>
      </tbody>
    </table>
  );
}

/** The assets of one cost centre in the run, as picked: a small table whose amounts end under the amounts of the rows. */
function CenterAssets({ label, heads, rows }: { label: string; heads: [string, string, string]; rows: { key: string; number: string; name: string; amount: string }[] }) {
  const edge = useColumnEdge('amount');
  return (
    <table ref={edge.ref} className="fa-run-sub" aria-label={label} style={edge.width === null ? undefined : { width: edge.width }}>
      <thead>
        <tr>
          <th scope="col">{heads[0]}</th>
          <th scope="col">{heads[1]}</th>
          <th scope="col" className="fa-num">{heads[2]}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.key}>
            <td className="fa-code">{r.number}</td>
            <td>{r.name}</td>
            <td className="fa-num t-money">{r.amount}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function RunPartsNote({ workspaceId, assetId, period, own, start, nameOf }: { workspaceId: string; assetId: string; period: string; own: string | null; start: string | null; nameOf: (id: string | null) => string }) {
  const t = useT();
  const client = useClient();
  const [answer, setAnswer] = useState<SharesAnswer | null>(null);
  useEffect(() => {
    let live = true;
    void client.call('asset_cost_center_shares_list', { workspaceId, assetId }).then(({ body }) => {
      if (live && !isErr(body)) setAnswer(parseShares(body));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, assetId]);
  if (answer === null || !/^\d{4}-\d{2}$/.test(period)) return null;
  const month = period.slice(5);
  const firstDay = start !== null && start.slice(0, 7) === period ? Number(start.slice(8)) : 1;
  const two = (d: number) => String(d).padStart(2, '0');
  if (answer.monthRule === 'month_end') {
    const changes = counting(answer.sets).some((s) => s.validFrom.slice(0, 7) === period && Number(s.validFrom.slice(8)) > firstDay);
    return changes ? <p className="fa-hint fa-run-parts-note">{t('assets.run.wholeMonth', { day: `${two(daysIn(period))}.${month}.` })}</p> : null;
  }
  // The one cost centre as the book reads it (its own, else its category's), where the answer says it.
  const stretches = stretchesOf(answer.sets, period, answer.own === undefined ? own : answer.own, 'by_days', firstDay);
  if (stretches.length < 2) return null;
  return (
    <p className="fa-hint fa-run-parts-note">
      {stretches.map((s) => t('assets.run.stretch', { from: `${two(s.fromDay)}.`, to: `${two(s.toDay)}.${month}.`, shares: sharesText(s.shares, nameOf) })).join(' / ')}
    </p>
  );
}

/**
 * A field that is stored when it is left (D315). Enter leaves it, Escape brings back what is stored. A value that is
 * not valid stays in the field with its reason, and what was stored before stays stored.
 */
function LeaveField({
  id,
  value,
  onLeave,
  refuse,
  numeric = false,
  maxLength,
  disabled = false,
}: {
  id: string;
  value: string;
  onLeave: (value: string) => void;
  refuse?: (value: string) => string | null;
  numeric?: boolean;
  maxLength?: number;
  disabled?: boolean;
}) {
  const [typed, setTyped] = useState(value);
  const [why, setWhy] = useState<string | null>(null);
  const leave = () => {
    const reason = refuse?.(typed) ?? null;
    setWhy(reason);
    if (reason === null && typed !== value) onLeave(typed);
  };
  return (
    <span className="fa-leave-field">
      <input
        id={id}
        className="field"
        type="text"
        value={typed}
        disabled={disabled}
        {...(numeric ? { inputMode: 'numeric' as const, 'data-numeric': '' } : {})}
        {...(maxLength === undefined ? {} : { maxLength })}
        aria-invalid={why !== null}
        aria-describedby={why === null ? undefined : `${id}-why`}
        onChange={(e) => setTyped(e.target.value)}
        onBlur={leave}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') {
            setTyped(value);
            setWhy(null);
          }
        }}
      />
      {why !== null && (
        <span id={`${id}-why`} role="alert" className="fa-loss">
          {why}
        </span>
      )}
    </span>
  );
}
