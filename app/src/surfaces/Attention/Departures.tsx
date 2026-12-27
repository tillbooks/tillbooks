/**
 * What an agent's invoice bills other than agreed (`documents.agreed_price_differs`), on a line of its own under the row
 * that approves it. It is as wide as the row and wraps: no neighbour decides its width, so no price is ever cut. Closed it
 * names the first lines and how many more there are; open it names every one.
 */
import { Fragment } from 'react';

import { useT } from '../../i18n';
import { StatusWarnGlyph } from '../../components/icons';
import type { VorschlagItem } from '../Agent/vorschlagView';
import { deviationWords } from '../Documents/page/tell';

const CLOSED = 4;

/** The line's id, for the buttons it belongs to: they come before it in reading order. */
export const departsId = (action: Pick<VorschlagItem, 'actionId' | 'figures'>): { describedBy: string } | Record<string, never> => (departuresOf(action).length === 0 ? {} : { describedBy: `departs-${action.actionId}` });
export const departuresOf = (action: Pick<VorschlagItem, 'figures'>) => action.figures?.departures ?? [];

export function Departures({ action, open }: { action: Pick<VorschlagItem, 'actionId' | 'figures'>; open: boolean }) {
  const t = useT();
  const all = departuresOf(action);
  if (all.length === 0) return null;
  const shown = open ? all : all.slice(0, CLOSED);
  const more = all.length - shown.length;
  return (
    <div id={departsId(action).describedBy} className="pl-departs" data-departures={all.length}>
      <StatusWarnGlyph size={14} className="pl-departs__glyph" aria-hidden="true" />
      <span className="pl-departs__words t-num">
        {shown.map((d, i) => (
          <Fragment key={i}>
            <span>
              {deviationWords(t, d)}
              {i === shown.length - 1 && more > 0 ? ` (+${more})` : ''}
            </span>{' '}
          </Fragment>
        ))}
      </span>
    </div>
  );
}
