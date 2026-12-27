/**
 * SettingRow and SettingGroup: one setting per row, ONE visible line (DESIGN.md "The seven screen types",
 * Settings; the owner's pick A of the Einstellungen redesign, 18.11.2026, which replaced D187's visible
 * explanation line after rows grew to about 70px).
 *
 * The line: the label (one line, cut with an ellipsis) and, while the value differs from the default, a
 * 6px dim dot after it. What the setting does is the label's tooltip, on hover and on keyboard focus, and
 * the row's accessible description. On the row's hover or focus only: Auf Standard zurück (while changed,
 * the default's words in its tooltip) and whatever `tools` the caller adds (the Einstellungen put the
 * Änderungen clock there). The control sits in one column on the right, so every control of a page ends on
 * the same line, and the row's glyphs sit just left of it inside that column, never beside or over the
 * label (D214 rules). The row itself has no hover tint: a setting row is self-explanatory.
 *
 * Every tooltip under a row is portalled and held inside the viewport (`TooltipPortalContext`), so a tip
 * near the left edge is never cut.
 *
 * SettingGroup is a small dim heading over a run of rows. The rows are separated by a hairline, not by
 * boxes, so the page stays one surface (Ruhig 3).
 */
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { useT } from '../i18n';
import { PageExplain, sayExplain } from './PageExplain';
import type { PageExplainKey } from './pageExplains';
import { IconButton } from './IconButton';
import { Tooltip, TooltipPortalContext } from './Tooltip';
import './SettingRow.css';

export interface SettingRowProps {
  /** The setting's name, plain text: one line. */
  label: ReactNode;
  /** What the setting does: the label's tooltip and the row's accessible description, never a visible line. */
  description?: ReactNode;
  /**
   * An explanation the person may want BEFORE the click: what the control publishes (Sync). Behind the (?) beside the name,
   * never a line on the page (S15). Also the row's accessible description, so a screen reader hears it with the control.
   */
  explain?: PageExplainKey;
  /**
   * A short hint behind an «i» beside the name: it shows on hover and on keyboard focus (a tooltip, no click), as the
   * owner picked for Einstellungen › Versionen (26.12.2026). Plain text. Also the row's accessible description.
   */
  info?: string;
  /** On a phone the control stays at the right of the name instead of going under it (a switch, the same pick). */
  inline?: boolean;
  /**
   * What the click costs and nothing asks about again: something is deleted, a deadline runs, the law asks for it. It always
   * stays in view under the name, and it is part of the row's accessible description (`<labelId>-warning`).
   */
  warning?: ReactNode;
  /** The control: a Segmented, a Select, a switch, an input. Labelled by the row's name. */
  children: ReactNode;
  /**
   * Set while the value differs from the default: the row shows Auf Standard zurück on hover or focus, which
   * calls `onReset`. Pass the default's words, they become the button's tooltip ("Standard: System"); an empty
   * string (a structured value with no words) leaves the tooltip at the setting's name.
   */
  reset?: { defaultLabel: string; onReset: () => void };
  /** The value differs from the default: the dot after the label. Defaults to whether `reset` is set. */
  changed?: boolean;
  /** An open question waits on this row (A41 ask-first): the dot in the warn ink, its words in `description`. */
  open?: boolean;
  /** More icon buttons beside the reset, just left of the control, shown on the row's hover or focus (the Änderungen clock). */
  tools?: ReactNode;
  /** A glyph that always shows before the control (the padlock of a missing permission). */
  mark?: ReactNode;
  /** An id for the name, so the control can point `aria-labelledby` at it. */
  labelId?: string;
  /** Lines under the row that come and go (a refusal, an open question, the history). */
  status?: ReactNode;
  /** A stable hook for tests and deep links (`data-key`). */
  dataKey?: string;
  /**
   * D260: a narrow mark column before the name (the person sign of `settings.scope_mark`). Pass an empty node on the
   * rows without a mark so every name of a group starts at one edge.
   */
  lead?: ReactNode;
}

export function SettingRow({ label, description, explain, info, inline = false, warning, children, reset, changed, open = false, tools, mark, labelId, status, dataKey, lead }: SettingRowProps) {
  const t = useT();
  const autoId = useId();
  const nameId = labelId ?? `setting-${autoId}`;
  const descId = description === undefined ? undefined : `${nameId}-desc`;
  const noteId = explain === undefined ? undefined : `${nameId}-note`;
  const warningId = warning === undefined ? undefined : `${nameId}-warning`;
  const infoId = info === undefined ? undefined : `${nameId}-info`;
  const describedBy = [descId, noteId, infoId, warningId].filter((x) => x !== undefined).join(' ') || undefined;
  const isChanged = changed ?? reset !== undefined;
  const name = (
    <span className="setting-row-label" id={nameId} tabIndex={description === undefined ? undefined : 0}>
      {label}
    </span>
  );
  return (
    <TooltipPortalContext.Provider value={true}>
      <div
        className="setting-row"
        role="group"
        aria-labelledby={nameId}
        aria-describedby={describedBy}
        data-key={dataKey}
        data-changed={isChanged || undefined}
        data-open={open || undefined}
        data-inline={inline || undefined}
      >
        <div className="setting-row-name">
          {lead !== undefined && <span className="setting-row-lead">{lead}</span>}
          {description === undefined ? (
            name
          ) : (
            <Tooltip align="start" descriptionId={descId} content={<span id={descId}>{description}</span>}>
              {name}
            </Tooltip>
          )}
          {explain !== undefined && (
            <>
              <PageExplain of={explain} help={{ label: t('help.surface', { title: typeof label === 'string' ? label : '' }), title: typeof label === 'string' ? label : '' }} />
              <span id={noteId} className="visually-hidden">
                {sayExplain(explain, t).said.join(' ')}
              </span>
            </>
          )}
          {info !== undefined && (
            <IconButton id={infoId} icon="info" name={info} hint context="" className="setting-row-info" data-testid="setting-row-info" />
          )}
          {(open || isChanged) && <span className={open ? 'setting-row-dot setting-row-dot--open' : 'setting-row-dot'} aria-hidden="true" />}
        </div>
        <div className="setting-row-control">
          {/* D214 rules: the reset and the history sit beside the control, never beside or over the label. */}
          <div className="setting-row-tools">
            {reset !== undefined && (
              <IconButton icon="reset" small name={t('calm.settingReset')} context={reset.defaultLabel === '' ? label : t('calm.settingResetContext', { value: reset.defaultLabel })} onClick={reset.onReset} />
            )}
            {tools}
          </div>
          {mark}
          {children}
        </div>
        {warning !== undefined && (
          <p className="setting-row-warning" id={warningId}>
            {warning}
          </p>
        )}
        {status !== undefined && <div className="setting-row-status">{status}</div>}
      </div>
    </TooltipPortalContext.Provider>
  );
}

export function SettingGroup({
  title,
  action,
  children,
  dataKey,
}: {
  title: ReactNode;
  /** A quiet act for the whole group, beside its heading (reset all). */
  action?: ReactNode;
  children: ReactNode;
  dataKey?: string;
}) {
  const id = useId();
  return (
    <section className="setting-group" aria-labelledby={id} data-area={dataKey}>
      <div className="setting-group-head">
        <h2 className="setting-group-title" id={id}>
          {title}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}

/** One group for `SettingColumns`: its node and how many rows it holds (its weight in the split). */
export interface ColumnGroup {
  key: string;
  rows: number;
  node: ReactNode;
}

/**
 * The split that keeps the two columns closest in height: the groups stay in order, the first `k` on the left.
 * A group's heading weighs one and a half rows.
 */
export function splitColumns(weights: readonly number[]): number {
  const w = weights.map((n) => n + 1.5);
  const total = w.reduce((a, b) => a + b, 0);
  let best = w.length;
  let bestDiff = Infinity;
  let left = 0;
  for (let k = 1; k <= w.length; k += 1) {
    left += w[k - 1] ?? 0;
    const diff = Math.abs(total - 2 * left);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = k;
    }
  }
  return best;
}

/**
 * D216 E1 (version A, `settings.layout`): the groups of a settings page with each setting's name and its control
 * close together: the controls of a column start 24px after its longest name. `two_columns` (the default) sets
 * the groups side by side from 1200px, balanced, one column below; `one_column` keeps them under each other;
 * `full_row` keeps D214's control at the row's far end. The CSS lives in `SettingRow.css`.
 */
export function SettingColumns({ groups, layout }: { groups: readonly ColumnGroup[]; layout: string }) {
  const mode = layout === 'one_column' || layout === 'full_row' ? layout : 'two_columns';
  const split = splitColumns(groups.map((g) => g.rows));
  // Two columns while every row fits its column: a row whose choices do not fit beside its name sets them under it,
  // and only a control wider than a whole column drops the page to one column. Showing one column, the page measures
  // the width two would need (per column its widest control or longest name, then the 48px between) and returns to
  // two once the container has it; a squeeze the measure missed raises that width, so it never flickers.
  const ref = useRef<HTMLDivElement | null>(null);
  const [one, setOne] = useState(false);
  const need = useRef(0);
  // What the last check read once it was done. The effect runs after every render of the page (its groups are new
  // nodes each time) and each new observer reports once more; all of those with the same reading are skipped.
  const checked = useRef('');
  const two = mode === 'two_columns' && !one;
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null || mode !== 'two_columns') return undefined;
    const check = () => {
      if (reading(el, one) === checked.current) return;
      place();
      checked.current = reading(el, one);
    };
    const place = () => {
      const width = el.clientWidth;
      if (one) {
        for (const row of el.querySelectorAll<HTMLElement>('.setting-row[data-stack]')) row.removeAttribute('data-stack');
        need.current = Math.max(need.current, neededWidth(el));
        if (need.current > 0 && width >= need.current) setOne(false);
        return;
      }
      if (getComputedStyle(el).gridTemplateColumns.split(' ').length < 2) return;
      // A row whose choices do not fit beside its name puts them under it (its own two lines): measured fresh on every
      // resize, so a wider page brings them back beside their names. Judge round 4 (E1, no zigzag): the decision is the
      // GROUP's, by its widest row: when one row of a group must stack, every row of that group stacks, so within a
      // group the controls share one edge.
      const rows = [...el.querySelectorAll<HTMLElement>('.setting-row')];
      for (const row of rows) row.removeAttribute('data-stack');
      const groupOf = (row: HTMLElement): Element => row.closest('.setting-group') ?? row;
      const stackGroup = (group: Element): void => {
        for (const row of rows) if (groupOf(row) === group) row.setAttribute('data-stack', '');
      };
      // The control track takes the widest control beside its name (SettingRow.css), the names give way. While a
      // column's names would be squeezed under 11rem, the group holding its widest inline control stacks, then the
      // column is measured again; a row whose control is cut anyway stacks its group too.
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      for (const row of rows) if (squeezedRow(row)) stackGroup(groupOf(row));
      for (const col of [0, 1]) {
        for (let guard = 0; guard < 24; guard += 1) {
          const inline = rows.filter((row) => !row.hasAttribute('data-stack') && row.closest(`.setting-col-slot[data-col="${col}"]`) !== null);
          const name = inline[0]?.querySelector<HTMLElement>('.setting-row-name') ?? null;
          if (name === null || name.getBoundingClientRect().width >= 11 * rem) break;
          let widest: HTMLElement | null = null;
          let widestWidth = -1;
          for (const row of inline) {
            const w = controlWidth(row);
            if (w > widestWidth) [widest, widestWidth] = [row, w];
          }
          if (widest === null) break;
          stackGroup(groupOf(widest));
        }
      }
      // Only a control too wide for a whole column drops the page to one column.
      if (rows.some((row) => squeezedRow(row))) {
        need.current = Math.max(need.current, width + 1);
        setOne(true);
      }
    };
    check();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  });
  const k = two ? split : groups.length;
  const slot = (g: ColumnGroup, i: number) => (
    // The column a group takes in two columns, kept while one column shows, so the page can measure what two need.
    <div key={g.key} className="setting-col-slot" data-col={i < split ? 0 : 1}>
      {g.node}
    </div>
  );
  const left = groups.slice(0, k);
  const right = groups.slice(k);
  return (
    <div ref={ref} className="setting-cols" data-layout={two ? 'two_columns' : mode === 'two_columns' ? 'one_column' : mode}>
      <div className="setting-col">{left.map((g, i) => slot(g, i))}</div>
      {right.length > 0 ? <div className="setting-col">{right.map((g, i) => slot(g, k + i))}</div> : null}
    </div>
  );
}

/** A row's control (or a choice of it) narrower than its content. */
// What a row opens or says under itself has its own layout: only the row's control counts.
function squeezedRow(row: HTMLElement): boolean {
  return [...row.querySelectorAll<HTMLElement>('.setting-row-control, .segmented-option, .select-value')].some((c) => c.closest('.setting-row-status') === null && c.scrollWidth > c.clientWidth + 1);
}

/**
 * Everything the check decides from, as one string: the page's width, and per row its group, its words, what its name and its
 * control take, whether the control is cut and whether the row is stacked. It only reads, so it costs one layout.
 */
function reading(el: HTMLElement, one: boolean): string {
  const rows = [...el.querySelectorAll<HTMLElement>('.setting-row')].map((row) => {
    const name = [...(row.querySelector('.setting-row-name')?.children ?? [])].reduce((w, x) => w + x.scrollWidth, 0);
    const control = row.querySelector('.setting-row-control');
    const group = row.closest('.setting-group')?.getAttribute('aria-labelledby');
    return [row.closest('.setting-col-slot')?.getAttribute('data-col'), group, name, controlWidth(row), control?.querySelectorAll('*').length, control?.textContent, squeezedRow(row), row.hasAttribute('data-stack')].join('|');
  });
  return [one, el.clientWidth, ...rows].join('\n');
}

/** What a row's control needs: its visible parts side by side (the cell itself stretches to the track). */
function controlWidth(row: HTMLElement): number {
  const ctl = row.querySelector<HTMLElement>('.setting-row-control');
  if (ctl === null) return 0;
  const kids = [...ctl.children].filter((x) => getComputedStyle(x).display !== 'none');
  return kids.reduce((w, x) => w + x.getBoundingClientRect().width, 0) + 8 * Math.max(0, kids.length - 1);
}

/** The width two columns need: per column its widest control or its longest name (at most 20rem); 48px between. */
function neededWidth(el: HTMLElement): number {
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const column = (c: number): number => {
    let name = 0;
    let control = 0;
    for (const row of el.querySelectorAll<HTMLElement>(`.setting-col-slot[data-col="${c}"] .setting-row`)) {
      const label = row.querySelector<HTMLElement>('.setting-row-name');
      if (label !== null) name = Math.max(name, [...label.children].reduce((w, x) => w + (x as HTMLElement).scrollWidth, 0) + 8);
      const ctl = row.querySelector<HTMLElement>('.setting-row-control');
      if (ctl !== null) {
        const kids = [...ctl.children].filter((x) => getComputedStyle(x).display !== 'none');
        control = Math.max(control, kids.reduce((w, x) => w + x.getBoundingClientRect().width, 0) + 8 * Math.max(0, kids.length - 1));
      }
    }
    // A row may set its control under its name, so a column needs its widest control or its longest name.
    return name === 0 && control === 0 ? 0 : Math.max(Math.min(name, 20 * rem), control);
  };
  const left = column(0);
  const right = column(1);
  return right === 0 ? 0 : Math.ceil(left + 48 + right);
}

export default SettingRow;
