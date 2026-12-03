/**
 * D239: the B01 settings the Zeit screen reads (the workspace settings registry, D172), and the G23 layout of the
 * `time_entry` form. Read once per workspace; a refused read falls back to the registry defaults, so the screen
 * behaves exactly as the engine does by default.
 */
import { useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';

export interface TimeSettings {
  timerMaxMinutes: number;
  periodUnit: 'month' | 'week';
  captureView: 'list' | 'week';
  bulkActions: boolean;
  dayRates: boolean;
  reopenApproval: boolean;
}

export const TIME_SETTING_DEFAULTS: TimeSettings = {
  timerMaxMinutes: 600,
  periodUnit: 'month',
  captureView: 'list',
  bulkActions: false,
  dayRates: false,
  reopenApproval: false,
};

/** The `time_entry` form groups the workspace shows (G23 `forms_get`). Null until read: the standard layout. */
export type ShownGroups = ReadonlySet<string> | null;

/** The groups on by default (the `time_entry` FormDef in `src/core/customization/forms/defs.ts`). */
export const STANDARD_GROUPS: ReadonlySet<string> = new Set(['capture', 'activity', 'phase', 'notes']);

function pick(values: Map<string, unknown>): TimeSettings {
  const num = (k: string, d: number) => (typeof values.get(k) === 'number' ? (values.get(k) as number) : d);
  const on = (k: string) => values.get(k) === 'on';
  return {
    timerMaxMinutes: num('time.timer_max_minutes', TIME_SETTING_DEFAULTS.timerMaxMinutes),
    periodUnit: values.get('time.period_unit') === 'week' ? 'week' : 'month',
    captureView: values.get('time.capture_view') === 'week' ? 'week' : 'list',
    bulkActions: on('time.bulk_actions'),
    dayRates: on('time.day_rates'),
    reopenApproval: on('time.reopen_approval'),
  };
}

export function useTimeSettings(workspaceId: string | null): { settings: TimeSettings; groups: ShownGroups } {
  const client = useClient();
  const [settings, setSettings] = useState<TimeSettings>(TIME_SETTING_DEFAULTS);
  const [groups, setGroups] = useState<ShownGroups>(null);

  useEffect(() => {
    let live = true;
    if (workspaceId === null) return undefined;
    void Promise.all([
      client.call('settings_list', { workspaceId }),
      client.call('forms_get', { workspaceId, entityKind: 'time_entry' }),
    ]).then(([listed, form]) => {
      if (!live) return;
      if (!isErr(listed.body)) {
        const rows = (listed.body as unknown as { settings?: { key: string; value: unknown }[] }).settings ?? [];
        setSettings(pick(new Map(rows.filter((r) => r.key.startsWith('time.')).map((r) => [r.key, r.value]))));
      }
      if (!isErr(form.body)) {
        const g = (form.body as unknown as { form?: { groups?: { key: string; hiddenBy: string | null }[] } }).form?.groups;
        if (Array.isArray(g)) setGroups(new Set(g.filter((x) => x.hiddenBy === null).map((x) => x.key)));
      }
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);

  return { settings, groups };
}

/** Whether a form group shows: the workspace layout when read, else the standard one. */
export function shows(groups: ShownGroups, key: string): boolean {
  return (groups ?? STANDARD_GROUPS).has(key);
}
