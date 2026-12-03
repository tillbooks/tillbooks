/**
 * Ranked magnitudes as horizontal bars (D178 point 13, the top expenses under "Verlauf"). The labels and
 * amounts are HTML text beside each bar, so they stay legible at any width; the bar is the one mark, growing
 * from its left edge. A list, not a chart image: the numbers ARE the content, so there is nothing chart-only
 * to twin.
 *
 * THE BAR'S HUE IS THE MONEY'S DIRECTION, and the caller must say it (D257 item 7): `out` (`--t-chart-out`, the
 * warm hue next to the brass) for expenses, `in` (`--t-chart-in`) for turnover. Umsatz drew its revenue in the
 * expense hue, which read as brass on a page that posts nothing from its bars. Required, so a new caller cannot
 * fall back to the warm hue unasked.
 */
import { formatMoney } from '../../i18n';

import './charts.css';

export interface RankBar {
  key: string;
  label: string;
  valueMinor: number;
}

export type RankTone = 'in' | 'out';

export function RankBars({ rows, currency, label, tone }: { rows: readonly RankBar[]; currency: string; label: string; tone: RankTone }) {
  const max = Math.max(1, ...rows.map((r) => r.valueMinor));
  return (
    <ol className={`chart-rank chart-rank--${tone}`} aria-label={label}>
      {rows.map((r, i) => (
        <li key={r.key} className="chart-rank__row">
          <span className="chart-rank__label">{r.label}</span>
          <span className="chart-rank__value t-money">{formatMoney(r.valueMinor, currency)}</span>
          <span className="chart-rank__track" aria-hidden="true">
            <span
              className="chart-rank__bar chart-grow chart-grow--x"
              style={{ width: `${Math.max(0, (r.valueMinor * 100) / max)}%`, ['--i' as string]: i }}
            />
          </span>
        </li>
      ))}
    </ol>
  );
}
