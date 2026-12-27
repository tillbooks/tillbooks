/**
 * D243 R01, ONE read of the Kassenbuch for both layouts: the Kassen and their balances, the Gründe, the chosen
 * Kasse and period, the filters, the engine's book and the state of its days. The Kasse page holds it, so the
 * register and the month stay put when a person switches layout, and the header's download reads the same book.
 *
 * Every figure is the engine's: `cash_book` answers the rows and their running Saldo, a Kasse's balance is the
 * closing of its own book up to today, the day states come from `list_cash_days` and `list_cash_counts`.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import { useClient } from '../../../lib/client-context';
import { isErr, type Err } from '../../../lib/client';
import { useWorkspaceId } from '../../../app/workspace';
import { newIdempotencyKey } from '../../Payments/amount';
import {
  periodRange,
  todayIso,
  type CashBookDto,
  type CashCountDto,
  type CashDayDto,
  type CashReasonDto,
  type CashRegisterDto,
  type DirFilter,
  type PeriodKey,
  type SavedViewDto,
} from './model';

export interface CashBookState {
  registers: CashRegisterDto[];
  /** The closing balance up to today per Kasse id, as each Kasse's own book answers it. */
  balances: Record<string, number>;
  registerId: string;
  setRegisterId: (id: string) => void;
  reasons: CashReasonDto[];
  period: PeriodKey;
  setPeriod: (p: PeriodKey) => void;
  dir: DirFilter;
  setDir: (d: DirFilter) => void;
  query: string;
  setQuery: (q: string) => void;
  /** Direction or text is set: an empty book is the filtered-empty state. */
  filtered: boolean;
  clearFilters: () => void;
  book: CashBookDto | null;
  /** The book's own read, refused or failed. */
  error: Err | null;
  closedDays: ReadonlySet<string>;
  unconfirmedDays: ReadonlySet<string>;
  views: SavedViewDto[];
  applyView: (viewId: string) => void;
  saveView: (name: string) => Promise<boolean>;
  reload: () => void;
  /** Account number to its name, from the chart: a booking line names an account once (the owner rule). */
  accountNames: Readonly<Record<string, string>>;
  /** The latest count per Kasse id, over every Kasse (the tiles of layout C state each Kasse's last count). */
  lastCounts: Readonly<Record<string, LastCountDto>>;
}

export interface LastCountDto {
  businessDay: string;
  differenceMinor: number;
  confirmed: boolean;
}

/**
 * The chosen Kasse is ONE state for the whole page: every tab and both layouts read it, and it outlives a
 * reload of the page in the same browser tab (a per-viewer convenience; an unreadable storage just starts on
 * the standard Kasse).
 */
const PICK_KEY = (ws: string): string => `till.kasse.register.${ws}`;
function readPick(ws: string | null): string | null {
  if (ws === null) return null;
  try {
    return sessionStorage.getItem(PICK_KEY(ws));
  } catch {
    return null;
  }
}
function writePick(ws: string | null, id: string): void {
  if (ws === null) return;
  try {
    sessionStorage.setItem(PICK_KEY(ws), id);
  } catch {
    /* storage off: the pick lives for this page only */
  }
}

export function useCashBook(): CashBookState {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [registers, setRegisters] = useState<CashRegisterDto[]>([]);
  const [balances, setBalances] = useState<Record<string, number>>({});
  const [registerId, setRegisterIdState] = useState('default');
  const setRegisterId = useCallback(
    (id: string) => {
      setRegisterIdState(id);
      writePick(workspaceId, id);
    },
    [workspaceId],
  );
  const [accountNames, setAccountNames] = useState<Record<string, string>>({});
  const [lastCounts, setLastCounts] = useState<Record<string, LastCountDto>>({});
  const [reasons, setReasons] = useState<CashReasonDto[]>([]);
  const [period, setPeriod] = useState<PeriodKey>(todayIso().slice(0, 7));
  const [dir, setDir] = useState<DirFilter>('all');
  const [query, setQuery] = useState('');
  const [book, setBook] = useState<CashBookDto | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [days, setDays] = useState<CashDayDto[]>([]);
  const [counts, setCounts] = useState<CashCountDto[]>([]);
  const [views, setViews] = useState<SavedViewDto[]>([]);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    void (async () => {
      const [regs, rsn, vws, accs] = await Promise.all([
        client.call('list_cash_registers', { workspaceId }),
        client.call('list_cash_reasons', { workspaceId }),
        client.call('list_saved_views', { workspaceId, entityKind: 'journal_entry' }),
        client.call('list_accounts', { workspaceId }),
      ]);
      if (!live) return;
      if (!isErr(regs.body)) {
        const list = ((regs.body as { registers?: CashRegisterDto[] }).registers ?? []).filter((r) => !r.archived);
        setRegisters(list);
        const picked = readPick(workspaceId);
        const def = list.find((r) => r.id === picked) ?? list.find((r) => r.isDefault) ?? list[0];
        if (def !== undefined) setRegisterIdState(def.id);
      }
      if (!isErr(rsn.body)) setReasons(((rsn.body as { reasons?: CashReasonDto[] }).reasons ?? []).filter((r) => !r.archived));
      if (accs !== undefined && accs.body !== undefined && !isErr(accs.body)) {
        const list = (accs.body as { accounts?: { number?: string; name?: string }[] }).accounts ?? [];
        setAccountNames(Object.fromEntries(list.filter((a) => typeof a.number === 'string' && typeof a.name === 'string').map((a) => [a.number as string, a.name as string])));
      }
      if (!isErr(vws.body)) setViews(((vws.body as { savedViews?: SavedViewDto[] }).savedViews ?? []).filter((v) => v.filters['scope'] === 'cash_book'));
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId]);

  // Each Kasse's balance up to today: the closing of its own book (the tiles and the Kasse picker show it).
  useEffect(() => {
    if (workspaceId === null || registers.length === 0) return;
    let live = true;
    const today = todayIso();
    void Promise.all(registers.map((r) => client.call('cash_book', { workspaceId, registerId: r.id, from: today, to: today }))).then((res) => {
      if (!live) return;
      const next: Record<string, number> = {};
      res.forEach((x, i) => {
        const id = registers[i]?.id;
        if (id !== undefined && !isErr(x.body)) next[id] = (x.body as { closingMinor?: number }).closingMinor ?? 0;
      });
      setBalances(next);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, registers, tick]);

  // The last count of every Kasse (the tiles' third line): one read over all Kassen, newest day per Kasse.
  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    void client.call('list_cash_counts', { workspaceId }).then((res) => {
      if (!live || res === undefined || res.body === undefined || isErr(res.body)) return;
      const list = (res.body as { counts?: (LastCountDto & { registerId?: string })[] }).counts ?? [];
      const next: Record<string, LastCountDto> = {};
      for (const c of list) {
        if (typeof c.registerId !== 'string') continue;
        const prev = next[c.registerId];
        if (prev === undefined || c.businessDay >= prev.businessDay) next[c.registerId] = { businessDay: c.businessDay, differenceMinor: c.differenceMinor, confirmed: c.confirmed };
      }
      setLastCounts(next);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, tick]);

  const { from, to } = periodRange(period);
  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    void (async () => {
      const [res, dayRes, countRes] = await Promise.all([
        client.call('cash_book', {
          workspaceId,
          registerId,
          from,
          to,
          ...(dir !== 'all' ? { direction: dir } : {}),
          ...(query.trim() !== '' ? { text: query.trim() } : {}),
        }),
        client.call('list_cash_days', { workspaceId, registerId, from, to }),
        client.call('list_cash_counts', { workspaceId, registerId, from, to }),
      ]);
      if (!live) return;
      if (isErr(res.body)) {
        setError(res.body);
        setBook(null);
      } else {
        setError(null);
        setBook(res.body as unknown as CashBookDto);
      }
      // `list_cash_days` answers the closed days and the reopened ones apart (GeBüV Art. 7).
      const dayBody = dayRes.body as { closed?: CashDayDto[]; open?: CashDayDto[] };
      setDays(isErr(dayRes.body) ? [] : [...(dayBody.closed ?? []), ...(dayBody.open ?? [])]);
      setCounts(isErr(countRes.body) ? [] : ((countRes.body as { counts?: CashCountDto[] }).counts ?? []));
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId, registerId, from, to, dir, query, tick]);

  const closedDays = useMemo(() => new Set(days.filter((d) => d.closed).map((d) => d.businessDay)), [days]);
  const unconfirmedDays = useMemo(() => new Set(counts.filter((c) => !c.confirmed).map((c) => c.businessDay)), [counts]);

  const applyView = (viewId: string) => {
    const v = views.find((x) => x.viewId === viewId);
    if (v === undefined) return;
    const f = v.filters;
    if (typeof f['registerId'] === 'string' && registers.some((r) => r.id === f['registerId'])) setRegisterId(f['registerId']);
    if (typeof f['period'] === 'string') setPeriod(f['period']);
    setDir(f['direction'] === 'in' || f['direction'] === 'out' ? f['direction'] : 'all');
    setQuery(typeof f['text'] === 'string' ? f['text'] : '');
  };

  const saveView = async (name: string): Promise<boolean> => {
    if (workspaceId === null || name.trim() === '') return false;
    const filters: Record<string, unknown> = {
      scope: 'cash_book',
      registerId,
      period,
      from,
      to,
      ...(dir !== 'all' ? { direction: dir } : {}),
      ...(query.trim() !== '' ? { text: query.trim() } : {}),
    };
    const res = await client.call('create_saved_view', { workspaceId, entityKind: 'journal_entry', name: name.trim(), filters, idempotencyKey: newIdempotencyKey() });
    if (isErr(res.body)) return false;
    const created = (res.body as { savedView?: SavedViewDto }).savedView;
    if (created !== undefined) setViews((vs) => [...vs, created]);
    return true;
  };

  return {
    registers,
    balances,
    registerId,
    setRegisterId,
    reasons,
    period,
    setPeriod,
    dir,
    setDir,
    query,
    setQuery,
    filtered: dir !== 'all' || query.trim() !== '',
    clearFilters: () => {
      setDir('all');
      setQuery('');
    },
    book,
    error,
    closedDays,
    unconfirmedDays,
    views,
    applyView,
    saveView,
    reload,
    accountNames,
    lastCounts,
  };
}
