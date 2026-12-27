/**
 * THE DISPATCH ORIGIN (G24 US-G24.46, slice K6b; rulings R33, R36, R38, R40, R43, R44).
 *
 * Every dispatch carries where it began: a seat's own call (a transport minted it per request or session), a
 * scheduler step, a stored automation rule's firing, the release of a Vorschlag, a plugin's call, or the host itself
 * (the base deps a host builds before any request, and every context built without an origin). The verbs that take
 * caller-named lines (`ORIGIN_RULES` in `api/origin.ts`) admit only today's set of origins, each bound to the input
 * it sends today; anything else answers `origin_not_admitted` (a Fixed authority rule, never a setting, D306).
 *
 * The TYPE and the MINTS live here, in core, because `WorkspaceContext` carries the origin and every engine filer
 * (`enqueueDraftedAction`) records it; the admission table lives in `api/origin.ts` and is bound into core once at
 * load (`bindOriginAdmission`), the `bindGovernedDispatch` pattern, so core never imports the API layer.
 *
 * Mints are counted by `test/ledger/origin-mint-census.test.mjs`: an origin is minted only by the constructors below,
 * and only at a counted place. An origin is live only for the act that minted it: `withOrigin` retires it when the
 * act ends, and the gate refuses a retired origin, so a port, a closure or a copy of deps kept for later posts nothing.
 *
 * THE BRAND (critic K6B-R4-M1). An origin is the object a constructor below made, never its shape: each constructor
 * adds its object to the module-private `minted`, and the gate refuses any other object (`origin_not_minted`), so a
 * literal, a spread, a `structuredClone`, an heir or a proxy of an origin posts nothing, however it is typed. The brand
 * does not cross a process, a thread or a second copy of this module: the receiving side mints its own (a transport per
 * request, the bank worker through `parseOriginRecord`), and what a book stores is a record, never an origin.
 */
import type { Result } from './result.js';

/** The scheduler steps that may mint an origin: a closed literal union, so a new step is a reviewed diff. */
export type ScheduledStepId = 'dauerbuchungen' | 'autobook' | 'timed_rules';
export const SCHEDULED_STEP_IDS: readonly ScheduledStepId[] = ['dauerbuchungen', 'autobook', 'timed_rules'];

/** How a seat's request arrived. */
export type SeatVia = 'mcp' | 'rest' | 'cli' | 'embedder';
export const SEAT_VIAS: readonly SeatVia[] = ['mcp', 'rest', 'cli', 'embedder'];

/** Who released a Vorschlag: a person's click, the owner's standing grant, or the owner's word. */
export type ReleaseAuthority = 'person' | 'grant' | 'owner_word';
export const RELEASE_AUTHORITIES: readonly ReleaseAuthority[] = ['person', 'grant', 'owner_word'];

/** Whether a rule's firing is a fresh event or the retry of an earlier firing. */
export type RuleFiring = 'event' | 'retry';

export type DispatchOrigin =
  | { readonly kind: 'seat'; readonly actor: string; readonly via: SeatVia }
  | { readonly kind: 'scheduled'; readonly step: ScheduledStepId }
  | { readonly kind: 'rule'; readonly ruleId: string; readonly firing: 'event' }
  | { readonly kind: 'rule'; readonly ruleId: string; readonly firing: 'retry'; readonly runId: string }
  | { readonly kind: 'release'; readonly actionId: string; readonly authority: ReleaseAuthority }
  | { readonly kind: 'plugin'; readonly pluginId: string }
  | { readonly kind: 'host' };

export type DispatchOriginKind = DispatchOrigin['kind'];

/** Every origin a constructor of this module made, and nothing else. Never exported: `mint` is the only writer. */
const minted = new WeakSet<object>();

function mint(origin: DispatchOrigin): DispatchOrigin {
  minted.add(Object.freeze(origin));
  return origin;
}

/** Whether a constructor of this module made this very object. Reads nothing of it, so a getter or a proxy trap never runs. */
export function isMintedOrigin(origin: unknown): boolean {
  return minted.has(origin as object);
}

/** Origins whose act has ended. A WeakSet, so a retired origin is forgotten with the last reference to it. */
const retired = new WeakSet<object>();

/** A transport's seat: minted once per request (REST) or per request of a session (MCP). */
export function seatOrigin(actor: string, via: SeatVia): DispatchOrigin {
  return mint({ kind: 'seat', actor, via });
}

/** A scheduler step: minted inside each step run and each port call, retired when it ends (`withOrigin`). */
export function scheduledOrigin(step: ScheduledStepId): DispatchOrigin {
  return mint({ kind: 'scheduled', step });
}

/**
 * A stored automation rule's firing (G01): minted per firing, retired when the firing ends. A retry names the
 * `automation_run` it finishes, and the gate admits it for that run's stored verb and input only (critic K6B-R3-L1).
 */
export function ruleOrigin(ruleId: string, firing: 'event'): DispatchOrigin;
export function ruleOrigin(ruleId: string, firing: 'retry', runId: string): DispatchOrigin;
export function ruleOrigin(ruleId: string, firing: RuleFiring, runId = ''): DispatchOrigin {
  return mint(firing === 'event' ? { kind: 'rule', ruleId, firing } : { kind: 'rule', ruleId, firing, runId });
}

/** The replay of a Vorschlag inside `withApproving`: minted per replay, retired when it ends. */
export function releaseOrigin(actionId: string, authority: ReleaseAuthority): DispatchOrigin {
  return mint({ kind: 'release', actionId, authority });
}

/** A plugin's `host_call` through the sandbox. */
export function pluginOrigin(pluginId: string): DispatchOrigin {
  return mint({ kind: 'plugin', pluginId });
}

const HOST: DispatchOrigin = mint({ kind: 'host' });

/** The host's own origin, admitted by no gated verb: what every context built without an origin carries. */
export function hostOrigin(): DispatchOrigin {
  return HOST;
}

/** End an origin's act: the gate refuses it from now on (`origin_retired`). */
export function retireOrigin(origin: DispatchOrigin): void {
  if (origin !== HOST) retired.add(origin);
}

export function isRetiredOrigin(origin: DispatchOrigin): boolean {
  return retired.has(origin);
}

/** Run `fn` under a freshly minted origin and retire it when `fn` returns or throws. */
export function withOrigin<T>(origin: DispatchOrigin, fn: (origin: DispatchOrigin) => T): T {
  try {
    return fn(origin);
  } finally {
    retireOrigin(origin);
  }
}

/**
 * The plain, serialisable record of an origin (what a Vorschlag stores as its filing origin, what a bank job carries).
 * An object no constructor minted is recorded as the host, which no gated verb admits: a record is read back through
 * `parseOriginRecord`, so writing a forged one down would mint it.
 */
export function originRecord(origin: DispatchOrigin): Record<string, string> {
  return { ...(isMintedOrigin(origin) ? origin : HOST) } as Record<string, string>;
}

/**
 * Re-validate a stored origin's shape (a Vorschlag's recorded filing origin): exactly the fields of its kind, each a
 * string of its closed set. Anything else is null, which the release refuses.
 */
export function parseOriginRecord(raw: unknown): DispatchOrigin | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const keys = Object.keys(r).sort().join(',');
  const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200;
  switch (r['kind']) {
    case 'seat':
      return keys === 'actor,kind,via' && str(r['actor']) && SEAT_VIAS.includes(r['via'] as SeatVia) ? seatOrigin(r['actor'], r['via'] as SeatVia) : null;
    case 'scheduled':
      return keys === 'kind,step' && SCHEDULED_STEP_IDS.includes(r['step'] as ScheduledStepId) ? scheduledOrigin(r['step'] as ScheduledStepId) : null;
    case 'rule':
      if (!str(r['ruleId'])) return null;
      if (r['firing'] === 'event') return keys === 'firing,kind,ruleId' ? ruleOrigin(r['ruleId'], 'event') : null;
      return keys === 'firing,kind,ruleId,runId' && r['firing'] === 'retry' && str(r['runId']) ? ruleOrigin(r['ruleId'], 'retry', r['runId']) : null;
    case 'release':
      return keys === 'actionId,authority,kind' && str(r['actionId']) && RELEASE_AUTHORITIES.includes(r['authority'] as ReleaseAuthority)
        ? releaseOrigin(r['actionId'], r['authority'] as ReleaseAuthority)
        : null;
    case 'plugin':
      return keys === 'kind,pluginId' && str(r['pluginId']) ? pluginOrigin(r['pluginId']) : null;
    case 'host':
      return keys === 'kind' ? HOST : null;
    default:
      return null;
  }
}

/**
 * The input a BOUND origin's act is judged on, posts and files (critic K6B-R2-M1). The gate compares the input of a
 * scheduled step, a release or a rule's retry with stored rows, so it must judge the very values the verb reads afterwards: a getter or
 * a proxy could answer the gate one amount and the verb another, and an inherited key never shows in an exact-key
 * check. The answer is a copy made of own plain data, read once; `null` when the input cannot be copied (a proxy, a
 * function), which the gate refuses. Every other origin's input is not compared with anything, so it passes as it is.
 */
export function boundInput(origin: DispatchOrigin, input: Record<string, unknown>): Record<string, unknown> | null {
  // An origin nobody minted is refused by the gate whatever its input, so nothing of it is read here.
  if (!isMintedOrigin(origin)) return input;
  if (origin.kind !== 'scheduled' && origin.kind !== 'release' && !(origin.kind === 'rule' && origin.firing === 'retry')) return input;
  try {
    return structuredClone(input);
  } catch {
    return null;
  }
}

/** The phase a gated verb is judged in: a direct call of its wrapped `run`, or the filing of a Vorschlag. */
export type AdmissionPhase = 'run' | 'filing';

/**
 * The admission judge, bound once at load by `api/origin.ts` (which owns `ORIGIN_RULES`). Answers `undefined` when
 * the verb is not gated or the origin is admitted, else the `origin_not_admitted` refusal. `ctx` is the engine context
 * of the filing or the call: its `actor`, `workspaceId` and `store` are what a binding reads.
 */
export type OriginAdmission = (
  verb: string,
  origin: DispatchOrigin,
  input: Record<string, unknown>,
  at: { phase: AdmissionPhase; actor: string; workspaceId: string; ctx: import('./context.js').WorkspaceContext },
) => Result | undefined;

let admission: OriginAdmission | null = null;

export function bindOriginAdmission(judge: OriginAdmission): void {
  admission = judge;
}

/** The bound judge; before `api/origin.ts` loaded (an engine-only test), nothing is gated. */
export function judgeOrigin(...args: Parameters<OriginAdmission>): Result | undefined {
  return admission === null ? undefined : admission(...args);
}
