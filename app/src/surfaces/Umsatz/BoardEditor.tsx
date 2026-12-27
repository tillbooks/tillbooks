/**
 * turnover-2, THE EDITOR OF A CHART: what it shows and how it looks, beside the chart it changes. Every choice is stored
 * at once and drawn at once; there is no save button (D315). It offers what the engine takes for this chart and nothing
 * else (`turnoverSpec.ts`), so no choice is ever refused.
 */
import { VOCABULARY } from '../../components/icons';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';

import { useI18n } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { DateField } from '../../components/DateField';
import { IconButton } from '../../components/IconButton';
import { MultiSelect, Select } from '../../components/Select';
import { Segmented, type SegmentedOption } from '../../components/Segmented';
import { Tabs } from '../../components/Tabs';
import { Tooltip } from '../../components/Tooltip';
import { CHART_TYPE_GLYPHS, type ChartTypeName } from '../../components/icons/chartTypes';
import { INSIGHT_PALETTES } from '../../../../src/core/customization/prefDefs/insights.js';
import { alsoOf, comparesOf, dimensionsOf, groupingsOf, splitsOf, TURNOVER_MAX_DAYS, TURNOVER_MEASURE_DEFS, TURNOVER_PERIODS } from '../../../../src/core/settlement/turnoverSpec.js';
import { Pop } from './Pop';
import { draftedName, hasHeight, isFixed, isTime, measureLabel, measureShort, nameOf, namedWidth, refOf, widthName, WIDTHS, type BoardChart, type ChartData, type TurnoverDimension, type TurnoverMeasure, type Window } from './boardModel';

const WIDTH = 396;

export interface EditorProps {
  workspaceId: string;
  chart: BoardChart;
  data: ChartData | null;
  window: Window;
  phone: boolean;
  /** Where the chart stands and how many there are. */
  place: { at: number; of: number };
  /** Says whether the editor stands over the end of its own card, which then makes room. */
  onInside: (inside: boolean) => void;
  onChange: (changes: Record<string, unknown>) => void;
  onMove: (by: 1 | -1) => void;
  onRemove: () => void;
  onClose: () => void;
}

/** Beside the card where there is room (right, else left), else over the end of the card, below the sliders. */
function useBeside(chartId: string, phone: boolean, box: { current: HTMLDivElement | null }, onInside: (inside: boolean) => void): CSSProperties {
  const [at, setAt] = useState<CSSProperties>({ position: 'fixed', left: 0, top: 0, opacity: 0 });
  useLayoutEffect(() => {
    if (phone) {
      onInside(false);
      return undefined;
    }
    const place = () => {
      const button = document.querySelector<HTMLElement>(`[data-edit="${chartId}"]`);
      if (button === null) return;
      const card = button.closest<HTMLElement>('.umsatz-tile:not(.umsatz-strip)');
      const page = button.closest<HTMLElement>('.umsatz')?.getBoundingClientRect();
      const b = button.getBoundingClientRect();
      const height = box.current?.offsetHeight ?? 0;
      let left = Math.min(b.left, window.innerWidth - WIDTH - 12);
      let top = b.bottom + 6;
      let inside = false;
      if (card !== null) {
        const c = card.getBoundingClientRect();
        if (c.right + WIDTH + 20 <= window.innerWidth) [left, top] = [c.right + 8, c.top];
        else if (c.left - WIDTH - 20 >= (page?.left ?? 0) - 24) [left, top] = [c.left - WIDTH - 8, c.top];
        else {
          left = c.right - WIDTH - 16;
          inside = c.width > 900;
        }
      }
      onInside(inside);
      const next: CSSProperties = { position: 'fixed', left: Math.max(12, left), top: Math.max(8, Math.min(top, window.innerHeight - height - 8)), right: 'auto', bottom: 'auto', maxHeight: window.innerHeight - 16, opacity: 1, pointerEvents: 'auto' };
      setAt((was) => (was.left === next.left && was.top === next.top && was.maxHeight === next.maxHeight && was.opacity === 1 ? was : next));
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    // The editor's own height, and the card moving or growing under a change.
    const seen = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    if (box.current !== null) seen?.observe(box.current);
    const board = document.querySelector('.umsatz-board');
    if (board !== null) seen?.observe(board);
    const moved = typeof MutationObserver === 'undefined' || board === null ? null : new MutationObserver(place);
    if (board !== null) moved?.observe(board, { attributes: true, attributeFilter: ['style'], subtree: true });
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      seen?.disconnect();
      moved?.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chartId, phone]);
  return at;
}

const CloseGlyph = VOCABULARY.close.glyph;

function Row({ label, top = false, children }: { label: string; top?: boolean; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className={`umsatz-er${top ? ' umsatz-er--top' : ''}`}>
      <span id={id}>{label}</span>
      {children(id)}
    </div>
  );
}

/** Turnover has no outgoing side, the only thing these two change: each draws here like its twin, so the twin is offered. */
const TWIN: Readonly<Record<string, string>> = { blau: 'geldfluss', kontrast: 'tinte' };
const PALETTES = INSIGHT_PALETTES.filter((p) => TWIN[p] === undefined);

export function BoardEditor({ workspaceId, chart, data, window: page, phone, place, onInside, onChange, onMove, onRemove, onClose }: EditorProps) {
  const { t, locale } = useI18n();
  const client = useClient();
  const [tab, setTab] = useState<'data' | 'look'>('data');
  const anchor = useRef<Element | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const at = useBeside(chart.id, phone, box, onInside);
  const name = nameOf(chart, locale);
  const opener = () => document.querySelector<HTMLElement>(`[data-edit="${chart.id}"]`);
  const time = isTime(chart.groupBy);

  // The title is stored when the field is left, when the editor closes, or on Enter.
  const [title, setTitle] = useState(chart.title ?? '');
  const typed = useRef({ title, was: chart.title ?? '', onChange });
  typed.current = { title, was: chart.title ?? '', onChange };
  useEffect(() => setTitle(chart.title ?? ''), [chart.title]);
  const commit = () => {
    const { title: now, was, onChange: write } = typed.current;
    if (now.trim() !== was) write({ title: now.trim() === '' ? null : now.trim() });
  };
  useEffect(() => () => {
    const { title: now, was, onChange: write } = typed.current;
    if (now.trim() !== was) write({ title: now.trim() === '' ? null : now.trim() });
  }, []);

  // What «Nur» offers: the names in the chart's own period, whatever the filter says now.
  const [choices, setChoices] = useState<ChartData['choices']>(undefined);
  const dims = dimensionsOf(chart);
  const asked = JSON.stringify({ measure: chart.measure, also: chart.also, period: chart.period, from: chart.from, to: chart.to, only: chart.only, window: page });
  useEffect(() => {
    if (isFixed(chart) || dims.length === 0) return undefined;
    let live = true;
    void client.call('turnover_chart_data', { workspaceId, ...refOf(chart), from: page.from, to: page.to, choices: true }).then(({ body }) => {
      if (live && !isErr(body)) setChoices((body as unknown as ChartData).choices);
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, workspaceId, asked]);

  const word = (k: string, vars?: Record<string, string | number>) => t(`umsatz.board.${k}`, vars);
  const segments = <V extends string>(values: readonly V[], text: (v: V) => string): SegmentedOption<V>[] => values.map((v) => ({ value: v, label: text(v) }));

  const widths = phone ? null : (
    <Row label={word('edit_.width')}>
      {(id) => <Segmented labelledBy={id} value={String(namedWidth(chart.w))} options={segments(WIDTHS.map(String), (v) => word(`width.${widthName(Number(v))}`))} onChange={(v) => {
        const w = Number(v);
        // One figure on a wide card has room for its months; on a quarter it is one of the small ones again.
        const figure = chart.type === 'number' && !isFixed(chart);
        onChange({ w, ...(figure && w > 3 && chart.h === 1 ? { h: 2 } : figure && w === 3 ? { h: 1 } : {}) });
      }} />}
    </Row>
  );
  const heights = hasHeight(chart) ? <Row label={word('edit_.height')}>{(id) => <Segmented labelledBy={id} value={String(chart.h)} options={segments(['1', '2', '3'], (v) => word(`height.${v}`))} onChange={(v) => onChange({ h: Number(v) })} />}</Row> : null;
  const where = (
    <Row label={word('edit_.place')}>
      {() => (
        <span className="umsatz-er__acts">
          <IconButton quiet={false} icon="previous" small name={word('forward')} context={name} disabled={place.at === 0} onClick={() => onMove(-1)} />
          <IconButton quiet={false} icon="next" small name={word('back')} context={name} disabled={place.at >= place.of - 1} onClick={() => onMove(1)} />
        </span>
      )}
    </Row>
  );
  const off = phone ? (
    <button type="button" className="btn btn--secondary btn--sm umsatz-er__off" onClick={onRemove}>
      <CloseGlyph size={16} />
      {word('remove')}
    </button>
  ) : null;

  const body = (): ReactNode => {
    if (isFixed(chart)) return <div className="umsatz-edit__rows">{widths}{heights}{where}{off}</div>;
    const more = alsoOf(chart);
    const also = chart.also ?? [];
    const measures = [chart.measure, ...also];
    const groups = groupingsOf(chart).filter((g) => g !== 'quarter' || chart.groupBy === 'quarter' || (data !== null && data.period.from.slice(0, 7) < monthsBefore(data.period.to, 2)));
    const splits = splitsOf(chart);
    const compares = comparesOf(chart);
    const only = chart.only ?? {};
    const kept = dims.flatMap((d) => (only[d] ?? []).map((k) => `${d}|${k}`));
    const onlyGroups = dims.map((d) => {
      const names = new Map((choices?.[d] ?? []).map((c) => [c.key, c.label[locale]]));
      for (const c of data?.filters?.[d] ?? []) if (!names.has(c.key)) names.set(c.key, c.label[locale]);
      for (const k of only[d] ?? []) if (!names.has(k)) names.set(k, k);
      return { label: word(`by.${d}`), options: [...names].map(([k, label]) => ({ value: `${d}|${k}`, label })) };
    });
    const setOnly = (values: string[]) => {
      const next: Partial<Record<TurnoverDimension, string[]>> = {};
      for (const v of values) {
        const [d, ...k] = v.split('|');
        (next[d as TurnoverDimension] ??= []).push(k.join('|'));
      }
      onChange({ only: values.length === 0 ? null : next });
    };
    const rows =
      tab === 'data' ? (
        <>
          <Row label={word('edit_.shows')}>
            {(id) =>
              also.length > 0 ? (
                <span className="umsatz-chips-row" aria-labelledby={id}>
                  {measures.map((m) => (
                    <span key={m} className="umsatz-mchip">
                      {measureShort(m, locale)}
                      <IconButton
                        quiet={false}
                        icon="close"
                        small
                        name={word('dropMeasure', { name: measureShort(m, locale) })}
                        context=""
                        onClick={() => {
                          const [first, ...rest] = measures.filter((x) => x !== m) as [TurnoverMeasure, ...TurnoverMeasure[]];
                          onChange({ measure: first, also: rest.length === 0 ? null : rest });
                        }}
                      />
                    </span>
                  ))}
                  {more.length === 0 || also.length > 1 ? null : <AddMeasure options={more} label={word('addMeasure')} onAdd={(m) => onChange({ also: [...also, m] })} />}
                </span>
              ) : (
                <span className="umsatz-er__acts">
                  <Select ariaLabel={word('edit_.shows')} value={chart.measure} options={TURNOVER_MEASURE_DEFS.filter((d) => !d.fixed).map((d) => ({ value: d.measure, label: measureLabel(d.measure, locale) }))} onChange={(m) => onChange({ measure: m })} />
                  {more.length === 0 ? null : <AddMeasure options={more} label={word('addMeasure')} onAdd={(m) => onChange({ also: [m] })} />}
                </span>
              )
            }
          </Row>
          <Row label={word('edit_.by')} top>
            {(id) => (
              <Segmented
                className="umsatz-wrap"
                labelledBy={id}
                value={chart.groupBy}
                options={groups.map((g) => ({ value: g, label: word(`by.${g}`) }))}
                // A figure that becomes a chart needs the room of one.
                onChange={(g) => onChange({ groupBy: g, ...(g !== 'none' && chart.w < 6 ? { w: 6, h: 2 } : {}) })}
              />
            )}
          </Row>
          {splits.length > 1 ? (
            <Row label={word('edit_.split')}>
              {(id) => <Segmented labelledBy={id} value={chart.split} options={segments(splits, (s) => word(s === 'none' ? 'no' : `by.${s}`))} onChange={(s) => onChange({ split: s, ...(s !== 'none' && chart.type !== 'line' ? { type: 'stack' } : {}) })} />}
            </Row>
          ) : null}
          {dims.length === 0 ? null : (
            <Row label={word('edit_.only')}>
              {() => <MultiSelect ariaLabel={word('edit_.only')} values={kept} onChange={setOnly} groups={onlyGroups} placeholder={word('everything')} />}
            </Row>
          )}
          <Row label={word('edit_.period')}>
            {() => (
              <Select
                ariaLabel={word('edit_.period')}
                value={chart.period}
                options={TURNOVER_PERIODS.map((p) => ({ value: p, label: word(`periodOf.${p}`) }))}
                onChange={(p) => onChange(p === 'custom' ? { period: p, from: data?.period.from ?? page.from, to: data?.period.to ?? page.to } : { period: p, from: null, to: null })}
              />
            )}
          </Row>
          {chart.period === 'custom' ? <Row label="">{() => <RangeFields from={chart.from ?? page.from} to={chart.to ?? page.to} onChange={(w) => onChange({ ...w })} />}</Row> : null}
          {compares.length > 1 ? (
            <Row label={word('edit_.compare')}>
              {(id) => <Segmented labelledBy={id} value={chart.compare} options={segments(compares, (c) => (c === 'none' ? word('no') : t(`umsatz.figures.compareWord.${c}`)))} onChange={(c) => onChange({ compare: c })} />}
            </Row>
          ) : null}
        </>
      ) : (
        <>
          <Row label={word('edit_.title')}>
            {(id) => <input className="field" aria-labelledby={id} value={title} maxLength={80} placeholder={draftedName(chart, locale)} onChange={(e) => setTitle(e.target.value)} onBlur={commit} onKeyDown={(e) => (e.key === 'Enter' ? commit() : undefined)} />}
          </Row>
          {chart.groupBy !== 'none' && also.length === 0 ? (
            <Row label={word('edit_.lead')}>
              {(id) => (
                <button type="button" role="switch" className="settings-switch umsatz-switch" aria-checked={chart.lead} aria-labelledby={id} onClick={() => onChange({ lead: !chart.lead })}>
                  <span className="settings-switch-knob" aria-hidden="true" />
                </button>
              )}
            </Row>
          ) : null}
          {!time && chart.groupBy !== 'none' && chart.type !== 'donut' ? (
            <Row label={word('edit_.top')}>{(id) => <Segmented labelledBy={id} value={String(chart.top)} options={segments(['5', '10', '0'], (v) => (v === '0' ? word('all') : v))} onChange={(v) => onChange({ top: Number(v) })} />}</Row>
          ) : null}
          {chart.type === 'table' ? null : (
            <Row label={word('edit_.palette')}>
              {(id) => (
                <span className="umsatz-swatches" role="group" aria-labelledby={id}>
                  {PALETTES.map((p) => (
                    <Tooltip key={p} content={word(`palette.${p}`)}>
                      <button type="button" className="umsatz-swatch" aria-pressed={(TWIN[chart.palette] ?? chart.palette) === p} aria-label={word(`palette.${p}`)} onClick={() => onChange({ palette: p })}>
                        <span className={`insight-chart insight-chart--${p} umsatz-swatch__inks`} aria-hidden="true">
                          <i style={{ background: p === 'bunt' ? 'var(--ic-c0)' : 'var(--ic-in)' }} />
                          <i style={{ background: p === 'bunt' ? 'var(--ic-c1)' : 'var(--ic-prev)' }} />
                        </span>
                      </button>
                    </Tooltip>
                  ))}
                </span>
              )}
            </Row>
          )}
          {widths}
          {heights}
          {where}
        </>
      );
    const types = (data?.types ?? []).filter((x) => x !== 'number');
    return (
      <>
        {types.length < 2 ? null : (
          <Row label={word('edit_.type')}>
            {() => (
              <Segmented
                label={word('edit_.type')}
                value={chart.type as string}
                options={types.map((x) => {
                  const as = (x === 'bar' && !time ? 'rows' : x) as ChartTypeName;
                  const Glyph = CHART_TYPE_GLYPHS[as];
                  return { value: x, label: word(`type.${as}`), icon: <Glyph size={20} /> };
                })}
                onChange={(type) => onChange({ type })}
              />
            )}
          </Row>
        )}
        <Tabs
          label={word('editName', { name })}
          activeId={tab}
          onChange={(id) => {
            commit();
            setTab(id === 'look' ? 'look' : 'data');
          }}
          tabs={(['data', 'look'] as const).map((id) => ({ id, label: word(`tab.${id}`), panel: id === tab ? <div className="umsatz-edit__rows">{rows}{off}</div> : null }))}
        />
      </>
    );
  };

  return (
    <Pop anchorRef={anchor} cardRef={box} name={word('editName', { name })} title={name} phone={phone} className="umsatz-edit" style={at} opener={opener} onClose={onClose}>
      {body()}
    </Pop>
  );
}

/** The month `n` months before a day's own, as `2026-10`. */
function monthsBefore(day: string, n: number): string {
  const d = new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1 - n, 1));
  return d.toISOString().slice(0, 7);
}

/** The plus beside «Zeigt»: the values that can stand beside the one there. */
function AddMeasure({ options, label, onAdd }: { options: readonly TurnoverMeasure[]; label: string; onAdd: (m: TurnoverMeasure) => void }) {
  const { locale } = useI18n();
  const anchor = useRef<HTMLSpanElement | null>(null);
  const [open, setOpen] = useState(false);
  return (
    <span ref={anchor}>
      <IconButton icon="add" small name={label} context="" aria-expanded={open} onClick={() => setOpen(!open)} />
      {open ? (
        <Pop anchorRef={anchor} name={label} phone={false} align="end" opener={() => anchor.current?.querySelector('button') ?? null} onClose={() => setOpen(false)}>
          {options.map((m) => (
            <button
              key={m}
              type="button"
              className="umsatz-option"
              onClick={() => {
                setOpen(false);
                onAdd(m);
              }}
            >
              {measureLabel(m, locale)}
            </button>
          ))}
        </Pop>
      ) : null}
    </span>
  );
}

/** A window by its two days, stored once both stand and the second is not before the first. */
export function RangeFields({ from, to, onChange }: Window & { onChange: (window: Window) => void }) {
  const { t } = useI18n();
  const id = useId();
  const [draft, setDraft] = useState<{ from: string | null; to: string | null }>({ from, to });
  useEffect(() => setDraft({ from, to }), [from, to]);
  const problem = useMemo(() => {
    if (draft.from === null || draft.to === null) return null;
    if (draft.to < draft.from) return 'rangeOrder';
    return (Date.parse(draft.to) - Date.parse(draft.from)) / 86_400_000 >= TURNOVER_MAX_DAYS ? 'rangeLong' : null;
  }, [draft]);
  const set = (next: { from: string | null; to: string | null }) => {
    setDraft(next);
    if (next.from === null || next.to === null || next.to < next.from || (Date.parse(next.to) - Date.parse(next.from)) / 86_400_000 >= TURNOVER_MAX_DAYS) return;
    if (next.from !== from || next.to !== to) onChange({ from: next.from, to: next.to });
  };
  return (
    <span className="umsatz-range">
      <DateField ariaLabel={t('umsatz.board.from')} value={draft.from} invalid={problem !== null} describedBy={problem === null ? undefined : id} onChange={(iso) => set({ ...draft, from: iso })} />
      <span aria-hidden="true">–</span>
      <DateField ariaLabel={t('umsatz.board.to')} value={draft.to} invalid={problem !== null} describedBy={problem === null ? undefined : id} onChange={(iso) => set({ ...draft, to: iso })} />
      {problem === null ? null : (
        <span id={id} role="alert" className="umsatz-range__why">
          {t(`umsatz.board.${problem}`)}
        </span>
      )}
    </span>
  );
}
