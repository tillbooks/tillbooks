/**
 * THE STAIRCASE OF A PRICE (D324, COMPONENTS.md block 27): one price as a stepped line, a column per step, and under each step what
 * counted and what did not. It draws what it is given and works out nothing: every figure arrives as text, `place` is only the height
 * of a price in the drawing, in one measure for all steps (a price per metre and one per roll stand on the same height).
 *
 * Under 520 px of room it is the same steps from top to bottom, the running price at the right.
 */
import { useState, type ReactNode } from 'react';

import { useI18n } from '../i18n';
import { StairsChart, type DrawnStep } from './charts/StairsChart';
import { useWidth } from './workspace/useWidth';
import './PriceStairs.css';

export interface StairStep {
  id: string;
  /** What kind of step it is: «Grundpreis», «Rabatt», «Einheit». */
  name: string;
  /** How it works, in a few words: «der genaueste gilt». */
  how?: string;
  /** What counted, as text or as a link to it: «Preis Muster Bau AG». */
  rule: ReactNode;
  /** The words under it: «seit 01.02.2026». */
  note?: string;
  /** The price after this step, with its unit where it is not the unit of the end. */
  after: string;
  /** What it changed: «−0.12». Absent for the first step and for a change of unit. */
  effect?: string;
  /** The same with its unit, for where it stands without the price after it: «−0.12 je m». */
  effectAlone?: string;
  /** The height of the price after this step; null: there is no price, and nothing is drawn. */
  place: number | null;
}

export interface StairLoser {
  id: string;
  name: ReactNode;
  /** The price it would have given, when there is one. */
  price?: string;
  why: string;
}

export interface PriceStairsProps {
  /** The whole price in words, for who does not see the drawing. */
  label: string;
  /** What the figures are, «CHF je Bund»: said once above them. */
  unit: string;
  steps: readonly StairStep[];
  /** What did not count, under the step that decided (`at`, the id of a step). */
  losers?: { at: string; list: readonly StairLoser[] };
  /** What it costs, drawn as a line under the price with the area between them. */
  cost?: { place: number; label: string; margin: string };
  /** The low form: a lower drawing, and only what counted under it. The list keeps every word. */
  compact?: boolean;
}

const LIST_UNDER = 520;
const SHOWN = 3;

export function PriceStairs({ label, unit, steps, losers, cost, compact = false }: PriceStairsProps) {
  const [room, width] = useWidth();
  return (
    <div className="stairs" ref={room} data-unit={unit}>
      <p className="stairs-unit">{unit}</p>
      {width < LIST_UNDER ? <Listed steps={steps} losers={losers} cost={cost} /> : <Drawn label={label} steps={steps} losers={losers} cost={cost} compact={compact} width={Math.round(width)} />}
    </div>
  );
}

function Losers({ list }: { list: readonly StairLoser[] }) {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
  const shown = all ? list : list.slice(0, SHOWN);
  return (
    <>
      <ul className="stairs-losers" aria-label={t('priceStairs.losers')}>
        {shown.map((x) => (
          <li key={x.id}>
            <span className="stairs-pair">
              <span className="stairs-name">{x.name}</span>
              {x.price === undefined ? null : <span className="stairs-num">{x.price}</span>}
            </span>
            <span className="stairs-why">{x.why}</span>
          </li>
        ))}
      </ul>
      {list.length <= SHOWN ? null : (
        <button type="button" className="btn btn--ghost btn--sm stairs-more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? t('priceStairs.less') : t('priceStairs.more', { count: list.length - SHOWN })}
        </button>
      )}
    </>
  );
}

type Parts = Pick<PriceStairsProps, 'steps' | 'losers' | 'cost'>;

function Listed({ steps, losers, cost }: Parts) {
  const end = steps[steps.length - 1]?.place ?? null;
  const below = cost !== undefined && end !== null && end < cost.place;
  return (
    <>
      <ol className="stairs-list">
        {steps.map((s, i) => (
          <li key={s.id}>
            <span className="stairs-pair">
              <span className="stairs-name">
                <span className="stairs-no">{i + 1}</span> <strong>{s.name}</strong>
              </span>
              <span className="stairs-num">
                {s.effect === undefined ? null : <span className="stairs-effect">{s.effect}</span>}
                <strong>{s.after}</strong>
              </span>
            </span>
            <span className="stairs-why">
              {s.rule}
              {s.note === undefined ? null : `, ${s.note}`}
            </span>
          </li>
        ))}
      </ol>
      {cost === undefined ? null : (
        <p className="stairs-cost">
          <span>{cost.label}</span>
          <span className={below ? 'stairs-below' : undefined}>{cost.margin}</span>
        </p>
      )}
      {losers === undefined || losers.list.length === 0 ? null : <Losers list={losers.list} />}
    </>
  );
}

function Drawn({ label, steps, losers, cost, compact, width: W }: Parts & { label: string; compact: boolean; width: number }) {
  const n = steps.length;
  if (n === 0) return null;
  const drawn = steps.filter((s): s is DrawnStep => s.place !== null);
  const columns = { gridTemplateColumns: `repeat(${n}, minmax(0, 1fr))` };
  return (
    <>
      <ol className="stairs-cols" style={columns}>
        {steps.map((s, i) => (
          <li key={s.id}>
            <span className="stairs-head">
              {i + 1} {s.name}
            </span>
            {s.how === undefined ? null : <span className="stairs-why">{s.how}</span>}
          </li>
        ))}
      </ol>
      {drawn.length < n ? null : <StairsChart label={label} steps={drawn} cost={cost} compact={compact} width={W} />}
      <div className={drawn.length < n ? 'stairs-cols stairs-under is-alone' : 'stairs-cols stairs-under'} style={columns}>
        {steps.map((s) => (
          <div key={s.id}>
            <span className="stairs-pair">
              <strong className="stairs-name">{s.rule}</strong>
              <strong className="stairs-num">{s.effectAlone ?? s.effect ?? s.after}</strong>
            </span>
            {s.note === undefined ? null : <span className="stairs-why">{s.note}</span>}
            {compact || losers === undefined || losers.at !== s.id || losers.list.length === 0 ? null : <Losers list={losers.list} />}
          </div>
        ))}
      </div>
    </>
  );
}
