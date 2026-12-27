/** The unit of a line: every unit of the article that may be sold, each with its price (P12b, D00 stories 10 to 12). */
import { useCallback, useEffect, useRef, useState } from 'react';

import { formatMoney, useT } from '../../../i18n';
import { isErr } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import { useWorkspaceId } from '../../../app/workspace';
import { ITEM_UNITS } from '../../Items/model';
import { PickOne } from './bound';
import type { PageLine } from './draftTypes';
import { usePage } from './pageContext';

interface LineUnit {
  unit: string;
  unitNum: number;
  unitDen: number;
  priceMinor: number | null;
  currency: string;
  calculated: boolean;
  reason: string | null;
  current: boolean;
}

export function useUnitWord(): (unit: string) => string {
  const t = useT();
  return useCallback((unit: string) => ((ITEM_UNITS as readonly string[]).includes(unit) ? t(`beleg.unit.${unit}`) : unit), [t]);
}

/** The unit a line stands in: its own, else the article's. */
export function lineUnit(line: PageLine, itemUnit: string | null | undefined): string {
  return line.unitLabel ?? line.unit ?? itemUnit ?? '';
}

export function UnitCell({ line, n }: { line: PageLine; n: number }) {
  const t = useT();
  const word = useUnitWord();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { draft, itemOf } = usePage();
  const [units, setUnits] = useState<LineUnit[] | null>(null);
  const documentId = draft.store.documentId;
  const own = line.unit ?? itemOf(line)?.unit ?? '';
  const version = `${line.unitPriceMinor}:${line.unit ?? ''}:${line.quantityMilli}:${line.itemId}`;
  // The prices belong to the line as it stood when they were asked for: a later answer to an earlier line is let go.
  const now = useRef(version);
  now.current = version;
  useEffect(() => setUnits(null), [version]);

  const load = () => {
    // A line that is on its way has no prices yet.
    if (units !== null || documentId === null || draft.store.idOf(line.id) !== line.id || draft.state.coming.some((c) => c.id === line.id)) return;
    void client.call('line_units', { workspaceId, documentId, lineId: line.id }).then(({ body }) => {
      if (!isErr(body) && now.current === version) setUnits((body.units as LineUnit[] | undefined) ?? []);
    });
  };
  if (line.itemId === null) return <span className="beleg-cell" />;
  const text = word(lineUnit(line, itemOf(line)?.unit));
  if (own === '') return <span className="beleg-cell">{text}</span>;
  const options = (units ?? [{ unit: own, unitNum: 1, unitDen: 1, priceMinor: null, currency: 'CHF', calculated: false, reason: null, current: true }]).map((u) => ({
    value: u.unit,
    label: word(u.unit),
    ...(units === null
      ? {}
      : { hint: u.priceMinor === null ? t('beleg.units.none') : `${formatMoney(u.priceMinor, u.currency)}${u.calculated ? `, ${t('beleg.units.calculated')}` : ''}` }),
  }));
  return (
    <PickOne
      at={`line:${line.id}:unit`}
      name={(of) => t('beleg.line.unit', { n: of })}
      n={n}
      className="beleg-unit"
      value={own}
      displayLabel={text}
      options={options}
      popMinWidth={180}
      onOpenChange={(open) => open && load()}
      ops={(unit) => {
        const u = units?.find((x) => x.unit === unit);
        // Its own unit is known without the list.
        if (u === undefined && unit === own) return [{ op: 'line_set', lineId: line.id, fields: line.unit == null ? { unit: null } : { unit: line.unit, unitNum: line.unitNum, unitDen: line.unitDen } }];
        return u === undefined ? null : [{ op: 'line_set', lineId: line.id, fields: { unit: u.unit, unitNum: u.unitNum, unitDen: u.unitDen } }];
      }}
    />
  );
}
