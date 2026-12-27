/**
 * D243 R02, the Kasse's checks for the G22 checklists (ka-close-month: template `kasse_monat`; ka-count-year-end:
 * template `kasse_jahr`), evaluated by `../../checklists/checks.ts` through `evaluateCashCheck`. Pure reads over
 * this workspace's Kassen (§H-TENANT). A Kasse is "in use" in a period when it is stored or its account moved in it;
 * a book that never uses a Kasse passes every check (nothing changes for it, U3). D248: only a STANDING count (not
 * reversed, `./standing.ts`) counts; a reversed count counted nothing.
 */
import type { WorkspaceContext } from '../../context.js';
import { listRegisters } from '../registers.js';
import type { CashRegister } from '../registers.js';
import { cashSetting } from '../settings.js';
import { cashBalanceAt } from '../book/balance.js';
import { movementDays, previousDay } from './day.js';
import { latestDayEvent } from './state.js';
import { standingCountsBetween } from './standing.js';

export const CASH_CHECK_KEYS = ['cash_days_closed', 'cash_never_negative', 'cash_counted', 'cash_year_end_counted'] as const;
export type CashCheckKey = (typeof CASH_CHECK_KEYS)[number];

export interface CashCheckResult {
  readonly passed: boolean;
  readonly count: number;
  readonly detail: Readonly<Record<string, unknown>>;
}

function inUse(ctx: WorkspaceContext, from: string, to: string): CashRegister[] {
  return listRegisters(ctx).filter((r) => !r.implicit || movementDays(ctx, r.ledgerAccountId, from, to).length > 0);
}


export function evaluateCashCheck(ctx: WorkspaceContext, key: CashCheckKey, period: { periodStart: string; periodEnd: string }): CashCheckResult {
  const { periodStart: from, periodEnd: to } = period;
  const registers = inUse(ctx, from, to);
  switch (key) {
    case 'cash_days_closed': {
      if (String(cashSetting<string>(ctx, 'cash.day_close')) === 'off') return { passed: true, count: 0, detail: { notInUse: true } };
      const open: { registerId: string; day: string }[] = [];
      for (const r of registers) {
        if (r.implicit) continue;
        const everClosed = ctx.store.db.prepare(`SELECT 1 FROM cash_day_event WHERE workspace_id = ? AND register_id = ? AND action = 'close' LIMIT 1`).get(ctx.workspaceId, r.id);
        if (everClosed === undefined) continue; // the day close is not in use on this Kasse
        for (const d of movementDays(ctx, r.ledgerAccountId, from, to)) if (latestDayEvent(ctx, r.id, d)?.action !== 'close') open.push({ registerId: r.id, day: d });
      }
      return { passed: open.length === 0, count: open.length, detail: { open } };
    }
    case 'cash_never_negative': {
      const negative: { registerId: string; day: string; balanceMinor: number }[] = [];
      for (const r of registers) {
        const days = [previousDay(from), ...movementDays(ctx, r.ledgerAccountId, from, to)];
        for (const d of days) {
          const bal = cashBalanceAt(ctx, r, d);
          if (bal < 0) negative.push({ registerId: r.id, day: d, balanceMinor: bal });
        }
      }
      return { passed: negative.length === 0, count: negative.length, detail: { negative } };
    }
    case 'cash_counted': {
      const uncounted = registers.filter((r) => r.implicit || standingCountsBetween(ctx, r.id, from, to).length === 0).map((r) => r.id);
      return { passed: uncounted.length === 0, count: uncounted.length, detail: { uncounted } };
    }
    case 'cash_year_end_counted': {
      const missing = registers
        .filter((r) => r.implicit || !standingCountsBetween(ctx, r.id, to, to).some((c) => c.protocolFileId !== null))
        .map((r) => r.id);
      return { passed: missing.length === 0, count: missing.length, detail: { missing, day: to } };
    }
  }
}
