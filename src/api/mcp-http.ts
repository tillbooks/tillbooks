/**
 * The MCP server over StreamableHTTP: the transport the Studio speaks (D12).
 *
 * The browser cannot speak stdio, so the second adapter face is not a bespoke REST bridge but the
 * SAME MCP server reached over `StreamableHTTPServerTransport`. The Studio is therefore an MCP
 * client in the literal sense, not the semantic one, and the product claim ("the GUI and the agent
 * are two clients of one engine") is true at the wire. `till mcp` keeps stdio for agent subprocesses:
 * both faces build the identical `Server` from the identical registry.
 *
 * Sessions are STATEFUL: `initialize` mints a session id, and every later request carries it in the
 * `mcp-session-id` header. That is what makes D13 possible, because a session is the only place an
 * actor can be declared once and inherited. Each session owns its own `Server` and transport but
 * SHARES the one `SqliteStore`, so the Studio and an agent land on one database by construction.
 *
 * `enableJsonResponse` is on: a tool call is a short request/response, and holding an SSE stream
 * open per browser tab buys nothing here and costs a long-lived connection.
 *
 * D213 (R17): TWO ERAS ON ONE DOOR. The 2026-07-28 revision removed sessions and the `initialize`
 * handshake: a modern request carries the protocol version and the client's identity in its own `_meta`
 * envelope. Under `negotiate` (the default, `McpProtocolMode`) this door routes each request by the v2
 * SDK's own predicate (`isLegacyRequest`): a 2025-era request (the Studio, every shipped client) takes the
 * sessionful path above, unchanged; a modern one is answered by `createMcpHandler` with a fresh `Server`
 * per request. The seat rule is the SAME on both: the Studio key (or the served subject) the request itself
 * carries decides the seat, read per request, and a modern request without the key that declares the
 * Studio's name is refused exactly as a keyless Studio `initialize` is. Under `2025-11-25` no request is
 * classified and the door is byte for byte the pre-v2 one.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';

import { CLIENT_INFO_META_KEY, createMcpHandler, isLegacyRequest } from '@modelcontextprotocol/server';
import type { AuthInfo, McpHttpHandler as SdkMcpHttpHandler, McpRequestContext, Transport } from '@modelcontextprotocol/server';
import { NodeStreamableHTTPServerTransport, toNodeHandler, toWebRequest } from '@modelcontextprotocol/node';
import type { NodeMcpRequestHandler } from '@modelcontextprotocol/node';

import { buildMcpServer, httpToolProfile, resolveProtocolMode, type McpProtocolMode, type ToolProfile } from './mcp.js';
import { rejectNonLocal } from './local-guard.js';
import {
  checkStudioKey,
  resolveServedRequest,
  resolveSessionActor,
  STUDIO_ACTOR,
  STUDIO_CLIENT_NAME,
  type HostStudioKey,
  type ServedIdentity,
  type StudioKeyCheck,
} from './session.js';
import type { ServedModeConfig } from './served-mode.js';
import type { ApiDeps } from './registry.js';

// Re-exported so a caller mounting the HTTP face has the session vocabulary (D13) in one import.
export { resolveSessionActor, STUDIO_CLIENT_NAME, AGENT_CLIENT_NAME, STUDIO_KEY_HEADER } from './session.js';

/** A mounted MCP HTTP endpoint: one handler, N live sessions. */
export interface McpHttpHandler {
  /** Handle one request (POST a message, GET the stream, DELETE the session). */
  handleRequest(req: IncomingMessage, res: ServerResponse, parsedBody?: unknown): Promise<void>;
  /** How many sessions are currently live (used by tests and diagnostics). */
  sessionCount(): number;
  /** Close every live session. The shared store is NOT closed: the caller owns it. */
  closeAll(): Promise<void>;
}

/** Options for the MCP-over-HTTP handler. */
export interface McpHttpOptions {
  /**
   * M01: the served-mode trust boundary. When `enabled`, every request must carry the proxy-attested
   * subject (`missing_subject` otherwise), the resolved identity (D105) is pinned for the session, and
   * a later request whose subject differs is refused (`subject_changed`). Absent means local mode: the
   * header is never read and D13 resolution applies, byte-for-byte as before.
   */
  servedMode?: ServedModeConfig;
  /**
   * The Studio key of the host that serves the Studio (`till up`, the dev bridge), read on every
   * request so a rotation (D166) bites at once, on open sessions too. A session
   * opened with it is the human `studio` seat; a session opened without it is the governed `agent`
   * seat, whatever client name it declares; a session opened with any OTHER key is refused. Absent
   * (`till serve`, which serves no Studio) means no request can hold the Studio seat on this host.
   */
  studioKey?: HostStudioKey;
  /**
   * D213 (R17): which protocol eras this door serves (`McpProtocolMode`). Absent means the process's
   * setting: `TILL_MCP_PROTOCOL`, else `negotiate`.
   */
  protocol?: McpProtocolMode;
  /**
   * D257 item 5: a fixed tool profile for every session of this door (tests, a host that pins one). Absent means
   * the rule of `profileFor`: the Studio seat lists `full`, every other session follows `agent.http_tools`.
   */
  toolProfile?: ToolProfile;
}

/** One live MCP session: its transport plus, in served mode, the subject it was opened for. */
interface McpSession {
  transport: NodeStreamableHTTPServerTransport;
  /** M01: the proxy-attested subject this session was opened for; undefined in local mode. */
  subject?: string;
  /** True when the session was opened with the Studio key, so every later request must carry it too. */
  studio?: boolean;
}

/** The refusal for a request that presented a Studio key this host did not mint (or not any more). */
const STUDIO_KEY_INVALID = {
  ok: false,
  error: 'studio_key_invalid',
  message:
    'This request carries a Studio key this TILL does not hold (it was never issued here, or it was rotated). The Studio reopens itself with the current key.',
} as const;

/** The refusal for a local session that declares the Studio's name but carries no key. */
const STUDIO_KEY_REQUIRED = {
  ok: false,
  error: 'studio_key_required',
  message:
    'The Studio needs the Studio key, which reaches it out of band (TILL.app, the opened link, or a reopen). An agent connects under its own name.',
} as const;

/** The most an `initialize` body may be before it is refused unread (it is a few hundred bytes). */
const MAX_INIT_BODY_BYTES = 1024 * 1024;

/**
 * The most any other POST body this door reads itself may be (under `negotiate`, to classify the era of a
 * request that opens no session). The v2 SDK's own default bound, so a body the SDK would take is taken.
 */
const MAX_MESSAGE_BODY_BYTES = 4 * 1024 * 1024;

/**
 * The `AuthInfo.clientId` under which this door hands a modern request's seat to the per-request
 * `Server` factory. The v2 SDK's `createMcpHandler` builds the `Server` itself; `authInfo` is its one
 * documented pass-through from the caller to that factory, and it is never read from the request.
 */
const SEAT_CLIENT_ID = 'tillbooks-seat';

/** The seat a modern request runs under, resolved by this door before the SDK sees the request. */
interface ModernSeat {
  pinnedActor: string;
  /** The request carried this host's Studio key and is no served one (`buildMcpServer`). */
  holdsStudioKey?: boolean;
  served?: ServedIdentity;
}

/** Read and parse a JSON request body, bounded. */
function readJsonBody(
  req: IncomingMessage,
  cap: number = MAX_INIT_BODY_BYTES,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; message: string }> {
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      if (over) return;
      total += c.length;
      if (total > cap) {
        over = true;
        resolvePromise({ ok: false, status: 413, message: 'Request body too large' });
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (over) return;
      try {
        resolvePromise({ ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown });
      } catch {
        resolvePromise({ ok: false, status: 400, message: 'Parse error' });
      }
    });
    req.on('error', () => resolvePromise({ ok: false, status: 400, message: 'Request aborted' }));
  });
}

/**
 * Does this JSON-RPC body (one message or a batch) declare the Studio's client name: in a 2025-era
 * `initialize`, or (D213 R17) in the 2026-07-28 per-request envelope of any message?
 */
function declaresStudioName(body: unknown): boolean {
  const messages = Array.isArray(body) ? body : [body];
  return messages.some((m) => {
    const msg = m as { method?: unknown; params?: { clientInfo?: { name?: unknown }; _meta?: Record<string, unknown> } } | null;
    if (msg === null || typeof msg !== 'object') return false;
    if (msg.method === 'initialize' && msg.params?.clientInfo?.name === STUDIO_CLIENT_NAME) return true;
    const envelopeClient = msg.params?._meta?.[CLIENT_INFO_META_KEY] as { name?: unknown } | undefined;
    return envelopeClient?.name === STUDIO_CLIENT_NAME;
  });
}

/** The seat a modern request's factory was handed through `authInfo`, or the governed agent seat. */
function seatFrom(ctx: McpRequestContext): ModernSeat {
  const seat = ctx.authInfo?.clientId === SEAT_CLIENT_ID ? (ctx.authInfo.extra?.seat as ModernSeat | undefined) : undefined;
  // Fail closed: a request that reached the factory without this door's seat is the governed agent.
  return seat ?? { pinnedActor: resolveSessionActor(undefined, 'absent') };
}

/**
 * Build an MCP-over-HTTP handler over the shared registry. `deps.actor` is NOT consulted for the
 * seat, and neither is the client's declared name: every local MCP session is seated by the rule in
 * `session.ts` (the per-launch Studio key seats `studio`, anything else is `agent`), on this host and
 * on every other one. The seat is PINNED at session open (`buildMcpServer`'s `pinnedActor`), so the
 * name a client declares at `initialize` is never consulted for it.
 */
export function createMcpHttpHandler(deps: ApiDeps, opts: McpHttpOptions = {}): McpHttpHandler {
  const sessions = new Map<string, McpSession>();
  const servedMode = opts.servedMode;
  const studioKey = opts.studioKey;
  const protocol = opts.protocol ?? resolveProtocolMode([], process.env);

  /**
   * D257 item 5: what a session LISTS. The Studio's own seat lists `full` as before (it calls verbs by name and
   * shows no tool list); every other session lists `essentials` unless a person set `agent.http_tools` to `full`
   * (`httpToolProfile`). A list never changes what may run: an unlisted verb answers `call_tool` and a direct
   * `tools/call` under the same seat, dial and trace.
   */
  function profileFor(pinnedActor: string): ToolProfile {
    if (opts.toolProfile !== undefined) return opts.toolProfile;
    return pinnedActor === STUDIO_ACTOR ? 'full' : httpToolProfile(deps.store);
  }

  // D213 (R17): the 2026-07-28 face, built on first use. `legacy: 'reject'` because 2025-era traffic
  // never reaches it (this door routes that to the sessionful path). The SDK's default `responseMode`
  // (`auto`) answers with one JSON body unless a handler emits a message before its result, which no
  // handler here does, so the wire is the `enableJsonResponse` one below (`json` would say the same and
  // print a warning on every start). One `Server` per request, `connectionless` (no trace key).
  let modern: { sdk: SdkMcpHttpHandler; node: NodeMcpRequestHandler } | undefined;
  function modernFace(): { sdk: SdkMcpHttpHandler; node: NodeMcpRequestHandler } {
    if (modern === undefined) {
      const sdk = createMcpHandler(
        (ctx) => {
          const seat = seatFrom(ctx);
          const profile = profileFor(seat.pinnedActor);
          return buildMcpServer(
            deps,
            seat.served !== undefined
              ? { servedIdentity: seat.served, pinnedActor: seat.pinnedActor, connectionless: true, profile }
              : { pinnedActor: seat.pinnedActor, holdsStudioKey: seat.holdsStudioKey === true, connectionless: true, profile },
          );
        },
        { legacy: 'reject' },
      );
      modern = { sdk, node: toNodeHandler(sdk) };
    }
    return modern;
  }

  async function openSession(
    req: IncomingMessage,
    res: ServerResponse,
    parsedBody: unknown,
    served: ServedIdentity | undefined,
    key: StudioKeyCheck,
  ): Promise<void> {
    const session: McpSession = { transport: undefined as unknown as NodeStreamableHTTPServerTransport };
    if (served !== undefined) session.subject = served.subject;
    if (key === 'valid') session.studio = true;
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (id) => {
        sessions.set(id, session);
      },
      onsessionclosed: (id) => {
        sessions.delete(id);
      },
    });
    session.transport = transport;
    transport.onclose = () => {
      const id = transport.sessionId;
      if (id !== undefined) sessions.delete(id);
    };
    // One Server per session, so the session's actor (D13, or the M01 served identity) is bound for the
    // life of that session. The cast is a tsconfig artefact, not a doubt about the transport: this repo
    // runs `exactOptionalPropertyTypes`, and the SDK declares `onclose` through a getter/setter pair
    // whose getter can return undefined, which that flag reads as incompatible with the `Transport` port.
    //
    // THE SEAT IS PINNED HERE, from the Studio key the request carried, and never left to the name the
    // client declares at `initialize` (critic probe P6). A served identity still wins over the pin
    // inside `buildMcpServer`, exactly as before.
    const pinnedActor = resolveSessionActor(undefined, key);
    const profile = profileFor(pinnedActor);
    await buildMcpServer(deps, served !== undefined ? { servedIdentity: served, pinnedActor, profile } : { pinnedActor, holdsStudioKey: key === 'valid', profile }).connect(
      transport as unknown as Transport,
    );
    await transport.handleRequest(req, res, parsedBody);
  }

  /**
   * M01: the served identity for this request, or a refusal already written to `res`, or null (local).
   * `missing_subject` refuses a served request with no header BEFORE any session opens or any tool is
   * listed (spec §8). This runs inside `createMcpHttpHandler` rather than only in the router because
   * the handler is exported and must be safe mounted alone, exactly as `rejectNonLocal` is.
   */
  function servedIdentityFor(req: IncomingMessage, res: ServerResponse): ServedIdentity | 'refused' | null {
    if (servedMode === undefined || !servedMode.enabled) return null;
    // D264: a personal API token or the proxy-attested subject, resolved on EVERY request.
    const identity = resolveServedRequest(deps.store, req.headers, servedMode);
    if ('refused' in identity) {
      res.writeHead(identity.status, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: false,
          error: identity.error,
          ...(identity.reason !== undefined ? { reason: identity.reason } : {}),
          message: identity.message,
        }),
      );
      return 'refused';
    }
    return identity;
  }

  return {
    async handleRequest(req, res, parsedBody) {
      // M-4: the localhost guard runs FIRST, on every request. A rebound page must never reach the
      // transport (and through it post_entry / send_invoice) at all.
      //
      // `local-http.ts` already applies the SAME shared function in front of every face, so for a
      // routed request this is a second evaluation of one implementation, not a second copy of the
      // rule. It stays because `createMcpHttpHandler` is exported: a host that mounts this handler
      // on its own must not be able to end up unguarded, which is exactly the mistake Blocker-2 was.
      const rejection = rejectNonLocal(req);
      if (rejection !== null) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: rejection.error, message: rejection.detail }));
        return;
      }

      // M01: resolve (and require) the served subject before any session work, so `missing_subject`
      // is answered on /mcp before a tool is ever listed.
      const served = servedIdentityFor(req, res);
      if (served === 'refused') return;

      // The Studio key, checked on EVERY request in constant time (`session.ts`). A key this host did
      // not mint is refused outright rather than demoted: it is either a Studio tab left over from an
      // earlier start (which must re-open the printed link, not silently become an agent) or a guess.
      const key = checkStudioKey(req.headers, studioKey);
      if (key === 'invalid') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify(STUDIO_KEY_INVALID));
        return;
      }

      const header = req.headers['mcp-session-id'];
      const sessionId = Array.isArray(header) ? header[0] : header;
      const existing = sessionId === undefined ? undefined : sessions.get(sessionId);
      if (existing !== undefined) {
        // A Studio session stays bound to the key: a request on it WITHOUT the key is not the Studio,
        // however it learned the session id, and is refused rather than served under the human seat.
        if (existing.studio === true && key !== 'valid') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: false,
              error: 'studio_key_required',
              message: 'This MCP session belongs to the Studio: every request on it must carry the Studio key.',
            }),
          );
          return;
        }
        // M01: a session belongs to ONE authenticated subject. The proxy strips and resets the subject
        // on every request, so a request on this session carrying a DIFFERENT subject is a reused
        // session id, never a legitimate identity switch: refuse rather than serve it under the pinned
        // actor. (In local mode `served` is null and `existing.subject` is undefined, so this is inert.)
        if (served !== null && existing.subject !== undefined && served.subject !== existing.subject) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: false,
              error: 'subject_changed',
              message: 'This MCP session was opened for a different subject. Start a new session.',
            }),
          );
          return;
        }
        await existing.transport.handleRequest(req, res, parsedBody);
        return;
      }
      // D213 (R17): under `negotiate`, a request that opens no session is classified by the SDK's own
      // predicate. A 2026-07-28 request (it carries the per-request envelope) is answered by the modern
      // face; everything else falls through to the 2025-era path below, unchanged. The body is read here
      // (bounded) when the host did not parse it, and handed on, so either path reads it once.
      let body = parsedBody;
      if (protocol === 'negotiate' && req.method === 'POST') {
        if (body === undefined) {
          const read = await readJsonBody(req, MAX_MESSAGE_BODY_BYTES);
          if (!read.ok) {
            res.writeHead(read.status, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: read.message }, id: null }));
            return;
          }
          body = read.value;
        }
        // The SDK's Node adapters take a structural request; `exactOptionalPropertyTypes` wants `method`
        // and `url` present, which a POST to this door always has.
        const nodeReq = { method: 'POST', url: req.url ?? '/mcp', headers: req.headers, [Symbol.asyncIterator]: () => req[Symbol.asyncIterator]() };
        const probe = await toWebRequest(nodeReq, body);
        if (!(await isLegacyRequest(probe, body))) {
          // The same refusal a keyless Studio `initialize` gets (critic R3-B2), for the modern opening:
          // the name never grants the Studio seat, it can only lose one.
          if (key === 'absent' && served === null && declaresStudioName(body)) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify(STUDIO_KEY_REQUIRED));
            return;
          }
          // The seat, from what THIS request carries: the served subject, else the Studio key.
          const seat: ModernSeat = { pinnedActor: resolveSessionActor(undefined, key), ...(served !== null ? { served } : { holdsStudioKey: key === 'valid' }) };
          const authInfo: AuthInfo = { token: '', clientId: SEAT_CLIENT_ID, scopes: [], extra: { seat } };
          await modernFace().node({ ...nodeReq, auth: authInfo }, res, body);
          return;
        }
      }

      // No session yet (or an id we do not know): this must be an `initialize`. The transport itself
      // rejects anything else with the protocol's own 400/404, so no hand-rolled check is needed.
      //
      // A LOCAL session opened WITHOUT the key that declares the Studio's own name is REFUSED rather
      // than seated as the agent (critic R3-B2). The name never grants the Studio seat; here it can
      // only lose one: a Studio tab that has no key (opened without the printed link, or holding the
      // key of an earlier start) is told so (`studio_key_required`) and shows the person how to get
      // back in, instead of quietly running the person's clicks through the agent dial. In served mode
      // the proxy-attested subject is the identity and the key plays no part, so this does not apply.
      if (key === 'absent' && served === null && req.method === 'POST') {
        if (body === undefined) {
          const read = await readJsonBody(req);
          if (!read.ok) {
            res.writeHead(read.status, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: read.message }, id: null }));
            return;
          }
          body = read.value;
        }
        if (declaresStudioName(body)) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify(STUDIO_KEY_REQUIRED));
          return;
        }
      }
      await openSession(req, res, body, served ?? undefined, key);
    },

    sessionCount: () => sessions.size,

    async closeAll() {
      const live = [...sessions.values()];
      sessions.clear();
      const face = modern;
      modern = undefined;
      await Promise.all([...live.map((s) => s.transport.close()), ...(face !== undefined ? [face.sdk.close()] : [])]);
    },
  };
}
