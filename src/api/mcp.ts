/**
 * Phase E, the MCP stdio server: one thin adapter over the shared action registry.
 *
 * Each `ActionDef` becomes an MCP tool with a human `title` derived from its name (`toolTitle`, carried
 * both as `Tool.title` and as `annotations.title`). A `read` tool advertises `annotations.readOnlyHint`; every write
 * advertises `destructiveHint` from its declared D159 class (false only for an append-only `correctable`
 * one), that class under `_meta['tillbooks/reversibility']`, its D160 consequence tag (plus the D156
 * sentence in both languages where the catalogue has one) under `_meta['tillbooks/consequence']`, and, when
 * it is idempotent for the same arguments, says so. Every
 * tool's input schema is the action's minimal JSON Schema. The server sends `instructions`. The tool handler calls `action.run` and
 * returns the verb's `Result` as JSON content: a verb rejection (`{ ok:false, ... }`) is a normal
 * result the caller reads, NOT an MCP protocol error. Since D213 (R11) it carries `isError: true` and the
 * one refusal shape (`refusal-shape.ts`): `retryable`, and a `fix` where TILL knows one.
 *
 * `callTool` is exported and used BOTH by the live server's request handler AND by the parity test, so
 * the test drives the exact code path the transport does.
 */

import { CLIENT_INFO_META_KEY, Server } from '@modelcontextprotocol/server';
import type { CallToolResult, Implementation, ServerContext, Tool } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';

import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import type { Readable, Writable } from 'node:stream';

import { SqliteStore } from '../core/store/sqlite-store.js';
import type { ParentHold } from '../core/store/hold.js';
import { hostOrigin, retireOrigin, seatOrigin } from '../core/origin.js';
import { hostBeforeUpgrade } from './pre-upgrade-backup.js';
import { anyWorkspaceHoldsSetting } from '../core/settings/settings.js';
import { systemClock } from '../core/clock.js';
import { systemIdGen } from '../core/ids.js';
import { err } from '../core/result.js';
import type { Result } from '../core/result.js';
import {
  CHECKLIST_PROMPT_ARGUMENTS,
  checklistTemplate,
  listChecklistPrompts,
  pickChecklistPeriod,
  renderChecklistPromptRefusal,
  renderChecklistPromptText,
  templateForPrompt,
  type ChecklistRunView,
} from '../core/checklists/index.js';
import { resolveSupportDir } from './db-path.js';
import { ACTIONS, getAction, wiredContext } from './registry.js';
import { bookToday } from '../core/time/day.js';
import type { ActionDef } from './registry.js';
import type { ConsequenceTag, Reversibility } from './actionKind.js';
import { CONSEQUENCE_ENTRY_FOR_ACTION } from '../core/agent/dialMap.js';
import { runGoverned, runGovernedAsync } from './agent-gate.js';
import { shapeRefusal } from './refusal-shape.js';
import { bookZoneStamp } from './rest.js';
import { advertisedRequired, keyIsOptional, refuseKeylessAgentCall } from './idempotency-contract.js';
import { resolveSessionActor, STUDIO_ACTOR, type ServedIdentity } from './session.js';
import { noteAgent, noteAgentMade, publishLocalPresence } from './agent-presence.js';
import { makeDiagnosticsPort } from './support-actions.js';
import { resolveEbicsRuntime, type HostEbicsPorts } from './host-runtime.js';
import { resolveOutboundHostPorts } from './outbound-host-ports.js';
import { sweepBookLeftovers } from '../core/data/bookScratch.js';
import { shadowTidy } from '../core/payroll/inhouse/shadowStore.js';
import { takeOverSealedPeriods } from '../core/vat/keptTakeOver.js';
import { startShopDailySweep, sweepShopAtStart } from '../core/shop/retention.js';
import {
  SETTLEMENT_FORMAT_RESOURCE,
  SETTLEMENT_FORMAT_RESOURCE_URI,
  SETTLEMENT_FROM_SOURCE_PROMPT,
  SETTLEMENT_FROM_SOURCE_PROMPT_DEF,
  readSettlementFormatResource,
  renderSettlementFromSourcePrompt,
} from './settlement-format-mcp.js';
import { EINRICHTEN_PROMPT, EINRICHTEN_PROMPT_DEF, renderEinrichtenPrompt } from './einrichten-mcp.js';
import type { SettlementFeedPort, ShopChannelPort } from '../core/context.js';
import type { ApiDeps } from './registry.js';
import { TILL_PACKAGE_VERSION } from '../core/version.js';

/** The `_meta` key that carries the book's `time.zone` on an answer for a workspace (`bookZoneStamp` in `./rest.ts`). */
export const BOOK_ZONE_META_KEY = 'tillbooks/bookZone';

/** The MCP `CallToolResult` shape this server emits: a single JSON text block, and for a seated caller the book's zone. */
export type ToolCallResult = {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
  _meta?: { [BOOK_ZONE_META_KEY]: string };
};

/**
 * Invoke a tool by name and serialise the verb `Result` as a JSON text block. An unknown tool name is
 * the one structural miss (the registry drives the advertised list, so it should not happen); it is
 * reported as a normal `unknown_action` Result, not a thrown protocol error.
 */
export function callTool(deps: ApiDeps, name: string, args: Record<string, unknown>): ToolCallResult {
  const action = getAction(name);
  // A35: `runGoverned` is the transport dispatch. For every non-agent actor it IS `action.run`;
  // for the agent seat it records the call in the trace and routes a dial-governed write through
  // `decideAction` (execute / draft / deny). Direct `action.run` callers bypass it by construction.
  const result = shapeRefusal(args ?? {}, action === undefined ? err('unknown_action', { action: name }) : refuseKeylessAgentCall(deps, action, args ?? {}) ?? runGoverned(deps, action, args ?? {}));
  return toolResult(result, bookZoneStamp(deps, args ?? {}));
}

/**
 * D213 (R11): a verb's Result as the tool result. A refusal is still a normal result the caller reads (the
 * JSON text block, in the one refusal shape of `refusal-shape.ts`), and now says `isError: true` too, so a
 * client shows it as a refusal (MCP: tool execution errors are reported in the result with `isError`).
 */
function toolResult(result: Result, bookZone: string | undefined): ToolCallResult {
  const content: ToolCallResult['content'] = [{ type: 'text', text: JSON.stringify(result) }];
  // The book's zone seam: the text block stays the verb's Result byte for byte; only the envelope gains the key, on an
  // ok answer and a refusal alike, computed after the verb ran (`bookZoneStamp`) for a caller seated on the book.
  const meta = bookZone === undefined ? {} : { _meta: { [BOOK_ZONE_META_KEY]: bookZone } };
  return result.ok ? { content, ...meta } : { content, isError: true, ...meta };
}

/**
 * D142: `callTool` for the live handler, which can await. Identical for every verb except one the host
 * runs off the main thread (`bank_sync` under `till up`): its answer arrives when the worker finishes,
 * and meanwhile this process keeps answering every other request. The parity suite drives `callTool`.
 */
export async function callToolAsync(deps: ApiDeps, name: string, args: Record<string, unknown>): Promise<ToolCallResult> {
  const action = getAction(name);
  const result = shapeRefusal(args ?? {}, action === undefined ? err('unknown_action', { action: name }) : refuseKeylessAgentCall(deps, action, args ?? {}) ?? await runGovernedAsync(deps, action, args ?? {}));
  return toolResult(result, bookZoneStamp(deps, args ?? {}));
}

/**
 * G22 (D127): render one template prompt by walking the GOVERNED actions under the session's deps,
 * exactly as a tool call would: `vat_periods` picks the period, `checklist_list` finds the run,
 * `checklist_get` derives it, and the shared renderer turns that view into text. Because every step
 * is `runGoverned` over a registry action, the A24 gate and the A35 trace are inherited rather than
 * re-implemented, and the prompt's open items are BY CONSTRUCTION the ones `checklist_get` returns.
 *
 * Exported (like `callTool`) so the parity test drives the exact code path the handler does. An
 * unknown prompt name and a missing `workspaceId` THROW: those are protocol-level misuse the MCP
 * client should see as errors, unlike a verb refusal, which renders verbatim as text.
 */
export function renderPromptOverActions(
  deps: ApiDeps,
  name: string,
  args: Record<string, unknown>,
): { description: string; text: string } {
  const templateId = templateForPrompt(name);
  const template = templateId === undefined ? undefined : checklistTemplate(templateId);
  if (template === undefined) throw new Error(`unknown_prompt: ${name}`);
  const workspaceId = args.workspaceId;
  if (typeof workspaceId !== 'string' || workspaceId.length === 0) throw new Error('invalid_input: workspaceId is required');
  const description = `The "${template.label}" checklist for ${typeof args.period === 'string' ? args.period : 'the last ended period'}.`;
  const govern = (verb: string, input: Record<string, unknown>): Result => {
    const action = getAction(verb);
    return action === undefined ? err('unknown_action', { action: verb }) : runGoverned(deps, action, { workspaceId, ...input });
  };
  // G22 leg 2 (spec §10.3): the period kind is the template's; a month or year resolves from the clock
  // and the fiscal year start alone, and `vat_periods` is consulted only for the MWST-Periode.
  const fiscalYearStart =
    (deps.store.db.prepare('SELECT fiscal_year_start FROM workspace WHERE id = ?').get(workspaceId) as { fiscal_year_start: string | null } | undefined)
      ?.fiscal_year_start ?? '01-01';
  // Critic EBD-2: today is the book's day (`time.zone`), the day `checklist_start` resolves its period on, so the
  // prompt and the verb name the same last ended month, MWST-Periode or year after local midnight.
  const today = bookToday(wiredContext(deps, workspaceId));
  const picked = pickChecklistPeriod((year) => govern('vat_periods', { year }), today, args.period, template.periodKind, fiscalYearStart);
  if (!picked.ok) return { description, text: renderChecklistPromptRefusal(template.periodKind === 'vat_period' ? 'vat_periods' : 'period', picked) };
  const listed = govern('checklist_list', { templateId: template.templateId });
  if (!listed.ok) return { description, text: renderChecklistPromptRefusal('checklist_list', listed) };
  const runs = Array.isArray(listed.runs) ? (listed.runs as { runId: string; periodStart: string }[]) : [];
  const match = runs.find((r) => r.periodStart === picked.periodStart);
  let run: ChecklistRunView | null = null;
  if (match !== undefined) {
    const got = govern('checklist_get', { runId: match.runId });
    if (!got.ok) return { description, text: renderChecklistPromptRefusal('checklist_get', got) };
    run = got as unknown as ChecklistRunView;
  }
  return { description, text: renderChecklistPromptText({ template, workspaceId, period: picked, run }).text };
}

/**
 * D156: the server `instructions` an MCP client reads at `initialize`, in the agreed positioning. Every
 * claim is checked against the code: `whoami` answers the governed seat's effective dial level per
 * capability (`agentDial`), a governed write at `ask` returns a drafted proposal (A35), every write that
 * mints or moves something carries an `idempotencyKey` while the few without one are safe to repeat
 * (the conformance gate's `IDEMPOTENCY_KEY_EXEMPT`: absolute setters or verbs that key themselves), and
 * posted entries and issued documents are
 * corrected by a linked reversal or credit note, never edited.
 */
export const MCP_SERVER_INSTRUCTIONS =
  'TILL is an agent-first ERP for Swiss SMEs: sales, purchasing, payments, stock, projects, books and MWST in one local file. ' +
  // N00: the brief joins the whoami sentence, so the instructions stay at the D156 two to four sentences.
  'Call whoami first, then workspace_brief: whoami names your seat and which areas run at ask, where a write returns a proposal a person approves instead of executing; the brief says how this workspace books, and its Hausregeln (house notes) are the owner\'s rules to follow. ' +
  'Every write that adds or moves something takes an idempotencyKey, and resending the same key never doubles a result; the few without one are safe to repeat: they set an absolute state or key themselves. ' +
  'Posted entries and issued documents are corrected by a new linked document (correcting entry, credit note), never edited.';

/**
 * N01 US-N01.9: THE TOOL PROFILE, a property of the MCP PROCESS (`tools/list` carries no workspace, so it
 * cannot be a workspace setting). `essentials` is the stdio default since D213 (R7 of the MCP-first audit:
 * 870 tools and about 1 MB of definitions overwhelm every client); `full` lists every verb. `essentials` lists the
 * verbs an agent books a month with (`ESSENTIALS_TOOLS`) and reaches every other verb through
 * `get_api_catalog { query }` and `call_tool { name, args }`, which dispatches through the same governed
 * door. A profile changes what is LISTED, never what may run: a listed or unlisted verb meets the same
 * permissions, dial and trace.
 */
export const TOOL_PROFILES = ['full', 'essentials'] as const;
export type ToolProfile = (typeof TOOL_PROFILES)[number];

/** The environment variable `till mcp` reads when no `--profile` is given. */
export const TOOL_PROFILE_ENV = 'TILL_MCP_PROFILE';

/**
 * D213 (R7): the profile `till mcp` serves when neither `--profile` nor `TILL_MCP_PROFILE` names one.
 * `buildMcpServer` keeps `full` unless its caller names a profile; the shared HTTP door names one per session
 * (`httpToolProfile`, D257 item 5).
 */
export const DEFAULT_TOOL_PROFILE: ToolProfile = 'essentials';

/** D257 item 5: the workspace setting that widens the HTTP door's list to `full`. */
export const HTTP_TOOLS_SETTING = 'agent.http_tools';

/**
 * D257 item 5 (owner, 30.11.2026): the profile the shared HTTP door lists to an agent session. `essentials`, like
 * `till mcp`, unless a person set `agent.http_tools` to `full`. The handshake names no workspace, so `full` holds
 * while ANY active (not archived) workspace of the book holds it: a wider list only shows more names, and every listed or unlisted verb
 * meets the same permissions, dial and trace (`call_tool` dispatches through the same governed door). Read at every
 * session open (and every 2026-07-28 request), so a changed setting reaches the next connection without a restart.
 * A read that fails lists `essentials` (fail closed to the default): the session still opens, and nothing widens.
 */
export function httpToolProfile(store: SqliteStore): ToolProfile {
  try {
    return anyWorkspaceHoldsSetting(store, HTTP_TOOLS_SETTING, 'full') ? 'full' : 'essentials';
  } catch {
    return 'essentials';
  }
}

/**
 * The essentials profile, in the order an agent meets them: orient, then the ledger, the bank inbox, sales,
 * purchases, payments, the Vorschläge, and the two doors to everything else. Every name is held to the
 * registry by `test/api/mcp-tool-profile.test.mjs`.
 */
export const ESSENTIALS_TOOLS: readonly string[] = [
  // orient
  'whoami',
  // D213 (R10): may I, and what would let me.
  'explain_permission',
  'workspace_brief',
  'list_workspaces',
  'hausbuch_notes',
  'hausbuch_note_set',
  'search_global',
  'get_company_profile',
  // The Einrichten hub (02.12.2026): what is set up, what is open, and what to ask the person next.
  'setup_status',
  // the two doors to every other verb
  'get_api_catalog',
  'call_tool',
  // the ledger
  'list_accounts',
  'vat_codes',
  'list_journal',
  'get_entry',
  'compose_entry',
  'post_entry',
  'post_entries',
  'reverse_entry',
  'list_period_locks',
  'trial_balance',
  'balance_sheet',
  'income_statement',
  // the bank inbox
  'list_bank_inbox',
  'book_bank_line',
  'book_bank_lines',
  'ignore_bank_line',
  'reopen_bank_line',
  'list_bank_standards',
  'set_bank_standard',
  // sales and purchases
  'list_contacts',
  'create_contact',
  'list_items',
  'list_documents',
  'get_document',
  'create_document',
  'issue_invoice',
  'list_open_items',
  'record_expense',
  'create_vendor_bill',
  'list_vendor_bills',
  'record_payment',
  // Belege and the Vorschläge
  'files_upload',
  'list_drafted_actions',
  // P8 critic M7: the decision verbs are listed too. Two are human-only tagged, so `call_tool` refuses them, and an
  // agent the owner granted (D196) or that carries the owner's word (D209) must still reach them on an essentials
  // connection. Without a grant they refuse it, as on every door.
  'approve_drafted_action',
  'approve_drafted_actions',
  'reject_drafted_action',
  'reject_drafted_actions',
  // D213 P4a: a verb with a secret argument never travels through `call_tool` (`secret_argument`), so the one the
  // agent can now draft (a settlement source by reference, or its one-time paste link) keeps its own listed door.
  'set_settlement_source',
  // D213 (R7): the verbs `call_tool` cannot dispatch for an agent keep their own listed door, or an
  // essentials connection would lose them. `bank_sync` runs off the main thread (`callToolExclusion` async).
  'bank_sync',
  // O01 small notice (15.12.2026): `get_update_status` asks npm off the main thread (async) when the person
  // switched the check on, so an agent can still say whether a newer TILL is out.
  'get_update_status',
];

/** The tools one profile advertises, in registry order. */
export function actionsForProfile(profile: ToolProfile): readonly ActionDef[] {
  if (profile === 'full') return ACTIONS;
  const wanted = new Set(ESSENTIALS_TOOLS);
  return ACTIONS.filter((a) => wanted.has(a.name));
}

/**
 * The profile `till mcp` runs: `--profile <name>` or `--profile=<name>` on the command line, else
 * `TILL_MCP_PROFILE`, else `essentials` (D213; it was `full` under D183 rule 5). An unknown name THROWS (the CLI prints it and exits): a typo must not
 * silently serve the full list to a client that asked for a lean one.
 */
export function resolveToolProfile(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): ToolProfile {
  let named: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === '--profile') named = argv[i + 1] ?? '';
    else if (arg.startsWith('--profile=')) named = arg.slice('--profile='.length);
  }
  // A blank variable is an unset one: the desktop extension fills TILL_MCP_PROFILE from a user-config field
  // that may be left empty.
  const fromEnv = env[TOOL_PROFILE_ENV]?.trim();
  const value = (named ?? (fromEnv === undefined || fromEnv === '' ? undefined : fromEnv) ?? DEFAULT_TOOL_PROFILE).trim();
  if ((TOOL_PROFILES as readonly string[]).includes(value)) return value as ToolProfile;
  throw new Error(`Unknown tool profile "${value}": choose ${TOOL_PROFILES.join(' or ')} (--profile or ${TOOL_PROFILE_ENV}).`);
}

/**
 * D213 (R17 of the MCP-first audit): WHICH PROTOCOL ERAS A TILL MCP DOOR SERVES, a property of the PROCESS
 * like the tool profile (the handshake carries no workspace). Since the move to the v2 SDK a door can speak
 * the 2026-07-28 revision (stateless: no `initialize`, no `Mcp-Session-Id`, the client's identity on every
 * request) beside 2025-11-25.
 *
 * - `negotiate` (the default): the CLIENT chooses. A 2025-era client (the Studio, every shipped client
 *   today) opens with `initialize` and is served exactly as before: same handshake, same session, same
 *   seat rule. A 2026-07-28 client that probes with `server/discover` is served the modern revision.
 *   Nothing new is ever forced on an old client.
 * - `2025-11-25`: the pre-v2 wire only. A modern-only client is refused; a negotiating client falls back
 *   to `initialize`. The switch for a host that must not answer the new revision yet.
 */
export const MCP_PROTOCOL_MODES = ['negotiate', '2025-11-25'] as const;
export type McpProtocolMode = (typeof MCP_PROTOCOL_MODES)[number];

/** The environment variable every MCP door reads when no `--protocol` is given. */
export const MCP_PROTOCOL_ENV = 'TILL_MCP_PROTOCOL';

/** The era policy a door runs when neither `--protocol` nor `TILL_MCP_PROTOCOL` names one. */
export const DEFAULT_MCP_PROTOCOL_MODE: McpProtocolMode = 'negotiate';

/**
 * The era policy: `--protocol <mode>` or `--protocol=<mode>`, else `TILL_MCP_PROTOCOL`, else `negotiate`.
 * An unknown value THROWS, as an unknown profile does: a typo must not silently open a door wider or
 * narrower than the one asked for.
 */
export function resolveProtocolMode(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): McpProtocolMode {
  let named: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === '--protocol') named = argv[i + 1] ?? '';
    else if (arg.startsWith('--protocol=')) named = arg.slice('--protocol='.length);
  }
  const fromEnv = env[MCP_PROTOCOL_ENV]?.trim();
  const value = (named ?? (fromEnv === undefined || fromEnv === '' ? undefined : fromEnv) ?? DEFAULT_MCP_PROTOCOL_MODE).trim();
  if ((MCP_PROTOCOL_MODES as readonly string[]).includes(value)) return value as McpProtocolMode;
  throw new Error(`Unknown MCP protocol mode "${value}": choose ${MCP_PROTOCOL_MODES.join(' or ')} (--protocol or ${MCP_PROTOCOL_ENV}).`);
}

/**
 * The client's declared identity for one request: the 2026-07-28 per-request envelope when the request
 * carries one, else what the 2025-era `initialize` declared (the v2 SDK keeps `getClientVersion` for that
 * era). A label only: the seat never follows it (F12, `session.ts`).
 */
export function declaredClientInfo(server: Server, ctx: ServerContext | undefined): Implementation | undefined {
  const envelope = ctx?.mcpReq.envelope as Record<string, unknown> | undefined;
  const fromEnvelope = envelope?.[CLIENT_INFO_META_KEY];
  if (fromEnvelope !== null && typeof fromEnvelope === 'object' && typeof (fromEnvelope as { name?: unknown }).name === 'string') {
    return fromEnvelope as Implementation;
  }
  return server.getClientVersion();
}

/** The server instructions for a profile: the essentials connection says how to reach the rest. */
export function instructionsFor(profile: ToolProfile): string {
  return profile === 'full'
    ? MCP_SERVER_INSTRUCTIONS
    : `${MCP_SERVER_INSTRUCTIONS} This connection lists the essential tools only: get_api_catalog { query } finds any other verb and its input, and call_tool { name, args } runs it through the same checks.`;
}

/**
 * D156/D160: the namespaced `_meta` key carrying a write's consequence (MCP `_meta` key rules): on EVERY
 * write its D160 `tag` (what it touches), and where the D156 catalogue has a sentence for the verb, that
 * sentence in both languages (`en`, `de-CH`) beside the verb's declared class (`reversibility`).
 */
export const CONSEQUENCE_META_KEY = 'tillbooks/consequence';

/**
 * D159: the namespaced `_meta` key carrying a write's DECLARED reversibility class (`ActionDef.reversibility`,
 * from its `write:<class>:<tag>` registration). Sent for every write; a read carries none.
 */
export const REVERSIBILITY_META_KEY = 'tillbooks/reversibility';

/**
 * Critic B1 (claude/rmap-land): the `correctable` writes that still advertise `destructiveHint: true`,
 * each with the reason. The declared class describes the verb's way back (an issued document is cancelled
 * or credited), but `destructiveHint: false` claims every call is additive, and these verbs have an edge
 * that is not: the hint follows the worst edge, the class and `_meta` stay the declared ones.
 */
export const DESTRUCTIVE_DESPITE_CLASS: Readonly<Record<string, string>> = {
  transition_document:
    "its quote `accepted` edge is quotes_accept, which the D161 map classes final (the quote binds both sides), and its `cancelled` edge on a draft deletes the draft",
  sales_order_confirm:
    'it promises the goods to the customer, and `sales_order_unconfirm` takes it back only while nothing followed: after a delivery note, an invoice or the filed Auftragsbestätigung it stands',
};

/**
 * D213 (R15): the verbs that reach a party outside this computer although their D160 tag is not `outbound`,
 * each with what it reaches. With every `outbound`-tagged write they advertise `openWorldHint: true`; every
 * other tool says `false` explicitly, because MCP reads a MISSING hint as true and a client gating egress
 * on it would otherwise treat a local ledger read like an email.
 */
export const OPEN_WORLD_BEYOND_OUTBOUND: Readonly<Record<string, string>> = {
  bank_sync: 'it talks EBICS to the bank (the host transport, `syncBankChannel`)',
  load_exchange_rates: 'it asks the federal customs office for the published rates (`core/fx/rateFeedHost.ts`)',
  pull_settlement: "it fetches the settlement feed from the source's own server (the host feed port, `settlement/source.ts`)",
};

/** Whether a tool reaches outside this computer (MCP `openWorldHint`). */
export function isOpenWorld(a: ActionDef): boolean {
  return a.consequenceTag === 'outbound' || OPEN_WORLD_BEYOND_OUTBOUND[a.name] !== undefined;
}

/** What a write's tool says under `CONSEQUENCE_META_KEY`. */
export interface ConsequenceMeta {
  tag: ConsequenceTag;
  en?: string;
  'de-CH'?: string;
  reversibility?: Reversibility;
}

/**
 * How one snake_case word of a verb name is written in its human title, where plain lower case would be
 * wrong: an acronym or a standard's own spelling (`VAT`, `eBill`, `pain.001`, `eCH-0217`), an abbreviation
 * a reader should not have to decode (`txn`, `prefs`, `defs`), and the de-CH nouns the product keeps in
 * German (a German noun is capitalised wherever it stands). Every other word stays as it is.
 */
export const TOOL_TITLE_WORDS: Readonly<Record<string, string>> = {
  api: 'API',
  belegeingang: 'Belegeingang',
  camt: 'camt',
  compat: 'compatibility',
  csv: 'CSV',
  defs: 'definitions',
  ebill: 'eBill',
  ech0217: 'eCH-0217',
  env: 'environment',
  fx: 'FX',
  gl: 'GL',
  grir: 'GR/IR',
  hausbuch: 'Hausbuch',
  hr: 'HR',
  kpis: 'KPIs',
  nbv: 'NBV',
  pain001: 'pain.001',
  pdf: 'PDF',
  pl: 'P&L',
  po: 'PO',
  pos: 'POs',
  prefs: 'preferences',
  qa: 'QA',
  qr: 'QR',
  saldo: 'Saldo',
  skonto: 'Skonto',
  testmandant: 'Testmandant',
  txn: 'transaction',
  vat: 'VAT',
  vorlage: 'Vorlage',
  wip: 'WIP',
};

/** The verbs whose name is not a phrase of its words, titled whole. */
export const TOOL_TITLE_WHOLE: Readonly<Record<string, string>> = {
  whoami: 'Who am I',
};

/**
 * The human `title` a tool advertises (MCP 2025-06-18: `Tool.title`, and `annotations.title` for clients
 * that read the older place), DERIVED from the verb's own name so 844 verbs carry one without 844
 * hand-written strings to drift: the words in sentence case, each one spelled through `TOOL_TITLE_WORDS`
 * (`post_entry` -> "Post entry", `vat_export_ech0217` -> "VAT export eCH-0217"). Presentation only: the
 * name stays the tool's identity (§H-ENUM) and the description stays the summary.
 */
export function toolTitle(name: string): string {
  const whole = TOOL_TITLE_WHOLE[name];
  if (whole !== undefined) return whole;
  // Sentence case: only the first word is raised, and only when it is a plain word (an acronym or a
  // standard's spelling such as `camt` or `eBill` keeps its own form wherever it stands).
  return name
    .split('_')
    .filter((w) => w.length > 0)
    .map((w, i) => TOOL_TITLE_WORDS[w] ?? (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
    .join(' ');
}

/**
 * D213 (R16 of the MCP-first audit): THE DESCRIPTION BUDGET. A tool list is read into the model's context on
 * every turn, and 273 of the 871 descriptions were over 600 characters (the longest 9,535). The advertised
 * description is now at most `DESCRIPTION_BUDGET` characters: the summary cut at a sentence end, then the
 * CONSEQUENCE sentence whole (A35 critic F11: the client's confirmation prose must still read it), then a
 * pointer to the full text, the `till://verb/{name}` resource. The full summary also stays in
 * `get_api_catalog` and `docs/CONTRACT.md`. A verb whose whole text fits is advertised unchanged.
 */
export const DESCRIPTION_BUDGET = 600;

/** The resource that holds one verb's whole description and input schema. */
export const VERB_RESOURCE_TEMPLATE = 'till://verb/{name}';

/** The full, uncut description of a verb: its summary, and its consequence where it has one. */
export function fullDescription(a: ActionDef): string {
  return a.consequence === undefined ? a.summary : `${a.summary} CONSEQUENCE: ${a.consequence}`;
}

/** `text` cut to at most `room` characters at the last sentence end that fits, else at a word, with "...". */
function cutAtSentence(text: string, room: number): string {
  if (text.length <= room) return text;
  const head = text.slice(0, room);
  let end = -1;
  const sentence = /[.!?](?=\s)/g;
  for (let m = sentence.exec(head); m !== null; m = sentence.exec(head)) end = m.index + 1;
  // A sentence end inside the first third would throw most of the text away: cut at a word instead.
  if (end >= room / 3) return head.slice(0, end);
  const word = head.slice(0, room - 3).lastIndexOf(' ');
  return `${head.slice(0, word > 0 ? word : room - 3)}...`;
}

/** The description a tool advertises, within `DESCRIPTION_BUDGET` (see above). */
export function toolDescription(a: ActionDef): string {
  const whole = fullDescription(a);
  if (whole.length <= DESCRIPTION_BUDGET) return whole;
  const pointer = ` Full text: till://verb/${a.name}`;
  const tail = a.consequence === undefined ? '' : ` CONSEQUENCE: ${a.consequence}`;
  const room = DESCRIPTION_BUDGET - pointer.length - tail.length;
  // A consequence so long that no summary fits keeps the first sentence of the summary at least; the
  // conformance budget test fails such a verb, which is the prompt to shorten the consequence.
  return `${cutAtSentence(a.summary, Math.max(room, 80))}${tail}${pointer}`;
}

/** The MCP `Tool` this server advertises for one action (exported so the parity test reads the same shape). */
export function toolFor(a: ActionDef): Record<string, unknown> {
  const props = a.inputSchema.properties;
  const title = toolTitle(a.name);
  if (a.kind === 'read') {
    return {
      name: a.name,
      title,
      description: toolDescription(a),
      inputSchema: a.inputSchema,
      annotations: { title, readOnlyHint: true, openWorldHint: isOpenWorld(a) },
    };
  }
  // Every write carries both (the registry asserts it at load); a hand-built ActionDef that does not is
  // refused here rather than advertised with a guessed hint.
  const reversibility = a.reversibility;
  const tag = a.consequenceTag;
  if (reversibility === undefined || tag === undefined) {
    throw new Error(`toolFor: the write '${a.name}' declares no reversibility class or consequence tag (D159/D160).`);
  }
  const sentence = CONSEQUENCE_ENTRY_FOR_ACTION[a.name];
  // A write is idempotent for the SAME arguments when its key is required (§H-IDEMPOTENT) or when it
  // takes none at all (an absolute setter, the conformance gate's `IDEMPOTENCY_KEY_EXEMPT`). D213 (R12): a
  // write whose key the registry leaves optional is advertised with the key REQUIRED, because an agent seat
  // must pass it (`idempotency-contract.ts`), so it replays too.
  const required = advertisedRequired(a);
  const idempotent = required.includes('idempotencyKey') || !('idempotencyKey' in props);
  const annotations = {
    title,
    // MCP: `destructiveHint: false` means additive-only. Only a `correctable` write is (append-only); a
    // `reversible` one may overwrite state and a `final` one has no way back. D159: the verb's own
    // declared class decides, never the catalogue's.
    // A verb in DESTRUCTIVE_DESPITE_CLASS has a non-additive edge, so it claims nothing either.
    destructiveHint: reversibility !== 'correctable' || DESTRUCTIVE_DESPITE_CLASS[a.name] !== undefined,
    ...(idempotent ? { idempotentHint: true } : {}),
    openWorldHint: isOpenWorld(a),
  };
  const consequence: ConsequenceMeta = {
    tag,
    ...(sentence === undefined ? {} : { en: sentence.en, 'de-CH': sentence['de-CH'], reversibility }),
  };
  return {
    name: a.name,
    title,
    // A35 (critic F11): the consequence sentence reaches the MCP CLIENT here, appended to the
    // advertised description, so "the MCP client's confirmation prose" consumer is real: a client
    // deciding whether to call a governed write reads what it does and what can still be done after.
    description: toolDescription(a),
    inputSchema: keyIsOptional(a) ? { ...a.inputSchema, required: [...required] } : a.inputSchema,
    annotations,
    // D156: the description stays English; `_meta` carries both languages, the same entry the Studio
    // renders. D159/D160: every write also carries its declared class and its consequence tag.
    _meta: { [CONSEQUENCE_META_KEY]: consequence, [REVERSIBILITY_META_KEY]: reversibility },
  };
}

/**
 * N00: the workspace brief as an MCP RESOURCE, for clients that load resources. The URI names the
 * workspace (a book holds several, A23), so the brief is a TEMPLATE (`resources/templates/list`) and one
 * concrete resource per workspace the session may open (`resources/list`, through `list_workspaces`).
 */
export const BRIEF_RESOURCE_TEMPLATE = 'till://workspace/{id}/brief';

/** The brief's URI for one workspace. */
export function briefResourceUri(workspaceId: string): string {
  return `till://workspace/${encodeURIComponent(workspaceId)}/brief`;
}

const BRIEF_URI = /^till:\/\/workspace\/([^/]+)\/brief$/;

const VERB_URI = /^till:\/\/verb\/([a-z0-9_]+)$/;

/**
 * D213 (R16): `resources/read` of `till://verb/{name}`: the verb's whole description, its input schema, its
 * kind and annotations, as JSON. The tool list advertises the cut description and points here.
 */
export function readVerbResource(uri: string): { uri: string; mimeType: string; text: string } | undefined {
  const match = VERB_URI.exec(uri);
  if (match === null) return undefined;
  const action = getAction(match[1] as string);
  if (action === undefined) throw new Error(`unknown_resource: ${uri}`);
  const tool = toolFor(action);
  return {
    uri,
    mimeType: 'application/json',
    text: JSON.stringify({ name: action.name, title: tool.title, kind: action.kind, description: fullDescription(action), inputSchema: tool.inputSchema, annotations: tool.annotations }),
  };
}

/**
 * `resources/list`: one brief per workspace the session may open, read through the governed
 * `list_workspaces` exactly as a tool call would (a served subject sees only its own mandates).
 */
export function listBriefResources(deps: ApiDeps): { uri: string; name: string; description: string; mimeType: string }[] {
  const action = getAction('list_workspaces');
  if (action === undefined) return [];
  const listed = runGoverned(deps, action, {});
  if (!listed.ok || !Array.isArray(listed.workspaces)) return [];
  return (listed.workspaces as { workspaceId: string; name: string }[]).map((w) => ({
    uri: briefResourceUri(w.workspaceId),
    name: `${w.name}: workspace brief`,
    description: 'How this workspace books: the chart, VAT codes, Bankkonten, Buchungsregeln, the Hausregeln to follow, and what waits in Pendenzen (workspace_brief).',
    mimeType: 'application/json',
  }));
}

/**
 * `resources/read`: the brief of the workspace the URI names, rendered by running `workspace_brief`
 * through the GOVERNED dispatch under the session's seat (the G22 prompt precedent), so the per-section
 * read gates and the A35 trace apply exactly as for the tool. A verb refusal reads back as its Result
 * JSON; a URI that names no brief THROWS, which the client sees as a protocol error.
 */
export function readBriefResource(deps: ApiDeps, uri: string): { uri: string; mimeType: string; text: string } {
  const match = BRIEF_URI.exec(uri);
  if (match === null) throw new Error(`unknown_resource: ${uri}`);
  const workspaceId = decodeURIComponent(match[1] as string);
  const action = getAction('workspace_brief');
  const result = action === undefined ? err('unknown_action', { action: 'workspace_brief' }) : runGoverned(deps, action, { workspaceId });
  return { uri, mimeType: 'application/json', text: JSON.stringify(result) };
}

/**
 * Build the MCP `Server` with every action registered as a tool. No transport is connected yet.
 *
 * `pinnedActor` (A35 critic F12): the D13 actor is normally resolved from the client's DECLARED name
 * at `initialize`, which is a claim and not a credential. On a transport where the seat is knowable
 * from the CONNECTION itself (stdio: `till mcp` is by definition an agent process, and the Studio
 * never speaks stdio), the caller pins the actor and the declared name stops mattering, so a client
 * naming itself `till-studio` over stdio cannot shed the dial and the trace. On the shared HTTP door
 * the host pins the seat from the per-launch Studio key (`checkStudioKey`, `src/api/session.ts`):
 * the Studio seat needs the key, every other session is the governed `agent` seat, and a declared
 * client name is a trace label only. The residue (a local program that can read the served Studio
 * page) is stated in the A35 spec's threat model.
 *
 * `holdsStudioKey`: the host checked the Studio key of THIS connection and no served identity stands over it, so the person at
 * this machine's Studio speaks, as on the REST door (`studioRestDeps`): the identity is named `local_client`, which the copy judge
 * needs beside the host's local-file grant (`isFileHolder`). Absent for an agent, for stdio and for every served session.
 */
/** Remember what a local agent set up, read off the answer it was given (`./agent-presence.ts`). Never throws. */
function rememberMade(deps: ApiDeps, tool: string, args: Record<string, unknown>, result: CallToolResult, startedAt: string): void {
  const nested = tool === 'call_tool';
  const verb = nested ? args.name : tool;
  const input = nested ? args.args : args;
  const first = result.content?.[0];
  if (typeof verb !== 'string' || first === undefined || first.type !== 'text') return;
  try {
    const answer = JSON.parse(first.text) as Record<string, unknown>;
    noteAgentMade(deps.store, verb, (input ?? {}) as Record<string, unknown>, answer, startedAt);
  } catch {
    // An answer that is no JSON made nothing the first start follows.
  }
}

export function buildMcpServer(
  deps: ApiDeps,
  opts: { pinnedActor?: string; holdsStudioKey?: boolean; servedIdentity?: ServedIdentity; profile?: ToolProfile; connectionless?: boolean } = {},
): Server {
  const profile = opts.profile ?? 'full';
  const server = new Server(
    // The running package's version, so a client (and every directory that scans the server) sees
    // the release it talks to, not a placeholder.
    { name: 'tillbooks', version: TILL_PACKAGE_VERSION },
    // G22 (D127): `prompts` beside `tools`. One prompt per checklist template, rendered from the
    // governed `checklist_get` under the session actor (see `renderPromptOverActions`).
    // N00: `resources` beside them, the workspace brief per workspace (see `readBriefResource`).
    { capabilities: { tools: {}, prompts: {}, resources: {} }, instructions: instructionsFor(profile) },
  );

  // A35 §2a: ONE MCP CONNECTION IS ONE SESSION. The key is minted per `Server` (one per stdio
  // process, one per MCP-over-HTTP session), never taken from the client, so a session is not a
  // thing a caller can choose.
  // D213 (R17): a 2026-07-28 HTTP request has no connection (the revision removed sessions, and the
  // SDK builds one `Server` per request). Such a `Server` is `connectionless`: it carries NO key, so
  // its calls join the actor's open trace session by the idle gap, exactly as a REST call does
  // (`resolveAgentSession`), instead of opening one session per request.
  const transportKey = opts.connectionless === true ? undefined : `mcp-${randomUUID()}`;

  /**
   * The deps every request in THIS session runs under: the session actor (D13 / F12 pin / M01
   * served identity, resolved below exactly as before), the transport key and the client label.
   * Shared by the tool handler and the prompt handler, so a prompt can never run under a seat a
   * tool call would not.
   */
  const sessionDeps = (ctx?: ServerContext): ApiDeps => {
    // The declared client: the 2026-07-28 per-request envelope, else the 2025-era `initialize`.
    const clientInfo = declaredClientInfo(server, ctx);
    const served = opts.servedIdentity;
    const actor = served?.actor ?? opts.pinnedActor ?? resolveSessionActor(clientInfo);
    return {
      ...deps,
      actor,
      // G24 K6b: the seat origin of this session's request (one mint row: the MCP transport).
      origin: seatOrigin(actor, 'mcp'),
      ...(transportKey !== undefined ? { agentTransportKey: transportKey } : {}),
      ...(typeof clientInfo?.name === 'string' ? { agentClientLabel: clientInfo.name } : {}),
      ...(served !== undefined ? { subject: served.subject, identitySource: served.identitySource } : opts.holdsStudioKey === true ? { identitySource: 'local_client' as const } : {}),
    };
  };

  // v2 SDK: a handler is registered by its METHOD name (the v1 SDK took a request schema), and receives
  // the per-request `ctx` (which carries the 2026-07-28 envelope).
  server.setRequestHandler('prompts/list', () => ({
    prompts: [
      ...listChecklistPrompts().map((p) => ({
        name: p.name,
        description: p.description,
        arguments: CHECKLIST_PROMPT_ARGUMENTS.map((a) => ({ name: a.name, description: a.description, required: a.required })),
      })),
      // A43 section 5: the walk from any source to a settlement document, validated, reviewed and imported.
      { ...SETTLEMENT_FROM_SOURCE_PROMPT_DEF, arguments: SETTLEMENT_FROM_SOURCE_PROMPT_DEF.arguments.map((a) => ({ ...a })) },
      // The Einrichten hub: set the book up with the person, rendered over the governed setup_status.
      { ...EINRICHTEN_PROMPT_DEF, arguments: EINRICHTEN_PROMPT_DEF.arguments.map((a) => ({ ...a })) },
    ],
  }));

  server.setRequestHandler('prompts/get', (request, ctx) => {
    const rendered =
      request.params.name === SETTLEMENT_FROM_SOURCE_PROMPT
        ? renderSettlementFromSourcePrompt((request.params.arguments ?? {}) as Record<string, unknown>)
        : request.params.name === EINRICHTEN_PROMPT
          ? renderEinrichtenPrompt(sessionDeps(ctx), (request.params.arguments ?? {}) as Record<string, unknown>)
          : renderPromptOverActions(sessionDeps(ctx), request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>);
    return {
      description: rendered.description,
      messages: [{ role: 'user' as const, content: { type: 'text' as const, text: rendered.text } }],
    };
  });

  server.setRequestHandler('resources/list', (_request, ctx) => ({ resources: [...listBriefResources(sessionDeps(ctx)), { ...SETTLEMENT_FORMAT_RESOURCE }] }));

  server.setRequestHandler('resources/templates/list', () => ({
    resourceTemplates: [
      {
        uriTemplate: BRIEF_RESOURCE_TEMPLATE,
        name: 'workspace brief',
        description: 'How a workspace books, in one read (workspace_brief); {id} is the workspace id from list_workspaces.',
        mimeType: 'application/json',
      },
      {
        uriTemplate: VERB_RESOURCE_TEMPLATE,
        name: 'verb reference',
        description: 'One tool\'s whole description, input schema and annotations; {name} is the tool name. A long tool description ends with a pointer here.',
        mimeType: 'application/json',
      },
    ],
  }));

  server.setRequestHandler('resources/read', (request, ctx) => ({
    contents: [
      request.params.uri === SETTLEMENT_FORMAT_RESOURCE_URI
        ? readSettlementFormatResource()
        : (readVerbResource(request.params.uri) ?? readBriefResource(sessionDeps(ctx), request.params.uri)),
    ],
  }));

  /** The first start's «Dein Agent» row: a local agent seat only, never a served person and never the Studio. */
  const presenceOf = (seat: ApiDeps): boolean => opts.servedIdentity === undefined && seat.actor !== STUDIO_ACTOR;

  server.setRequestHandler('tools/list', (_request, ctx) => {
    const seat = sessionDeps(ctx);
    if (presenceOf(seat)) noteAgent(deps.store, seat.agentClientLabel, deps.clock.now());
    return {
    // N01 US-N01.9: the process's profile decides what is LISTED; every verb still answers a call.
    // `toolFor` builds the wire `Tool` from the registry (its JSON Schema is the action's own, passed
    // through untouched); the SDK's `Tool` type is the shape it already is.
    tools: actionsForProfile(profile).map(toolFor) as unknown as Tool[],
    };
  });

  server.setRequestHandler('tools/call', async (request, ctx) => {
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    // D13: the audit actor is whatever THIS session declared at `initialize`, not a per-call field
    // and not a server-wide constant. `getClientVersion()` returns the client identity captured
    // during the initialize handshake, so it is fixed for the life of the session and every call in
    // that session inherits it. An unrecognised client is the governed `agent` seat on EVERY host
    // (the seating rule in `session.ts`); `deps.actor` is the REST face's actor and is never a
    // fallback here, which is what closed the `till up` / dev-bridge bypass (F-08).
    // M01: in served mode the identity came from the reverse proxy (D105), so the proxy-attested actor
    // WINS over both the stdio pin and the client's declared D13 name (a served client cannot shed its
    // subject by naming itself something else), and its subject + identity source ride onto the deps so
    // `whoami` can name them. Local sessions have no `servedIdentity`, so this is the pre-M01 path.
    // All of that is `sessionDeps()`, shared with the prompt handler.
    // Our content-only shape is a valid `CallToolResult`. No tool declares an `outputSchema`, so the SDK's
    // per-era projection (`projectCallToolResult`) is the identity here and is not called.
    // G24 K6b (US-G24.46): the seat origin minted for this request lives only for it; a copy of these deps kept past
    // the request is refused by every gated verb (`origin_retired`).
    const seat = sessionDeps(ctx);
    try {
      const startedAt = deps.clock.now();
      if (presenceOf(seat)) noteAgent(deps.store, seat.agentClientLabel, startedAt);
      const result: CallToolResult = await callToolAsync(seat, request.params.name, args);
      if (presenceOf(seat)) rememberMade(deps, request.params.name, args, result, startedAt);
      return result;
    } finally {
      retireOrigin(seat.origin);
    }
  });

  return server;
}

/** A payroll test file's leftover counts as abandoned when nobody wrote it for this long. */
export const SHADOW_TIDY_AFTER_MS = 6 * 60 * 60 * 1000;

/**
 * Open a store and assemble the per-server `ApiDeps` (agent actor, system clock/ids).
 *
 * `hostPorts` carries the RUNTIME-wired live ports (the EBICS bank wire, D108). In the OSS core it is
 * absent and every network step degrades honestly; the packaged runtime resolves it via
 * `resolveEbicsRuntime()` and passes it here. Absent members stay ABSENT (not explicit `undefined`),
 * which is what the honest-degradation path reads under `exactOptionalPropertyTypes`.
 */
export function makeApiDeps(
  dbPath?: string,
  hostPorts: HostEbicsPorts = {},
  // D198: the settlement feed's Keychain and fetch, and P00 S1: the shop channel's Keychain and calls,
  // when the host wired them. A host takes both from `resolveOutboundHostPorts` (E07: with their notes).
  extra: { settlementFeed?: SettlementFeedPort | undefined; shopChannel?: ShopChannelPort | undefined } = {},
  /** O01 §2e: the TILL that started this one holds the book until it says so (`till up` alone passes it). */
  parentHold?: ParentHold,
): { deps: ApiDeps; store: SqliteStore } {
  // The copy before a database upgrade (`./pre-upgrade-backup.ts`). This is the one place every host
  // opens the real book, and the store calls `beforeUpgrade` at the last moment the old book is still
  // the old book. It throws when a copy was due and could not be written (the default choice); the
  // open is then refused and the book is not upgraded.
  const store = new SqliteStore({
    location: dbPath ?? ':memory:',
    beforeUpgrade: hostBeforeUpgrade(),
    parentHold,
  });
  // Lohn L2 (R-L55): what a killed restore left of a payroll test file is finished or cleared when the book opens.
  // Held by the TILL that started this one, nothing beside the book is touched either: `till up` tidies on the release.
  if (parentHold?.held !== true) shadowTidy(store, SHADOW_TIDY_AFTER_MS);
  // The copy of a book a killed restore or try left in the temporary folder.
  sweepBookLeftovers();
  // US-A07.33: a VAT period sealed before TILL kept returns gets its row now, before any verb is served; on a held book at
  // the release, for the same reason.
  if (parentHold?.held !== true) takeOverSealedPeriods(store, { clock: systemClock, ids: systemIdGen });
  // G08 §4: the host is the ONLY thing that wires `DiagnosticsPort`, and until it did, `guarded()`'s
  // `deps.diagnostics?.record(...)` was permanently undefined. The port itself records nothing while
  // the user's `capture` preference is off, which is the opt-in, so wiring it here is not a default
  // change: it is what makes the opt-in reachable at all.
  const deps: ApiDeps = {
    store,
    clock: systemClock,
    ids: systemIdGen,
    actor: 'agent',
    // G24 K6b: the host's base deps, before any request: admitted by no gated verb (one mint row). Each request
    // of a session re-mints its seat (`sessionDeps`), each REST request its own (`local-http.ts`).
    origin: hostOrigin(),
    diagnostics: makeDiagnosticsPort(),
    ...(hostPorts.ebicsTransport !== undefined ? { ebicsTransport: hostPorts.ebicsTransport } : {}),
    ...(hostPorts.ebicsKeystore !== undefined ? { ebicsKeystore: hostPorts.ebicsKeystore } : {}),
    ...(extra.settlementFeed !== undefined ? { settlementFeed: extra.settlementFeed } : {}),
    ...(extra.shopChannel !== undefined ? { shopChannel: extra.shopChannel } : {}),
  };
  return { deps, store };
}

/**
 * Start the MCP server on stdio. Opens a SqliteStore at `dbPath` (or an ephemeral `:memory:` db when
 * none is given), builds the server, and connects the stdio transport.
 *
 * The STORE is returned alongside the handle because the caller owns shutdown: closing it is what
 * checkpoints the write-ahead log, and a process that exits without doing so leaves the WAL to grow.
 *
 * D213 (R17): under `negotiate` (the default) the v2 SDK's `serveStdio` owns the era decision: the
 * client's opening message picks it, ONE `Server` from the factory is pinned for the connection, and a
 * 2025-era client (`initialize` first) is served exactly as a hand-wired stdio server served it before.
 * Under `2025-11-25` the server is connected the pre-v2 way, which answers the 2025 handshake only.
 * `stdio` is injectable so a test drives this very entry over a pipe pair.
 */
export async function startMcpServer(
  opts: {
    dbPath?: string;
    profile?: ToolProfile;
    protocol?: McpProtocolMode;
    stdio?: { stdin: Readable; stdout: Writable };
    /** Where this process keeps its presence file (default: the install's support directory). */
    supportDir?: string;
  } = {},
): Promise<{ store: SqliteStore; close: () => Promise<void> }> {
  // D108: attach the private live bank wire when the operator configured one; otherwise the EBICS
  // network steps degrade honestly. Resolved once at startup and shared by every session's deps.
  const hostPorts = await resolveEbicsRuntime();
  const opened = makeApiDeps(opts.dbPath, hostPorts, resolveOutboundHostPorts());
  const { store } = opened;
  // P00 (critic F7, F8): the shop's retention and orphan-credential sweep, once per start, for every workspace.
  sweepShopAtStart(store, { clock: opened.deps.clock, shopChannel: opened.deps.shopChannel });
  // Critic R2 m2: and once a day while the stdio server runs.
  const stopShopSweep = startShopDailySweep(store, { clock: opened.deps.clock, shopChannel: opened.deps.shopChannel });
  // N02 (D183): stdio is a LOCAL door (the agent runs on this computer), so it may hand TILL a receipt by
  // path, confined to `files.source_roots`. `till serve` builds its deps through `makeApiDeps` too and
  // never gets this grant.
  // `updateCacheDir` (O01 §2d): this agent reads what the Studio's TILL last heard from npm, a warning above all; it asks nothing.
  const deps: ApiDeps = { ...opened.deps, localFiles: { home: homedir() }, updateCacheDir: resolveSupportDir() };
  // F12: the stdio door IS the agent door (the Studio never speaks stdio), so the seat is pinned
  // from the transport and a client-declared `till-studio` name cannot shed the dial or the trace.
  const build = (): Server => buildMcpServer(deps, { pinnedActor: 'agent', ...(opts.profile !== undefined ? { profile: opts.profile } : {}) });
  // The Studio is another process on this book: this one tells it, beside `up.lock`, that its agent is here
  // (`agent-presence.ts`). From the agent's first list or call on, until this process ends.
  const openedPath = (store.db as unknown as { name?: unknown }).name;
  const stopPresence = publishLocalPresence(store, { supportDir: opts.supportDir ?? resolveSupportDir(), dbPath: typeof openedPath === 'string' ? openedPath : ':memory:', now: () => deps.clock.now() });
  const transport = opts.stdio === undefined ? new StdioServerTransport() : new StdioServerTransport(opts.stdio.stdin, opts.stdio.stdout);
  if ((opts.protocol ?? DEFAULT_MCP_PROTOCOL_MODE) === '2025-11-25') {
    const server = build();
    await server.connect(transport);
    return {
      store,
      close: () => {
        stopShopSweep();
        stopPresence();
        return server.close();
      },
    };
  }
  const handle = serveStdio(build, { transport });
  return {
    store,
    close: () => {
      stopShopSweep();
      stopPresence();
      return handle.close();
    },
  };
}
