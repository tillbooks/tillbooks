/**
 * The guided first start's own state (pick B, 23.12.2026): whether this start is guided, which company it sets up, where
 * the person is, and what the agent brought in meanwhile. `FirstRun` draws it. The place to come back to is the engine's
 * (`get_onboarding_progress`), so another browser opens there too; what was brought in is this browser's (`guided.ts`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { isErr, type TillClient } from '../../lib/client';
import type { AgentRowMode, FirstRunShape } from '../../../../src/core/onboarding/firstRunSettings.js';
import { AGENT_ROW_KEY, FIRST_RUN_SHAPE_KEY, SETUP_SOURCES_KEY, STEPS_AFTER_CREATE_KEY } from '../../../../src/core/onboarding/firstRunSettings.js';
import { markOpen, unfinishedStart } from '../../lib/unfinished-start';
import { programsOf, type Program } from './GuidedSteps';
import {
  NOTHING,
  POINTER,
  STEP_ORDER,
  dataWhole,
  recall,
  remember,
  stepOfPointer,
  useAgent,
  type AgentMade,
  type AgentSeen,
  type GuidedStep,
  type MadeByAgent,
  type Memory,
} from './guided';

export interface Company {
  workspaceId: string;
  name: string;
}
/** The agent's bank account that waits for a yes: a new book asks before an agent opens one (its dial). */
export interface Proposed {
  actionId: string;
  iban: string;
  /** Everything a yes would register beside the IBAN. */
  name: string;
  currency: string;
  /** «1020 Bankkonto», the account of the chart it books on. */
  ledger: string;
  /** A QR-IBAN only receives (QR-IID 30000 to 31999). */
  receiveOnly: boolean;
  /** False: it says more than this line shows, or it is not the one shown first; it is then read where proposals are decided. */
  plain: boolean;
}
const PROPOSAL_FIELDS = new Set(['workspaceId', 'name', 'iban', 'currency', 'ledgerAccountId', 'idempotencyKey']);
const text = (x: unknown): string => (typeof x === 'string' ? x : '');
interface Settings {
  shape: FirstRunShape;
  agentRow: AgentRowMode;
  offer: boolean;
  sources: readonly string[];
}
const DEFAULTS: Settings = { shape: 'auto', agentRow: 'shown', offer: true, sources: [] };
/** Shorter than this the person never left, and «Zuletzt …» would only say so. */
const AWAY_MS = 30 * 60 * 1000;

export interface GuidedStart {
  /** Null until known: a start that turns out guided never flashes the other screen. */
  guided: boolean | null;
  shape: FirstRunShape;
  agentRow: AgentRowMode;
  offer: boolean;
  step: GuidedStep;
  company: Company | null;
  memory: Memory;
  programs: readonly Program[];
  agent: AgentSeen | null;
  madeByAgent: MadeByAgent | null;
  /** When the person was last here, shown until they go on. */
  lastSeen: string | null;
  done: (step: GuidedStep) => boolean;
  setMemory: (next: (m: Memory) => Memory) => void;
  go: (step: GuidedStep) => void;
  /** «Anlegen» made the company: the steps go on with it. */
  begin: (company: Company, kind: string, like: Company | null) => void;
  finish: () => Promise<void>;
  /** Take back the bank account the agent made: the refusal when it could not. */
  takeBack: () => Promise<unknown>;
  proposed: Proposed | null;
  /** The person's yes to it; the refusal when it could not. */
  accept: () => Promise<unknown>;
  /** Drops the proposal shown, with the reason the agent reads. */
  reject: (reason: string) => Promise<unknown>;
}

const setting = (body: unknown): unknown => (isErr(body as never) ? undefined : (body as { setting?: { value?: unknown } }).setting?.value);

export function useGuidedStart(client: TillClient, known: { settled: boolean; companies: readonly Company[]; workspaceId: string | null }, adopt: (workspaceId: string | null) => void): GuidedStart {
  const { settled, companies, workspaceId } = known;
  const [settings, setSettings] = useState<Settings>(DEFAULTS);
  const [guided, setGuided] = useState<boolean | null>(null);
  const [company, setCompany] = useState<Company | null>(null);
  const [step, setStep] = useState<GuidedStep>('company');
  const [memory, keep] = useState<Memory>(NOTHING);
  const [all, setAll] = useState<unknown>(null);
  const [lastSeen, setLastSeen] = useState<string | null>(null);
  const decided = useRef(false);
  const now = useRef({ company, step, memory, companies, workspaceId });
  now.current = { company, step, memory, companies, workspaceId };

  // Decided once per visit: a company made on this very screen never turns it into another one.
  useEffect(() => {
    if (!settled || decided.current) return;
    decided.current = true;
    const open = companies.find((c) => c.workspaceId === workspaceId);
    if (companies.length === 0 || open === undefined) {
      setGuided(companies.length === 0);
      return;
    }
    const read = async (key: string): Promise<unknown> => setting((await client.call('settings_get', { workspaceId: open.workspaceId, key })).body);
    void Promise.all([
      read(FIRST_RUN_SHAPE_KEY),
      read(AGENT_ROW_KEY),
      read(STEPS_AFTER_CREATE_KEY),
      read(SETUP_SOURCES_KEY),
      client.call('get_onboarding_progress', { workspaceId: open.workspaceId }),
    ]).then(([shape, row, after, sources, progress]) => {
      const next: Settings = {
        shape: shape === 'steps' || shape === 'doors' || shape === 'today' ? shape : 'auto',
        agentRow: row === 'folded' || row === 'hidden' ? row : 'shown',
        offer: after !== 'skip',
        sources: typeof sources === 'string' && sources !== '' ? sources.split(',') : [],
      };
      setSettings(next);
      const kept = isErr(progress.body) ? null : (progress.body as unknown as { progress?: { step?: unknown; completedAt?: unknown; updatedAt?: unknown } | null }).progress;
      // Opening the company redraws this page; it may ask before the engine has the first pointer.
      const at = stepOfPointer(kept?.step) ?? (kept === null && unfinishedStart() === open.workspaceId ? 'data' : null);
      if (at !== null && (kept?.completedAt ?? null) === null) {
        setCompany(open);
        setStep(at);
        keep(recall(open.workspaceId));
        if (typeof kept?.updatedAt === 'string' && Date.now() - Date.parse(kept.updatedAt) > AWAY_MS) setLastSeen(kept.updatedAt);
        setGuided(true);
        return;
      }
      setGuided(next.shape === 'steps' || (next.shape === 'auto' && at !== null));
    });
  }, [client, settled, companies, workspaceId]);

  useEffect(() => {
    if (guided !== true) return;
    void client.call('migration_list_source_adapters', {}).then((r) => {
      if (!isErr(r.body)) setAll(r.body);
    });
  }, [client, guided]);
  const programs = useMemo(() => (all === null ? [] : programsOf(all, settings.sources)), [all, settings.sources]);

  const save = useCallback((of: string, m: Memory): void => {
    keep(m);
    remember(of, m);
  }, []);
  const setMemory = useCallback(
    (next: (m: Memory) => Memory): void => {
      const { company: c, memory: m } = now.current;
      const made = next(m);
      // Several files are read one after the other: each sees what the one before it left.
      now.current.memory = made;
      if (c !== null) save(c.workspaceId, made);
    },
    [save],
  );

  const point = useCallback(
    (of: string, at: GuidedStep, completed = false): Promise<unknown> =>
      at === 'company' ? Promise.resolve() : client.call('advance_onboarding_step', { workspaceId: of, path: 'fresh', step: POINTER[at], ...(completed ? { completed: true } : {}) }),
    [client],
  );
  const show = useCallback(
    (of: string, at: GuidedStep): void => {
      setStep(at);
      setLastSeen(null);
      void point(of, at);
    },
    [point],
  );
  const go = (at: GuidedStep): void => {
    setMemory((m) => (m.byAgent === null ? m : { ...m, byAgent: null }));
    if (company !== null) show(company.workspaceId, at);
  };

  const enter = useCallback(
    (made: Company, of: Partial<Memory>): void => {
      now.current.company = made;
      setCompany(made);
      now.current.memory = { ...NOTHING, ...of };
      save(made.workspaceId, now.current.memory);
      markOpen(made.workspaceId);
      adopt(made.workspaceId);
      show(made.workspaceId, 'data');
    },
    [adopt, save, show],
  );
  const begin = (made: Company, kind: string, like: Company | null): void => {
    enter(made, { kind, like });
  };

  const heard = useCallback(
    async (m: AgentMade): Promise<void> => {
      if (now.current.company !== null) return;
      const like = now.current.companies.find((c) => c.workspaceId === now.current.workspaceId) ?? null;
      const { body } = await client.call('list_workspaces', {});
      const list = isErr(body) ? [] : ((body as { workspaces?: Company[] }).workspaces ?? []);
      const made = list.find((w) => w.workspaceId === m.workspaceId);
      if (made === undefined || now.current.company !== null) return;
      enter({ workspaceId: made.workspaceId, name: made.name }, { like, byAgent: { what: 'company', name: made.name, ref: made.workspaceId } });
    },
    [client, enter],
  );
  const { agent } = useAgent(client, guided === true && settings.agentRow !== 'hidden', (m) => void heard(m));

  // A bank account the agent made for this very company, also while the page was away: said once, and the step is done.
  useEffect(() => {
    const m = company === null ? undefined : agent?.made.find((x) => x.verb === 'create_bank_account' && x.workspaceId === company.workspaceId && !memory.heard.includes(x.ref));
    if (company === null || m === undefined) return;
    const free = memory.bank === null;
    setMemory((x) => ({ ...x, heard: [...x.heard, m.ref] }));
    if (!free) return;
    void client.call('get_bank_account', { workspaceId: company.workspaceId, bankAccountId: m.ref }).then(({ body }) => {
      if (isErr(body) || now.current.memory.bank !== null) return;
      const iban = (body as { bankAccount?: { iban?: unknown } }).bankAccount?.iban;
      const name = typeof iban === 'string' ? iban : '';
      setMemory((x) => ({ ...x, bank: { bankAccountId: m.ref, iban: name, lines: null }, byAgent: { what: 'bank', name, ref: m.ref } }));
      if (now.current.step === 'bank') show(company.workspaceId, 'done');
    });
  }, [agent, client, company, memory, setMemory, show]);

  const [proposed, setProposed] = useState<Proposed | null>(null);
  const shownFirst = useRef<string | null>(null);
  /** An answer already under way when it was rejected still lists it: it does not come back. */
  const rejected = useRef(new Set<string>());
  const waits = company !== null && memory.bank === null ? company.workspaceId : null;
  // The agent's row is asked for every few seconds; whether it proposed something is asked with it.
  useEffect(() => {
    if (waits === null || agent === null) {
      setProposed(null);
      return undefined;
    }
    let live = true;
    void client.call('list_drafted_actions', { workspaceId: waits, status: 'pending' }).then(({ body }) => {
      if (!live || isErr(body)) return;
      const rows = (body as { actions?: { actionId: string; actionTool: string; payload?: Record<string, unknown> }[] }).actions ?? [];
      const row = rows.find((r) => !rejected.current.has(r.actionId) && r.actionTool === 'create_bank_account' && typeof r.payload?.iban === 'string');
      if (row === undefined) {
        setProposed(null);
        return;
      }
      void client.call('list_accounts', { workspaceId: waits }).then((chart) => {
        if (!live || rejected.current.has(row.actionId)) return;
        const p = row.payload ?? {};
        const accounts = isErr(chart.body) ? [] : ((chart.body as { accounts?: { id: string; number: string; name: string }[] }).accounts ?? []);
        const on = accounts.find((a) => a.id === p.ledgerAccountId);
        const iban = text(p.iban).replace(/\s+/g, '');
        // The engine makes a CHF account of a proposal without a currency.
        const currency = p.currency === undefined || p.currency === null ? 'CHF' : text(p.currency);
        shownFirst.current ??= row.actionId;
        setProposed({
          actionId: row.actionId,
          iban,
          name: text(p.name),
          currency,
          ledger: on === undefined ? '' : `${on.number} ${on.name}`,
          receiveOnly: /^(CH|LI)\d{2}3[01]\d{3}/i.test(iban),
          plain: shownFirst.current === row.actionId && on !== undefined && text(p.name) !== '' && currency !== '' && Object.keys(p).every((k) => PROPOSAL_FIELDS.has(k)),
        });
      });
    });
    return () => {
      live = false;
    };
  }, [agent, client, waits]);
  const accept = async (): Promise<unknown> => {
    if (proposed === null || !proposed.plain || company === null) return null;
    const { body } = await client.call('approve_drafted_action', { workspaceId: company.workspaceId, actionId: proposed.actionId });
    if (isErr(body)) return body;
    const ref = (body as { result?: { bankAccountId?: unknown } }).result?.bankAccountId;
    shownFirst.current = null;
    if (typeof ref === 'string') setMemory((m) => ({ ...m, bank: { bankAccountId: ref, iban: proposed.iban, lines: null }, byAgent: { what: 'bank', name: proposed.iban, ref }, heard: [...m.heard, ref] }));
    setProposed(null);
    show(company.workspaceId, 'done');
    return null;
  };

  /** «Ablehnen» drops the proposal shown, never one that came in between, and never one this line does not show whole. */
  const reject = async (reason: string): Promise<unknown> => {
    if (proposed === null || !proposed.plain || company === null) return null;
    const { body } = await client.call('reject_drafted_action', { workspaceId: company.workspaceId, actionId: proposed.actionId, reason });
    if (isErr(body)) return body;
    rejected.current.add(proposed.actionId);
    shownFirst.current = null;
    setProposed(null);
    return null;
  };

  /** Only a bank account goes back here, and only while nothing hangs on it: the engine asks and archives in one step. */
  const takeBack = async (): Promise<unknown> => {
    if (memory.byAgent?.what !== 'bank' || company === null) return null;
    const { body } = await client.call('archive_bank_account', { workspaceId: company.workspaceId, bankAccountId: memory.byAgent.ref, onlyIfEmpty: true, idempotencyKey: `start-back-${crypto.randomUUID()}` });
    if (isErr(body)) return body;
    setMemory((m) => ({ ...m, bank: null, byAgent: null }));
    show(company.workspaceId, 'bank');
    return null;
  };

  const finish = async (): Promise<void> => {
    if (company === null) return;
    markOpen(null);
    remember(company.workspaceId, null);
    await point(company.workspaceId, 'done', true).catch(() => undefined);
  };

  const at = STEP_ORDER.indexOf(step);
  const reads = programs.find((p) => p.id === memory.brought.program)?.dataClasses ?? [];
  const done = (s: GuidedStep): boolean =>
    s === 'company' ? company !== null : s === 'data' ? at > 1 && dataWhole(memory.brought, reads) : s === 'bank' ? at > 2 && memory.bank !== null : false;

  return { guided, ...settings, step, company, memory, programs, agent, madeByAgent: company === null ? null : memory.byAgent, lastSeen, done, setMemory, go, begin, finish, takeBack, proposed, accept, reject };
}
