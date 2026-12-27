/**
 * THE STUDIO'S ONE CHART PRIMITIVE (D178): hand-rolled SVG, zero dependencies, extracted from the A40
 * liquidity chart (`surfaces/CreditorPayments/LiquidityChart.tsx`, which now renders through it).
 *
 * What every chart shares, and only that: a `<figure>`, ONE inline SVG with `role="img"` whose
 * `aria-label` is a one-sentence summary, a legend in the `<figcaption>` (identity is never colour
 * alone), and a table twin in a `<details>` that carries every value the chart draws, so nothing is
 * chart-only. The marks are the caller's children; the geometry helpers live in `./scale.ts`.
 *
 * Colours are tokens only (`--t-chart-in`, `--t-chart-out`, the text and border tokens), never a hex.
 * Motion is the level's (`.chart-grow` in `styles/motion.css`): a mark opts in by class.
 */
import { useContext, useLayoutEffect, useState, type CSSProperties, type ReactNode } from 'react';

import { BoxRows, askOf } from '../workspace/boxRows';
import { useWidth } from '../workspace/useWidth';

import './charts.css';

/** How a chart takes the height of its box: `measure` goes on the figure, `plot` and `basis` on the SVG. */
export interface PlotFit {
  measure: (el: HTMLElement | null) => void;
  plot?: (el: SVGSVGElement | null) => void;
  /** The height the plot asks for, in px; a box that is higher gives it more. */
  basis?: number;
}

/**
 * The plot's height in its own units: `base`, and in a box pulled higher `ROW_PX` more on the screen for every row more
 * (`BoxRows`), so a taller box draws a taller chart. In a box as high as its line (`fills`) the plot grows to the foot of it:
 * it asks for its own height only and draws what it got, so it never holds the line open by itself.
 */
export function usePlotHeight(width: number, base: number): { height: number; fit: PlotFit } {
  const [measure, shown] = useWidth();
  const { own, fills } = useContext(BoxRows);
  const [svg, plot] = useState<SVGSVGElement | null>(null);
  const [got, setGot] = useState(0);
  useLayoutEffect(() => {
    if (svg === null || !fills || typeof ResizeObserver === 'undefined') {
      setGot(0);
      return undefined;
    }
    const read = () => setGot(svg.getBoundingClientRect().height);
    read();
    const seen = new ResizeObserver(read);
    seen.observe(svg);
    return () => seen.disconnect();
  }, [svg, fills]);
  const more = askOf(own);
  const basis = Math.round((base * shown) / width + more);
  const px = fills && got > 0 ? got : basis;
  return {
    height: more === 0 && !fills ? base : Math.max(base, Math.round((px * width) / shown)),
    fit: fills ? { measure, plot, basis } : { measure },
  };
}

export interface ChartFigureProps {
  /** `usePlotHeight`'s, on a chart that grows with its box. */
  fit?: PlotFit;
  /** The viewBox size; the SVG scales to its container. */
  width: number;
  height: number;
  /** One sentence the SVG answers to assistive tech (and the table's hidden caption). */
  summary: string;
  /** The marks. */
  children: ReactNode;
  /** The legend, rendered in the figcaption. */
  legend?: ReactNode;
  /** The disclosure's label ("Als Tabelle") and the table's head and body rows. */
  tableLabel: string;
  tableHead: ReactNode;
  tableBody: ReactNode;
  /** `none` stretches to the container (a line over days); the default keeps the aspect ratio. */
  preserveAspectRatio?: string;
  /** Anything between the SVG and the legend (axis labels as HTML). */
  after?: ReactNode;
  className?: string;
  style?: CSSProperties;
  svgClassName?: string;
  legendClassName?: string;
  tableClassName?: string;
}

export function ChartFigure({
  fit,
  width,
  height,
  summary,
  children,
  legend,
  tableLabel,
  tableHead,
  tableBody,
  preserveAspectRatio,
  after,
  className = 'chart',
  style,
  svgClassName = 'chart-svg',
  legendClassName = 'chart-legend',
  tableClassName = 'chart-table',
}: ChartFigureProps) {
  return (
    <figure className={className} style={style} ref={fit?.measure}>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        {...(preserveAspectRatio === undefined ? {} : { preserveAspectRatio })}
        role="img"
        aria-label={summary}
        className={svgClassName}
        ref={fit?.plot}
        {...(fit?.basis === undefined ? {} : { style: { flex: `1 0 ${fit.basis}px`, minHeight: 0 } })}
      >
        {children}
      </svg>
      {after}
      {legend === undefined ? null : <figcaption className={legendClassName}>{legend}</figcaption>}
      <details className={tableClassName}>
        <summary>{tableLabel}</summary>
        <table className="data-table">
          <caption className="visually-hidden">{summary}</caption>
          <thead>{tableHead}</thead>
          <tbody>{tableBody}</tbody>
        </table>
      </details>
    </figure>
  );
}
