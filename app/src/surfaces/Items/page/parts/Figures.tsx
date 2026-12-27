import type { ReactNode } from 'react';

import { ChevronDownGlyph } from '../../../../components/icons';
import './Figures.css';

export interface Figure {
  key: string;
  label: string;
  value: string;
  unit?: string;
  sub?: string | null;
  negative?: boolean;
  /** Opens what the figure is made of. Left out: the figure is only read. */
  onOpen?: () => void;
  /** Whether that stands open below the figures; left out where the figure leads to another place. */
  open?: boolean;
}

/** A few figures beside each other that are no sum of one another (the stock line is one: `StockLine.tsx`). Red only below zero. */
export function Figures({ name, figures }: { name: string; figures: Figure[] }) {
  return (
    <div className="ip-figs" role="group" aria-label={name}>
      {figures.map((f) => {
        const text: ReactNode = (
          <>
            <span className="ip-figs__label">
              {f.label}
              {f.open === undefined ? null : <ChevronDownGlyph size={16} />}
            </span>
            <span className="ip-figs__value t-num" data-negative={f.negative === true || undefined}>
              {f.value.replace('-', '\u2212')}
              {f.unit === undefined || f.unit === '' ? null : <span className="ip-figs__unit"> {f.unit}</span>}
            </span>
            <span className="ip-figs__sub">{f.sub}</span>
          </>
        );
        return f.onOpen === undefined ? (
          <div key={f.key} className="ip-figs__item" data-figure={f.key}>
            {text}
          </div>
        ) : (
          <button key={f.key} type="button" className="ip-figs__item" data-figure={f.key} aria-expanded={f.open} onClick={f.onOpen}>
            {text}
          </button>
        );
      })}
    </div>
  );
}
