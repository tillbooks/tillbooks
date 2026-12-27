/**
 * The figures of the Konten page (audit point accounts-2): the engine's Saldenbilanz (`trial_balance`) of the year to
 * date, keyed by account, and the sums the group rows show.
 *
 * Nothing here decides an amount: every row is the engine's own figure, a group is the plain sum of the rows that
 * belong to it, and signs stay the ledger's (debit-positive), so a balance here is the one the Saldenbilanz and the
 * Kontoblatt print. Integer Rappen throughout.
 */
import type { TillClient, Err } from '../../lib/client';
import { isErr } from '../../lib/client';
import { formatMoney } from '../../i18n';
import { defaultPeriod, parseGeneralLedger, parseTrialBalance, type GeneralLedgerView, type LedgerLine } from '../Reports/model';

export interface Figures {
  openingMinor: number;
  debitMinor: number;
  creditMinor: number;
  closingMinor: number;
}

export interface YearFigures {
  from: string;
  to: string;
  currency: string;
  byAccount: ReadonlyMap<string, Figures>;
  /** The result of earlier years nobody closed yet (D331): a line of the equity without an account. null: none. */
  priorYears: Figures | null;
  /** The engine's own check over the same window; false is said on the page, never hidden. */
  reconciles: boolean;
}

/** `none`: not readable for this person, or a book without a chart. The page then stands without figures. */
export type FiguresRead = { state: 'none' } | { state: 'failed'; error: Err } | { state: 'ready'; figures: YearFigures };

const ZERO: Figures = { openingMinor: 0, debitMinor: 0, creditMinor: 0, closingMinor: 0 };

/** An account the Saldenbilanz leaves out moved nothing and holds nothing: that is zero, not unknown. */
export function figuresOf(figures: YearFigures, accountId: string): Figures {
  return figures.byAccount.get(accountId) ?? ZERO;
}

/** Any of the four figures, not the Saldo alone: an account that moved and ended at zero carries amounts. */
export function hasAmount(f: Figures): boolean {
  return f.openingMinor !== 0 || f.debitMinor !== 0 || f.creditMinor !== 0 || f.closingMinor !== 0;
}

export function sumFigures(list: readonly Figures[]): Figures {
  return list.reduce(
    (sum, f) => ({
      openingMinor: sum.openingMinor + f.openingMinor,
      debitMinor: sum.debitMinor + f.debitMinor,
      creditMinor: sum.creditMinor + f.creditMinor,
      closingMinor: sum.closingMinor + f.closingMinor,
    }),
    ZERO,
  );
}

/** An amount without its currency: the page head names the currency once. */
export function amountText(minor: number, currency: string): string {
  return formatMoney(minor, currency).slice(currency.length + 1);
}

/** A refusal leaves the page without figures; anything else that went wrong is said. */
function unread(resp: { status: number; body: Err }): FiguresRead {
  const { error } = resp.body;
  return error === 'permission_denied' || resp.status === 403 || error === 'needs_chart' ? { state: 'none' } : { state: 'failed', error: resp.body };
}

/**
 * The Saldenbilanz of the fiscal year to date, the window the Berichte open with. Without the company's own year start
 * there is no window: a January nobody set would show the figures of the wrong year.
 */
export async function readYearFigures(client: TillClient, workspaceId: string): Promise<FiguresRead> {
  const profileResp = await client.call('get_company_profile', { workspaceId });
  if (isErr(profileResp.body)) return unread({ status: profileResp.status, body: profileResp.body });
  const profile = profileResp.body.profile as Record<string, unknown> | undefined;
  const { from, to } = defaultPeriod(typeof profile?.fiscalYearStart === 'string' ? profile.fiscalYearStart : '01-01');
  const resp = await client.call('trial_balance', { workspaceId, periodStart: from, periodEnd: to });
  if (isErr(resp.body)) return unread({ status: resp.status, body: resp.body });
  const view = parseTrialBalance(resp.body as Record<string, unknown>);
  if (view === null) return { state: 'failed', error: { ok: false, error: 'unexpected_error' } };
  return {
    state: 'ready',
    figures: {
      from: view.period.start,
      to: view.period.end,
      currency: view.baseCurrency,
      byAccount: new Map(view.rows.map((row) => [row.account.id, row])),
      priorYears: view.priorYears ?? null,
      reconciles: view.reconciles,
    },
  };
}

/** One line of the Kontoblatt with its Belegnummer. */
export type EntryLine = Omit<LedgerLine, 'number'> & { number: string | null; key: string };

export interface AccountLedger {
  view: GeneralLedgerView;
  lines: EntryLine[];
}

/** The Kontoblatt of one account over the same window; every running balance is the engine's. */
export async function readLedger(
  client: TillClient,
  workspaceId: string,
  accountId: string,
  window: { from: string; to: string },
): Promise<AccountLedger | Err> {
  const resp = await client.call('general_ledger', { workspaceId, accountId, periodStart: window.from, periodEnd: window.to });
  if (isErr(resp.body)) return resp.body;
  const body = resp.body as Record<string, unknown>;
  const view = parseGeneralLedger(body);
  if (view === null) return { ok: false, error: 'unexpected_error' };
  const raw = body.lines as { number?: unknown }[];
  return {
    view,
    lines: view.lines.map((line, i) => {
      const number = raw[i]?.number;
      return { ...line, number: typeof number === 'string' ? number : null, key: `${line.entryId}-${String(i)}` };
    }),
  };
}
