/**
 * The Personal page's head figures, read once for both layouts: how many people, absences and claims the tabs
 * count, what each person is still owed (`hr_employee_balance`, the engine's figure per person) and the account the
 * owed claims sit on (`spesen.payable_account`). Supplementary: a refused or absent read leaves its figure out,
 * never the page. Every write a tab makes bumps `tick`, so the counts follow the lists.
 */
import { useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { OPEN_CLAIM_STATUSES, parseClaim, parseEmployee, rowsOf, type Claim, type Employee } from './model';

export interface PersonalSummary {
  employees: Employee[] | null;
  absences: { employeeId: string; status: string }[] | null;
  claims: Claim[] | null;
  /** What each person is still owed, in `currency`; absent when the reader may not see it. */
  owed: Map<string, number> | null;
  currency: string;
  /** The engine's own figures added up, in integer Rappen: what the page head shows as still owed. */
  owedTotal: number | null;
  payableAccount: string | null;
}

export function usePersonalSummary(tick: number): PersonalSummary | null {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [summary, setSummary] = useState<PersonalSummary | null>(null);

  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void (async () => {
      const [emp, abs, claims, bal, account] = await Promise.all([
        client.call('hr_employee_list', { workspaceId }),
        client.call('hr_absence_list', { workspaceId }),
        client.call('expense_claim_list', { workspaceId }),
        client.call('hr_employee_balance', { workspaceId }),
        client.call('settings_get', { workspaceId, key: 'spesen.payable_account' }),
      ]);
      if (!live) return;
      const employees = isErr(emp.body) ? null : (rowsOf(emp.body, 'employees')?.map(parseEmployee) ?? null);
      const absences = isErr(abs.body)
        ? null
        : (rowsOf(abs.body, 'absences')?.map((a) => ({ employeeId: String(a.employeeId ?? ''), status: String(a.status ?? '') })) ?? null);
      const claimRows = isErr(claims.body) ? null : (rowsOf(claims.body, 'claims')?.map(parseClaim) ?? null);
      let owed: Map<string, number> | null = null;
      let currency = '';
      if (!isErr(bal.body)) {
        const rows = rowsOf(bal.body, 'balances');
        const cur = (bal.body as { currency?: unknown }).currency;
        if (rows !== null && typeof cur === 'string') {
          owed = new Map(rows.map((r) => [String(r.employeeId), typeof r.owedBaseMinor === 'number' ? r.owedBaseMinor : 0]));
          currency = cur;
        }
      }
      const value = isErr(account.body) ? null : (account.body as { setting?: { value?: unknown } }).setting?.value;
      setSummary({
        employees,
        absences,
        claims: claimRows,
        owed,
        currency,
        owedTotal: owed === null ? null : [...owed.values()].reduce((sum, v) => sum + v, 0),
        payableAccount: typeof value === 'string' && value !== '' ? value : null,
      });
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId, tick]);

  return summary;
}

/** The claims of one person still in play (draft, waiting, approved and not paid). */
export function openClaimsOf(summary: PersonalSummary | null, employeeId: string): number {
  return summary?.claims?.filter((c) => c.employeeId === employeeId && OPEN_CLAIM_STATUSES.includes(c.status)).length ?? 0;
}
