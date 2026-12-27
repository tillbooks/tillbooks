/** What the page's own suites share: a canned engine in the shape of `review_checks`, and the page around it. Invented data. */
import { act, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { WorkspaceProvider, useWorkspace } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore, type PrefValue } from '../../lib/prefs';
import Review from './index';

export type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse | Promise<RestResponse>)>;
export const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
export const reject = (error: string, more: Record<string, unknown> = {}, status = 422): RestResponse => ({ status, body: { ok: false, error, ...more } });

const account = (number: string, name: string, more = 0) => ({ accountId: `acc_${number}`, number, name, more });

/** One entry as `review_checks` answers it; `over` changes what a case is about. */
export function entry(id: string, over: Record<string, unknown> = {}) {
  return {
    entryId: id,
    number: id.replace(/\D/g, '') || null,
    date: '2026-11-15',
    ref: null,
    description: `Buchung ${id}`,
    source: 'manual',
    debitAccount: account('6500', 'Büromaterial'),
    creditAccount: account('1020', 'Bankkonto'),
    taxCodes: [],
    totalMinor: 10000,
    receipt: { count: 1, needed: true, fileIds: ['f1'] },
    supplier: null,
    status: 'open',
    reversed: false,
    note: null,
    reasons: [] as Record<string, unknown>[],
    seen: `seen-${id}`,
    ...over,
  };
}
export type Entry = ReturnType<typeof entry>;
export const noReceipt = { receipt: { count: 0, needed: true, fileIds: [] }, reasons: [{ check: 'receipt' }] };

export const checks = (entries: Entry[], over: Record<string, unknown> = {}) =>
  ok({ period: '2026-11', periodStart: '2026-11-01', periodEnd: '2026-11-30', checks: { receipt: true, account: true, tax: true, round: true, duplicate: true }, roundFromMinor: 100000, entries, ...over });

const LINES = [
  { id: 'l1', account: 'acc_6500', baseDebit: 10000, baseCredit: 0, taxCode: null },
  { id: 'l2', account: 'acc_1020', baseDebit: 0, baseCredit: 10000, taxCode: null },
];

const SUPPORT: Canned = {
  get_company_profile: ok({ profile: { baseCurrency: 'CHF' } }),
  list_period_locks: ok({ locks: [] }),
  list_accounts: ok({ accounts: [{ id: 'acc_6500', number: '6500', name: 'Büromaterial' }, { id: 'acc_1020', number: '1020', name: 'Bankkonto' }] }),
  get_entry: ok({ entry: { id: 'x' }, lines: LINES, notes: [] }),
  list_members: ok({ members: [] }),
};

export type Call = { action: string; input: Record<string, unknown> };

export function transportOf(canned: Canned): { transport: Transport; calls: Call[]; of: (action: string) => Record<string, unknown>[] } {
  const all: Canned = { ...SUPPORT, ...canned };
  const calls: Call[] = [];
  return {
    calls,
    of: (action) => calls.filter((c) => c.action === action).map((c) => c.input),
    transport: async (action, input) => {
      calls.push({ action, input });
      const hit = all[action];
      if (hit === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
      return typeof hit === 'function' ? hit(input) : hit;
    },
  };
}

function caps(held: readonly string[]): Capabilities {
  return {
    whoami: { actor: 'studio', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'custom', capabilities: [...held] },
    can: (capability) => held.includes(capability),
    refresh: () => undefined,
  };
}

let set: ((id: string) => void) | null = null;
function Switcher() {
  set = useWorkspace().setWorkspaceId;
  return null;
}
/** Put another workspace on the screen. */
export const switchTo = (id: string): void => act(() => set?.(id));

export function renderReview(transport: Transport, { held = null, workspaceId = 'ws_a', prefs = {}, path = '/review' }: { held?: readonly string[] | null; workspaceId?: string | null; prefs?: Record<string, PrefValue>; path?: string } = {}) {
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [key, value] of Object.entries(prefs)) store.seed(key, value);
  const page = (
    <MemoryRouter initialEntries={[path]}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          <Switcher />
          <TillClientProvider client={new TillClient(transport)}>
            <PrefsProvider store={store}>
              <Review />
            </PrefsProvider>
          </TillClientProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </MemoryRouter>
  );
  return render(held === null ? page : <CapabilitiesContext.Provider value={caps(held)}>{page}</CapabilitiesContext.Provider>);
}

/** An engine that keeps what was approved, flagged and arrived, for the cases that act and read again. */
export function livingEngine(start: Entry[], more: Canned = {}) {
  let entries = start;
  const change = (id: unknown, over: Record<string, unknown>) => {
    entries = entries.map((e) => (e.entryId === id ? { ...e, ...over } : e));
    return ok();
  };
  const engine = transportOf({
    review_checks: () => checks(entries),
    approve_entry: (i) => change(i.entryId, { status: 'approved' }),
    flag_entry: (i) => change(i.entryId, { status: 'flagged' }),
    unflag_entry: (i) => change(i.entryId, { status: 'open' }),
    comment_entry: () => ok({ reviewId: 'n1' }),
    withdraw_note: () => ok({ changed: true }),
    approve_entries: (i) => {
      const asked = i.entries as { entryId: string; seen: string }[];
      const approved = asked.filter((a) => entries.some((e) => e.entryId === a.entryId && e.seen === a.seen));
      for (const a of approved) change(a.entryId, { status: 'approved' });
      const skipped = asked.filter((a) => !approved.includes(a)).map((a) => ({ entryId: a.entryId, reason: 'changed' }));
      return ok({ approvedCount: approved.length, approved: approved.map((a) => a.entryId), skipped });
    },
    ...more,
  });
  return { ...engine, set: (next: (now: Entry[]) => Entry[]) => { entries = next(entries); } };
}
