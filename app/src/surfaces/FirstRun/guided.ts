/**
 * The guided first start (the owner's pick of 23.12.2026, option B «Geführte Schritte», `docs/ux/start-r2-frame.md` §6):
 * what the steps know, what this browser remembers of them, and how the screen learns that an agent is there.
 */
import { useEffect, useRef, useState } from 'react';

import { isErr, type TillClient } from '../../lib/client';

export type GuidedStep = 'company' | 'data' | 'bank' | 'done';
export const STEP_ORDER: readonly GuidedStep[] = ['company', 'data', 'bank', 'done'];

/** The pointer the engine keeps per step (`GUIDED_STEPS`, `src/core/onboarding/firstRunSettings.ts`). */
export const POINTER: Readonly<Record<Exclude<GuidedStep, 'company'>, string>> = { data: 'start_data', bank: 'start_bank', done: 'start_done' };
export const stepOfPointer = (pointer: unknown): GuidedStep | null => (pointer === 'start_data' ? 'data' : pointer === 'start_bank' ? 'bank' : pointer === 'start_done' ? 'done' : null);

/** One file somebody brought: what it is, or why it cannot be read. */
export interface BroughtFile {
  fileId: string;
  filename: string;
  dataClasses: string[];
  rowCount: number;
  /** Null: read. Else the engine's reason code. */
  problem: string | null;
}

export type Source = 'none' | 'like' | 'program' | 'files';

export interface Brought {
  source: Source | null;
  /** An adapter id, or `other`. */
  program: string | null;
  files: BroughtFile[];
}

export interface BankMade {
  bankAccountId: string;
  iban: string;
  /** Lines a statement brought, or null when only the IBAN was entered. */
  lines: number | null;
}

export interface Memory {
  brought: Brought;
  bank: BankMade | null;
  /** The kind of business chosen here; null for a company the agent made. */
  kind: string | null;
  /** The company that was open before a further one was made. */
  like: { workspaceId: string; name: string } | null;
  /** What the agent just made, said above the step until the person goes on. Kept here: opening the company redraws the page. */
  byAgent: MadeByAgent | null;
  /** The agent's bank accounts this start has said already, so one taken back is not said again. */
  heard: string[];
}

/** What the agent just made, with its way back. */
export interface MadeByAgent {
  what: 'company' | 'bank';
  name: string;
  ref: string;
}

export const NOTHING: Memory = { brought: { source: null, program: null, files: [] }, bank: null, kind: null, like: null, byAgent: null, heard: [] };

/** The kinds of data the step names, in the order a person looks for them, with the import class each one is. */
export const NEEDS = ['chart_of_accounts', 'contacts', 'opening_balances', 'gl_history'] as const;

/** A program's step is whole when every kind its adapter reads has a file; any other source with one read file. */
export function dataWhole(brought: Brought, reads: readonly string[]): boolean {
  if (brought.source === null) return false;
  if (brought.source === 'none' || brought.source === 'like') return true;
  const read = brought.files.filter((f) => f.problem === null);
  const needs = brought.source === 'program' ? NEEDS.filter((n) => reads.includes(n)) : [];
  return needs.length === 0 ? read.length > 0 : needs.every((n) => read.some((f) => f.dataClasses.includes(n)));
}

/** Can the person go on: a source is chosen, and one that needs files has at least one. */
export const canGoOn = (brought: Brought): boolean => brought.source === 'none' || brought.source === 'like' || (brought.source !== null && brought.files.length > 0);

/** The words for an IBAN that is taken: an account archived with something on it is brought back on Bankkonten, never here. */
export const ibanTaken = (refused: unknown): string =>
  (refused as { archived?: unknown } | null)?.archived === true ? 'firstrun.guided.bank.error.archived_iban' : 'firstrun.guided.bank.error.duplicate_iban';

const MEMORY_KEY = 'till.firstStart';
const AGENT_FOLD_KEY = 'till.firstStart.agentFolded';

function read(key: string): unknown {
  try {
    return JSON.parse(window.localStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}
function write(key: string, value: unknown): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage can refuse (private browsing, a full quota): the steps then start fresh next time.
  }
}

export function recall(workspaceId: string): Memory {
  const kept = read(MEMORY_KEY) as { workspaceId?: unknown; memory?: Partial<Memory> } | null;
  if (kept?.workspaceId !== workspaceId || kept.memory === undefined) return NOTHING;
  const b = kept.memory.brought;
  return { brought: b !== undefined && Array.isArray(b.files) ? b : NOTHING.brought, bank: kept.memory.bank ?? null, kind: kept.memory.kind ?? null, like: kept.memory.like ?? null, byAgent: kept.memory.byAgent ?? null, heard: Array.isArray(kept.memory.heard) ? kept.memory.heard : [] };
}
/** One company at a time: the newest start replaces the one before. */
export const remember = (workspaceId: string, memory: Memory | null): void => write(MEMORY_KEY, memory === null ? null : { workspaceId, memory });

export const agentFoldedHere = (): boolean => read(AGENT_FOLD_KEY) === true;
export const foldAgentHere = (folded: boolean): void => write(AGENT_FOLD_KEY, folded ? true : null);

/** ISO 13616: the check digits hold, for the two countries a Swiss business account can be in. */
export function ibanHolds(value: string): boolean {
  const iban = value.replace(/\s+/g, '').toUpperCase();
  if (!/^(CH|LI)\d{7}[A-Z0-9]{12}$/.test(iban)) return false;
  const digits = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rest = 0;
  for (const d of digits) rest = (rest * 10 + Number(d)) % 97;
  return rest === 1;
}

// --- the agent ----------------------------------------------------------------------------------------------------

export interface AgentMade {
  verb: string;
  workspaceId: string;
  ref: string;
  at: string;
}
export interface AgentSeen {
  client: string | null;
  lastSeenAt: string;
  made: AgentMade[];
}
export interface AgentState {
  agent: AgentSeen | null;
}

const POLL_MS = 3000;
/** An agent that has been silent longer is not «verbunden» any more. */
const SILENT_MS = 30 * 60 * 1000;

function seenOf(body: unknown): AgentState {
  const a = (body as { agent?: Partial<AgentSeen> | null }).agent;
  if (a === null || a === undefined || typeof a.lastSeenAt !== 'string') return { agent: null };
  return { agent: { client: a.client ?? null, lastSeenAt: a.lastSeenAt, made: Array.isArray(a.made) ? a.made : [] } };
}

/**
 * Who is at the door, asked again every three seconds while the page is in view. `onMade` hears each company the agent
 * made after this screen opened, once; what stood before is no news.
 */
export function useAgent(client: TillClient, on: boolean, onMade: (made: AgentMade) => void): AgentState {
  const [state, setState] = useState<AgentState>({ agent: null });
  const heard = useRef<Set<string> | null>(null);
  const tell = useRef(onMade);
  tell.current = onMade;
  useEffect(() => {
    if (!on) return undefined;
    let live = true;
    const ask = async (): Promise<void> => {
      if (document.visibilityState === 'hidden') return;
      let body: unknown;
      try {
        body = (await client.call('delivery_status', {})).body;
      } catch {
        return;
      }
      if (!live || isErr(body as never)) return;
      const next = seenOf(body);
      setState(next);
      const made = (next.agent?.made ?? []).filter((m) => m.verb !== 'create_bank_account');
      const id = (m: AgentMade): string => `${m.verb}:${m.ref}`;
      if (heard.current === null) heard.current = new Set(made.map(id));
      for (const m of made) {
        if (heard.current.has(id(m))) continue;
        heard.current.add(id(m));
        tell.current(m);
      }
    };
    void ask();
    const timer = window.setInterval(() => void ask(), POLL_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [client, on]);
  const silent = state.agent !== null && Date.now() - Date.parse(state.agent.lastSeenAt) > SILENT_MS;
  return silent ? { agent: null } : state;
}
