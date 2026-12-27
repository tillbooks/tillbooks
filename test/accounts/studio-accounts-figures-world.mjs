/**
 * The one world behind `app/src/surfaces/Accounts/accounts-figures.fixture.json` (audit point accounts-2): the Konten
 * page's Soll, Haben and Saldo, its sums and the entries below a row.
 *
 * Shared by the capture script and by the drift guard, like its sibling for `list_accounts`, so the fixture is a
 * recording. Beside the engine's answers it records `journal`: every posted line of the company, read straight from
 * the journal tables. The Studio suite adds those up itself and holds every figure on the page against the result, so
 * a sum the page gets wrong cannot agree with its own source.
 *
 * SYNTHETIC BY CONSTRUCTION, and awkward on purpose: a fiscal year that starts in July, balances carried in, odd
 * Rappen, a EUR entry (the books hold francs), a draft, an entry dated after today, an account archived with its
 * balance, more entries on 1020 than the page lists, and a second company in the same file.
 */

import assert from 'node:assert/strict';

import { computeGeneralLedger, computeTrialBalance } from '../../dist/core/reports/index.js';
import { archiveAccount, listAccounts } from '../../dist/core/accounts/index.js';
import { post, seedBooks, secondWorkspace, setup } from '../reports/support.mjs';

export const TODAY = '2026-12-22';
export const FISCAL_YEAR_START = '07-01';
export const WINDOW = { periodStart: '2026-07-01', periodEnd: TODAY };

const okOf = (result, what) => {
  assert.equal(result.ok, true, `${what}: ${JSON.stringify(result)}`);
  return result;
};

export function liveAccountsFigures() {
  const t = setup({ at: `${TODAY}T09:00:00.000Z` });
  const { db } = t.store;
  db.prepare('UPDATE workspace SET fiscal_year_start = ? WHERE id = ?').run(FISCAL_YEAR_START, t.workspaceId);
  // The first quarter lies in the year before, so all of it reaches the page as the opening.
  seedBooks(t);

  for (let i = 0; i < 12; i += 1) {
    const amount = 12345 + i * 1717;
    const out = i % 3 === 2;
    post(t, {
      date: `2026-${String(7 + Math.floor(i / 3)).padStart(2, '0')}-${String(3 + i).padStart(2, '0')}`,
      key: `year-${String(i)}`,
      ref: `B-${String(100 + i)}`,
      description: out ? `Büromaterial ${String(i)}` : `Beratung ${String(i)}`,
      lines: out
        ? [{ n: '6500', debit: amount }, { n: '1020', credit: amount }]
        : [{ n: '1020', debit: amount }, { n: '3400', credit: amount }],
    });
  }
  post(t, {
    date: '2026-11-30',
    key: 'eur',
    description: 'Lieferant in EUR',
    currency: 'EUR',
    fxRate: '0.9437',
    lines: [{ n: '4200', debit: 33333 }, { n: '2000', credit: 33333 }],
  });
  post(t, { date: TODAY, key: 'today', description: 'Verkauf heute', lines: [{ n: '1100', debit: 1 }, { n: '3200', credit: 1 }] });
  post(t, { date: '2026-12-31', key: 'later', description: 'Miete Januar', lines: [{ n: '6000', debit: 777700 }, { n: '1020', credit: 777700 }] });

  // 1000 leaves the chart with its balance, 1060 with nothing.
  okOf(archiveAccount(t.ctx, { accountId: t.acc('1000') }), 'archive 1000');
  okOf(archiveAccount(t.ctx, { accountId: t.acc('1060') }), 'archive 1060');

  const neighbour = secondWorkspace(t);
  post({ ...t, ctx: neighbour.ctx, acc: neighbour.acc }, { date: '2026-08-01', key: 'n', description: 'Nachbar', lines: [{ n: '1020', debit: 999999 }, { n: '3400', credit: 999999 }] });

  const accounts = okOf(listAccounts(t.ctx, { includeArchived: true }), 'list_accounts').accounts;
  const trial = okOf(computeTrialBalance(t.ctx, WINDOW), 'trial_balance');
  assert.equal(trial.reconciles, true);
  const ledgers = {};
  for (const { account } of trial.rows) {
    ledgers[account.id] = okOf(computeGeneralLedger(t.ctx, { accountId: account.id, ...WINDOW }), `general_ledger ${account.number}`);
  }
  const journal = db
    .prepare(
      `SELECT l.account_id AS accountId, l.entry_id AS entryId, e.date AS date, l.base_debit_minor AS debitMinor, l.base_credit_minor AS creditMinor
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.status = 'posted' ORDER BY e.date, e.created_at, e.id, l.rowid`,
    )
    .all(t.workspaceId)
    .map((row) => ({ ...row }));
  return { today: TODAY, fiscalYearStart: FISCAL_YEAR_START, accounts, trial, ledgers, journal };
}
