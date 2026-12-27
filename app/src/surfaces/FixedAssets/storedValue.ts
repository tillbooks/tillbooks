/**
 * What is stored is shown and stays: a picker always holds the stored value, also when it is not (or no longer) a
 * choice for new records (a method switched off, an archived account or cost centre, a supplier who is none any more).
 * The reason goes on the (i) of the field. Nothing here is ever sent: a form sends only what the person changed.
 */
import { useCallback, useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useT } from '../../i18n';

export interface StoredOption {
  value: string;
  label: string;
}

/** The methods every workspace has until it switches one off; the Sofortabschreibung is switched on first. */
export const DEPRECIATION_METHODS = ['straight_line', 'declining_balance', 'units_of_production', 'none'] as const;

/** The methods whose degressive rate counts: the Sofortabschreibung writes its rest off at it (US-H03.10). */
export const takesRate = (method: string): boolean => method === 'declining_balance' || method === 'immediate';

/** The method that charges by output: it needs the estimated total units of the asset. */
export const takesUnits = (method: string): boolean => method === 'units_of_production';

/** `options`, with each of `values` that is missing added under its own name. */
export function withStored(options: readonly StoredOption[], values: readonly string[], nameOf: (value: string) => string): StoredOption[] {
  const out = [...options];
  for (const value of values) if (value !== '' && !out.some((o) => o.value === value)) out.push({ value, label: nameOf(value) });
  return out;
}

/** The depreciation methods a form offers: those this workspace has switched on, plus the stored one. */
export function useMethodChoices(workspaceId: string | null): {
  options: (stored: readonly string[]) => StoredOption[];
  /** Why the shown method is no choice for new records, once the engine has said so. */
  reason: (method: string) => string | undefined;
} {
  const t = useT();
  const client = useClient();
  const [state, setState] = useState<ReadonlyMap<string, boolean> | null>(null);
  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void client.call('asset_depreciation_methods', { workspaceId }).then(({ body }) => {
      if (!live || isErr(body)) return;
      const rows = (body as { methods?: unknown }).methods;
      if (!Array.isArray(rows)) return;
      setState(new Map((rows as { key?: unknown; enabled?: unknown }[]).map((m) => [String(m.key), m.enabled === true])));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  const options = useCallback(
    (stored: readonly string[]) => {
      const nameOf = (m: string) => t(`assets.method.${m}`);
      const on = state === null ? [...DEPRECIATION_METHODS] : [...state].filter(([, enabled]) => enabled).map(([key]) => key);
      return withStored(on.map((m) => ({ value: m, label: nameOf(m) })), stored, nameOf);
    },
    [state, t],
  );
  const reason = useCallback((method: string) => (state?.get(method) === false ? t('assets.form.stored.methodOff') : undefined), [state, t]);
  return { options, reason };
}
