/**
 * A10 US-A10.15 (owner, 02.12.2026): what the Nummernkreise rows of Einstellungen › Verkauf add to the generic
 * settings row. The control stays the generic number field (one per series, `documents.number_start.<type>`);
 * this file only adds, from `list_number_ranges`:
 *  - the next number on the label's tip ("Nächste Nummer: R-2026-0348"), never a line on the page;
 *  - an import icon when a migration left a hint (the highest source number of this year plus one), its words
 *    on hover. A click puts the hint into the setting like any change: the engine still judges it (forward
 *    only) and, after a migration, asks for the reason the row then offers.
 */
import { useEffect, useState, type ReactNode } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { IconButton } from '../../components/IconButton';
import type { SettingValue } from '../../lib/settings-index';

/** The key family this file decorates. */
export const NUMBER_START_PREFIX = 'documents.number_start.';

/** One series as `list_number_ranges` answers it (the fields the row reads). */
export interface NumberRange {
  type: string;
  settingKey: string;
  start: number;
  nextNumber: string;
  minimumStart: number;
  migrated: { highestNumber: string; suggestedStart: number } | null;
}

/**
 * The series of this year, by setting key, re-read whenever `version` moves (the catalog object after a write),
 * and only while `enabled` (a page that shows no start row asks nothing).
 */
export function useNumberRanges(workspaceId: string | null, enabled: boolean, version: unknown): Readonly<Record<string, NumberRange>> {
  const client = useClient();
  const [ranges, setRanges] = useState<Readonly<Record<string, NumberRange>>>({});
  useEffect(() => {
    if (workspaceId === null || !enabled) return;
    let live = true;
    void (async () => {
      const { body } = await client.call('list_number_ranges', { workspaceId });
      if (!live || isErr(body)) return;
      const list = (body as { ranges?: NumberRange[] }).ranges ?? [];
      setRanges(Object.fromEntries(list.map((r) => [r.settingKey, r])));
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId, enabled, version]);
  return ranges;
}

type Translate = (key: string, params?: Record<string, string>) => string;

/** The tip line and the tool a start row carries, or nothing for any other row. */
export function numberRangeExtras(
  range: NumberRange | undefined,
  value: SettingValue,
  t: Translate,
  disabled: boolean,
  onChange: (next: SettingValue) => void,
): { tip: ReactNode; tools: ReactNode } {
  if (range === undefined) return { tip: null, tools: null };
  const hint = range.migrated;
  const offer = hint !== null && hint.suggestedStart !== value && !disabled;
  return {
    tip: <span className="settings-tip-line">{t('settingsHub.numberRanges.next', { number: range.nextNumber })}</span>,
    tools: offer ? (
      <IconButton
        icon="import"
        small
        name={t('settingsHub.numberRanges.takeHint', { start: String(hint.suggestedStart) })}
        context={t('settingsHub.numberRanges.hintFrom', { number: hint.highestNumber })}
        onClick={() => onChange(hint.suggestedStart)}
      />
    ) : null,
  };
}
