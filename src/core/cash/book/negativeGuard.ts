/**
 * D243 R01 ka-book-negative, EVERY DOOR: under `cash.negative_balance=refuse` no posting may make a Kasse close below
 * zero on its date or any later day, whichever verb posts it (a supplier paid in cash, a plain journal entry, a
 * payment, a bank line), not only the Kasse's own verbs. "Minussaldi ... naturgemäss nicht möglich" (BVGer
 * A-5892/2018 E. 3.1; BVGer A-3376/2014 E. 4.4.2: they point to a grossly deficient cash book). A registered posting
 * guard (`../../ledger/postingGuards.ts`): the rule lives here, A02 and the other modules are not touched.
 *
 * Under `warn` (the default, k4) and `off` it says nothing: a warning cannot travel through a guard, and the Kasse's
 * own verbs already warn. A reversal always books (it is the only way to correct an entry, and refusing it would
 * leave the wrong entry standing); a day it leaves negative shows in `cash_negative_days`.
 *
 * A READ, cheap when silent: one settings read, then only for postings with a line on a live Kasse's account.
 * §H-TENANT: the registers and the balances are this workspace's.
 */
import type { WorkspaceContext } from '../../context.js';
import { err } from '../../result.js';
import { getSetting } from '../../settings/settings.js';
import { registerPostingGuard } from '../../ledger/postingGuards.js';
import type { PostingGuardInput } from '../../ledger/postingGuards.js';
import { listRegisters } from '../registers.js';
import { wouldGoNegative } from './balance.js';

export function negativeCashGuard(ctx: WorkspaceContext, input: PostingGuardInput) {
  if (input.source === 'reversal' || input.reversesEntryId !== undefined) return undefined;
  if (getSetting<string>(ctx, 'cash.negative_balance') !== 'refuse') return undefined;
  const net = new Map<string, number>();
  for (const l of input.lines) net.set(l.account, (net.get(l.account) ?? 0) + (l.debit ?? 0) - (l.credit ?? 0));
  if (![...net.values()].some((v) => v < 0)) return undefined;
  for (const r of listRegisters(ctx)) {
    const delta = net.get(r.ledgerAccountId);
    if (delta === undefined || delta >= 0 || r.archived) continue;
    const check = wouldGoNegative(ctx, r, input.date, delta);
    if (check.negative) {
      return err('cash_would_go_negative', { registerId: r.id, date: check.firstDate, balanceMinor: check.balanceMinor, setting: 'cash.negative_balance' });
    }
  }
  return undefined;
}

registerPostingGuard('cash_negative_balance', negativeCashGuard);
