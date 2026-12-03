/**
 * D239 (B00): the project settings the Projekte surface reads (one `settings_list`) and the `project` form groups the
 * workspace shows (G23 `forms_get`). Until both answer, the defaults apply: every option off, the standard groups.
 */
import { useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import type { BillingMethod } from './model';

export interface ProjectSettings {
  defaultBillingMethod: BillingMethod;
  templates: boolean;
  fromQuote: boolean;
  phaseEstimates: boolean;
  team: boolean;
  /**
   * D247: `projects.budget_counts_open` (default on) decides whether open and submitted hours count, for the Budget
   * block, the list's Stunden and Marge and Projekterfolg alike. The engine's budget standing reads it itself; this is
   * the ONE place the Studio reads it, and every costing read on the Projekte surface is handed this answer.
   */
  countsOpen: boolean;
}

export const PROJECT_SETTING_DEFAULTS: ProjectSettings = {
  defaultBillingMethod: 'hourly',
  templates: false,
  fromQuote: false,
  phaseEstimates: false,
  team: false,
  countsOpen: true,
};

/** The groups on by default (the `project` FormDef in `src/core/customization/forms/defs.ts`). */
export const STANDARD_PROJECT_GROUPS: ReadonlySet<string> = new Set(['basics', 'billing', 'budget', 'dates']);

export type ShownGroups = ReadonlySet<string> | null;

function pick(values: Map<string, unknown>): ProjectSettings {
  const on = (k: string) => values.get(k) === 'on';
  const method = values.get('projects.default_billing_method');
  return {
    defaultBillingMethod: method === 'fixed' || method === 'none' ? method : 'hourly',
    templates: on('projects.templates'),
    fromQuote: on('projects.from_quote'),
    phaseEstimates: on('projects.phase_estimates'),
    team: on('projects.team'),
    countsOpen: values.get('projects.budget_counts_open') !== 'off',
  };
}

export function useProjectSettings(workspaceId: string | null): { settings: ProjectSettings; groups: ShownGroups } {
  const client = useClient();
  const [settings, setSettings] = useState<ProjectSettings>(PROJECT_SETTING_DEFAULTS);
  const [groups, setGroups] = useState<ShownGroups>(null);
  useEffect(() => {
    let live = true;
    if (workspaceId === null) return undefined;
    void Promise.all([client.call('settings_list', { workspaceId }), client.call('forms_get', { workspaceId, entityKind: 'project' })]).then(
      ([listed, form]) => {
        if (!live) return;
        if (!isErr(listed.body)) {
          const rows = (listed.body as unknown as { settings?: { key: string; value: unknown }[] }).settings ?? [];
          setSettings(pick(new Map(rows.filter((r) => r.key.startsWith('projects.')).map((r) => [r.key, r.value]))));
        }
        if (!isErr(form.body)) {
          const g = (form.body as unknown as { form?: { groups?: { key: string; hiddenBy: string | null }[] } }).form?.groups;
          if (Array.isArray(g)) setGroups(new Set(g.filter((x) => x.hiddenBy === null).map((x) => x.key)));
        }
      },
    );
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  return { settings, groups };
}

/** Whether a form group shows: the workspace layout when read, else the standard one. */
export function shows(groups: ShownGroups, key: string): boolean {
  return (groups ?? STANDARD_PROJECT_GROUPS).has(key);
}
