/**
 * "Das geht 4 von 14" (owner pick, option A): every outcome of this business on ONE line, ready first (a check),
 * then what is missing (a ring and the bare count of open steps); the chips that do not fit fold into a "+9" chip
 * that opens the whole list. A goal TILL cannot reach yet is no goal here either (hub judge r3): the strip and the
 * goals view count the same outcomes. A missing outcome's chip opens its first open step; its
 * missing steps name themselves on hover. On a phone the strip is one folded row ("Das geht 4 von 14 >").
 */
import { useLayoutEffect, useRef, useState } from 'react';

import { useI18n } from '../../i18n';
import { ChevronRightGlyph, DashGlyph, DoneCheckGlyph, OpenRingGlyph } from '../../components/icons';
import { missingIds, say, type OutcomeView, type StepView } from './model';

const RANK: Record<OutcomeView['state'], number> = { ready: 0, missing: 1, unavailable: 2 };

/** One glyph per outcome state, the same in the strip and in the goals view. */
export function OutcomeGlyph({ state }: { state: OutcomeView['state'] }) {
  if (state === 'ready') return <DoneCheckGlyph size={16} />;
  if (state === 'unavailable') return <DashGlyph size={16} />;
  return <OpenRingGlyph size={16} />;
}

export function orderOutcomes(outcomes: readonly OutcomeView[]): OutcomeView[] {
  return [...outcomes].map((o, i) => [o, i] as const).sort((a, b) => RANK[a[0].state] - RANK[b[0].state] || a[1] - b[1]).map(([o]) => o);
}

export function OutcomeStrip({ outcomes: all, steps, onOpenStep }: { outcomes: readonly OutcomeView[]; steps: readonly StepView[]; onOpenStep: (id: string, outcome: string) => void }) {
  const { t, locale } = useI18n();
  const outcomes = all.filter((o) => o.state !== 'unavailable');
  const ordered = orderOutcomes(outcomes);
  const ready = outcomes.filter((o) => o.state === 'ready').length;
  const stepName = (id: string) => say(steps.find((s) => s.id === id)?.label, locale) || id;
  const [expanded, setExpanded] = useState(false);
  const [fits, setFits] = useState(ordered.length);
  const lineRef = useRef<HTMLUListElement>(null);

  // How many chips fit on the line, leaving room for the "+N" chip. Measured, so it holds at every width and in both
  // languages; with no layout (a test) every chip fits.
  useLayoutEffect(() => {
    const line = lineRef.current;
    if (line === null || expanded) return;
    const measure = () => {
      const width = line.clientWidth;
      if (width === 0) {
        setFits(ordered.length);
        return;
      }
      // Widths, not positions: a folded chip stays in the line (invisible, after the "+N" chip), so its width is real.
      const items = [...line.querySelectorAll<HTMLElement>('[data-outcome]')];
      const gap = Number.parseFloat(getComputedStyle(line).columnGap) || 0;
      const reserve = 56;
      let used = 0;
      let n = 0;
      for (const el of items) {
        used += (n === 0 ? 0 : gap) + el.offsetWidth;
        const last = n === items.length - 1;
        if (used <= (last ? width : width - reserve)) n += 1;
        else break;
      }
      setFits(Math.max(1, n));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(line);
    return () => ro.disconnect();
  }, [ordered.length, expanded, locale]);

  const hidden = expanded ? 0 : ordered.length - fits;
  const title = t('einrichten.strip.title');
  const count = t('einrichten.strip.count', { ready, all: outcomes.length });

  return (
    <section className="ein-strip" data-expanded={expanded ? 'true' : undefined} aria-label={`${title} ${count}`}>
      <button type="button" className="ein-strip-fold" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
        <span className="ein-strip-title">{title}</span>
        <span className="ein-strip-count">{count}</span>
        <ChevronRightGlyph size={16} className="ein-chev" />
      </button>
      <div className="ein-strip-line">
        <span className="ein-strip-head" aria-hidden="true">
          <span className="ein-strip-title">{title}</span>
          <span className="ein-strip-count">{count}</span>
        </span>
        <ul className="ein-chips" ref={lineRef}>
          {ordered.map((o, i) => {
            const missing = missingIds(o);
            const tip =
              o.state === 'ready' ? t('einrichten.outcome.ready') :
              o.state === 'unavailable' ? t('einrichten.outcome.unavailable') :
              t('einrichten.outcome.missing', { steps: missing.map(stepName).join(', ') });
            const body = (
              <>
                <span className={`ein-glyph ein-glyph--${o.state === 'ready' ? 'ok' : o.state === 'missing' ? 'open' : 'off'}`}>
                  <OutcomeGlyph state={o.state} />
                </span>
                <span className="ein-chip-label">{say(o.label, locale)}</span>
                {o.state === 'missing' ? <span className="ein-chip-count">{missing.length}</span> : null}
              </>
            );
            return (
              <li key={o.id} data-outcome={o.id} data-state={o.state} data-hidden={i >= ordered.length - hidden ? 'true' : undefined}>
                {o.state === 'missing' && missing[0] !== undefined ? (
                  <button type="button" className="ein-chip" title={tip} onClick={() => onOpenStep(missing[0]!, o.id)}>
                    {body}
                  </button>
                ) : (
                  <span className="ein-chip" title={tip} tabIndex={0} role="note" aria-label={`${say(o.label, locale)}: ${tip}`}>
                    {body}
                  </span>
                )}
              </li>
            );
          })}
          {hidden > 0 || expanded ? (
            <li className="ein-chip-more-slot">
              <button
                type="button"
                className="ein-chip ein-chip-more"
                aria-expanded={expanded}
                title={expanded ? t('einrichten.strip.less') : t('einrichten.strip.more', { n: hidden })}
                onClick={() => setExpanded((v) => !v)}
              >
                {expanded ? t('einrichten.strip.lessShort') : `+${hidden}`}
              </button>
            </li>
          ) : null}
        </ul>
      </div>
    </section>
  );
}
