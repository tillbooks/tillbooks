/**
 * The local HTTP router: the ONE door from HTTP into the action registry.
 *
 * The engine has two HTTP faces, and both resolve the SAME 60-action registry (`registry.ts`):
 *
 *  - `/mcp`, the MCP server over `StreamableHTTPServerTransport` (D12), what the Studio speaks.
 *  - `POST /api/:action`, the older REST dispatcher (`handleRest`), kept as the rollback seam for
 *    `fetchTransport`. It is DEV-BRIDGE ONLY and is off unless a host opts in (`{ rest: true }`).
 *
 * They used to be mounted separately by each host, and that is how Blocker-2 happened: the M-4
 * remediation guarded `/mcp` and left `/api/:action` wide open, so any website in the user's browser
 * could POST `post_entry` at the Studio dev server and land an immutable journal entry in the real
 * ledger. The fix is structural rather than another copy of the check: faces are declared in ONE
 * table here, dispatch walks that table, and the localhost guard runs before the table is consulted
 * for a match. A face added to the table inherits the guard; a face NOT in the table is not reachable
 * at all. `faces` is exported off the router so the guard test probes exactly what dispatch serves,
 * which means a new face cannot be added without the test covering it.
 *
 * Routing decides FIRST, the guard decides SECOND. That order is deliberate and load-bearing for
 * `till serve`, which mounts the MCP face alone: a request for `/api/post_entry` there must 404
 * (that face does not exist on this host) rather than 403 (it exists and you may not have it).
 *
 * THE GUARD IS NOT AN IDENTITY. Host and Origin stop a browser page; they say nothing about which
 * local program is calling. The human `studio` seat is therefore held only with the Studio
 * key (`session.ts`), checked AFTER the guard on both faces: `/mcp` seats a session without it as the
 * governed `agent`, and `/api/:action` refuses a call without it (critic probe P6, 2026-10-12).
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { retireOrigin, seatOrigin } from '../core/origin.js';

import { rejectNonLocal } from './local-guard.js';
import { createMcpHttpHandler } from './mcp-http.js';
import { BOOK_ZONE_HEADER, handleRestAsync } from './rest.js';
import { checkStudioKey, resolveServedRequest, servedRateKey, STUDIO_ACTOR, type HostStudioKey } from './session.js';
import { createStudioDoorHandler, STUDIO_DOOR_PREFIX, STUDIO_REOPEN_PATH, type StudioDoor } from './studio-door.js';
import type { ServedModeConfig } from './served-mode.js';
import type { ApiDeps } from './registry.js';
import { DROP_FACE_PREFIX, DROP_RESOLVE_PATH, handleDropCall } from './drop-face.js';
import { PASTE_PATH_PREFIX, PASTE_PROBE_PATH, servePastePage } from './paste-face.js';
import { HEALTHZ_PATH, serveHealthz } from './healthz.js';
import { clientIpOf, createRateLimiter, resolveRateLimit, type RateLimitConfig, type RateDecision } from './rate-limit.js';

/** The mount path for the MCP endpoint. Kept in one place so every host agrees. */
export const MCP_PATH = '/mcp';
/** The mount prefix for the REST twins. */
export const REST_PREFIX = '/api/';

/** One HTTP face of the engine. Every face in the router's table reaches the shared registry. */
export interface LocalFace {
  /** Diagnostic name, and what the guard test reports when a face is unprotected. */
  name: string;
  /** A concrete path this face serves, so a test can probe every declared face generically. */
  probePath: string;
  /** Does this face serve that path? */
  matches(pathname: string): boolean;
  /** Serve it. The guard has already passed by the time this runs. */
  serve(req: IncomingMessage, res: ServerResponse, parsedBody?: unknown): Promise<boolean>;
}

/**
 * The hard cap on a single REST request body (G18 US-G18.4, the named prerequisite before the E00
 * chunk lane ships). An unbounded body reader in front of a 500 MB migration workflow is an
 * invitation to discover the limit in production, so `readBody` refuses a body over this cap with a
 * structured 413-shaped Result rather than buffering it. Sized to admit ONE chunk-lane payload: a
 * chunk carries at most `MAX_FILE_BYTES` of binary, ~1.34x as base64, inside a small JSON envelope.
 */
export const MAX_BODY_BYTES = 48 * 1024 * 1024;

/** A body over the cap. Carried out of `readBody` so the REST face can answer 413, never 500. */
class BodyTooLargeError extends Error {
  constructor(readonly bytes: number, readonly max: number) {
    super('request_body_too_large');
  }
}

export interface LocalHttpOptions {
  /**
   * Mount the REST twins alongside `/mcp`. The hosts that serve the Studio (the dev bridge and
   * `till up`) set this, together with `studioKey`; `till serve` does not: the REST face is the
   * Studio's own bridge (D25) and that host serves no Studio.
   */
  rest?: boolean;
  /** Override the REST body cap (`MAX_BODY_BYTES`). For tests; production uses the default. */
  maxBodyBytes?: number;
  /**
   * M01: the served-mode trust boundary (see `served-mode.ts`). When `enabled`, BOTH faces require the
   * proxy-attested subject header on every request (`missing_subject` otherwise) and resolve identity
   * from it (D105). Absent or disabled means local mode: the header is never read, D13 resolution
   * applies, and this is byte-for-byte the pre-M01 behaviour.
   */
  servedMode?: ServedModeConfig;
  /**
   * The Studio key (`session.ts`) of the host that SERVES the Studio (`till up`, the dev bridge), as a
   * string or a live source read on every request (D166 rotation). In local mode it is the only way to the human `studio` seat on either face: the
   * MCP face seats a session without it as the governed `agent`, and the REST face refuses a call
   * without it. Absent, no request on this router can be the Studio (the REST face then refuses every
   * call, which is fail-closed for a host that mounts it without a Studio to hand the key to).
   */
  studioKey?: HostStudioKey;
  /**
   * D166: the Studio door (`studio-door.ts`), `POST /studio/reopen` and `POST /studio/rotate-key`.
   * `till up` mounts it in local mode only; absent, the face does not exist on this host.
   */
  studioDoor?: StudioDoor;
  /**
   * D263: the per-IP and per-subject limits. Defaults to `resolveRateLimit(process.env, served)`,
   * which THROWS on a malformed value; on by default in served mode, off on a local install.
   */
  rateLimit?: RateLimitConfig;
}

export interface LocalHttpRouter {
  /** The faces this router serves, in dispatch order. */
  faces: readonly LocalFace[];
  /**
   * Serve one request. Resolves `true` when this router answered it (including a 403 refusal), and
   * `false` when no face matched, which is the host's cue to 404 or fall through to its own stack.
   */
  handle(req: IncomingMessage, res: ServerResponse, parsedBody?: unknown): Promise<boolean>;
  /** How many MCP sessions are live (diagnostics and tests). */
  sessionCount(): number;
  /** Close every live MCP session. The shared store is NOT closed: the caller owns it. */
  closeAll(): Promise<void>;
}

/** The request path, independent of the Host header (which an attacker controls and we do not trust). */
export function pathnameOf(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? '/', 'http://localhost').pathname;
  } catch {
    return '/';
  }
}

/**
 * Read a full request body as a UTF-8 string, BOUNDED by `cap` (G18 US-G18.4). The running total is
 * checked as chunks arrive, so a hostile or runaway body is refused (and the socket destroyed) the
 * moment it crosses the cap, never after it is fully buffered.
 */
function readBody(req: IncomingMessage, cap: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      if (over) return; // already over the cap: drain and discard so the socket does not stall.
      total += c.length;
      if (total > cap) {
        // Reject the moment the cap is crossed, but keep draining rather than destroying the socket,
        // so the REST face can flush its 413 response to the client instead of aborting the connection.
        over = true;
        reject(new BodyTooLargeError(total, cap));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!over) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

/** D263: the 429 a refused request gets. `Retry-After` is whole seconds (RFC 9110 section 10.2.3). */
function sendRateLimited(req: IncomingMessage, res: ServerResponse, decision: RateDecision): void {
  const seconds = decision.retryAfterSeconds ?? 1;
  res.writeHead(429, { 'content-type': 'application/json', 'retry-after': String(seconds) });
  res.end(
    JSON.stringify({
      ok: false,
      error: 'rate_limited',
      limit: decision.limit,
      retryAfterSeconds: seconds,
      message: `Too many requests. Try again in ${seconds} s.`,
    }),
  );
  req.resume();
}

/**
 * Assemble the router over the shared registry. Neither face takes its seat from `deps.actor` in local
 * mode: the Studio key (`opts.studioKey`) is the only way to the `studio` seat (`session.ts`).
 */
export function createLocalHttpRouter(deps: ApiDeps, opts: LocalHttpOptions = {}): LocalHttpRouter {
  const servedMode = opts.servedMode;
  const studioKey = opts.studioKey;
  // The MCP face owns its served handling end to end (it holds the sessions), so it gets the config
  // directly. This mirrors why `rejectNonLocal` is applied in both places: `createMcpHttpHandler` is
  // exported and must be safe when mounted on its own, never dependent on a wrapper remembering a rule.
  const mcp = createMcpHttpHandler(deps, {
    ...(servedMode !== undefined ? { servedMode } : {}),
    ...(studioKey !== undefined ? { studioKey } : {}),
  });
  const bodyCap = opts.maxBodyBytes ?? MAX_BODY_BYTES;
  const served = servedMode !== undefined && servedMode.enabled;
  const limiter = createRateLimiter(opts.rateLimit ?? resolveRateLimit(process.env, served));

  /**
   * The REST face's seat in LOCAL mode: the human `studio` seat with this launch's Studio key, and a
   * refusal without it. Refused rather than demoted to `agent`, deliberately: the REST twins are the
   * Studio's own bridge (D25), and a caller that is not the Studio has the MCP face, where it gets the
   * governed seat together with the dial, the trace and the approval pointer an agent is owed. Done
   * BEFORE the body is read, so an unauthenticated caller cannot make this host buffer anything.
   */
  function studioRestDeps(req: IncomingMessage, res: ServerResponse): { deps: ApiDeps } | { refused: true } {
    const key = checkStudioKey(req.headers, studioKey);
    // Clause 5 (re-cut 2.1): the Studio's own door names its identity `local_client` explicitly, so the copy judge can
    // tell the person at this machine's keyboard from a caller whose identity is unknown (the scheduler carries none).
    if (key === 'valid') return { deps: { ...deps, actor: STUDIO_ACTOR, origin: seatOrigin(STUDIO_ACTOR, 'rest'), identitySource: 'local_client' } };
    sendJson(res, 401, {
      ok: false,
      error: key === 'absent' ? 'studio_key_required' : 'studio_key_invalid',
      message:
        key === 'absent'
          ? 'The REST bridge is the Studio\'s own door and needs the Studio key. An agent speaks MCP on /mcp.'
          : 'This request carries a Studio key this TILL does not hold (it was never issued here, or it was rotated). The Studio reopens itself with the current key.',
    });
    return { refused: true };
  }

  /**
   * M01: the REST face's per-request served identity, or a `missing_subject` refusal. Returns
   * `{ deps }` to dispatch with, or `{ refused: true }` when the response was already written. Only
   * reached in served mode; local mode seats through `studioRestDeps`.
   */
  function servedRestDeps(
    req: IncomingMessage,
    res: ServerResponse,
    config: ServedModeConfig,
  ): { deps: ApiDeps } | { refused: true } {
    // D264: a personal API token or the proxy-attested subject (`resolveServedRequest`).
    const identity = resolveServedRequest(deps.store, req.headers, config);
    if ('refused' in identity) {
      sendJson(res, identity.status, {
        ok: false,
        error: identity.error,
        ...(identity.reason !== undefined ? { reason: identity.reason } : {}),
        message: identity.message,
      });
      return { refused: true };
    }
    return {
      deps: {
        ...deps,
        actor: identity.actor,
        // G24 K6b: the served REST face's seat, minted per request (one mint row).
        origin: seatOrigin(identity.actor, 'rest'),
        subject: identity.subject,
        identitySource: identity.identitySource,
      },
    };
  }

  const mcpFace: LocalFace = {
    name: 'mcp',
    probePath: MCP_PATH,
    matches: (pathname) => pathname === MCP_PATH,
    async serve(req, res, parsedBody) {
      await mcp.handleRequest(req, res, parsedBody);
      return true;
    },
  };

  const restFace: LocalFace = {
    name: 'rest',
    probePath: `${REST_PREFIX}create_workspace`,
    matches: (pathname) => pathname.startsWith(REST_PREFIX),
    async serve(req, res) {
      // Anything but a POST, or a bare `/api/`, is not a REST call: report it unserved so the host
      // falls through to its own stack (in dev, that is Vite serving the SPA).
      const action = pathnameOf(req).slice(REST_PREFIX.length);
      if (req.method !== 'POST' || action === '') return false;
      const served = servedMode !== undefined && servedMode.enabled ? servedMode : undefined;
      // LOCAL mode: the Studio key decides the seat, before a byte of the body is read. A refused
      // caller's body is drained unread, so the 401 flushes instead of stalling the socket.
      let seatDeps: ApiDeps | undefined;
      if (served === undefined) {
        const local = studioRestDeps(req, res);
        if ('refused' in local) {
          req.resume();
          return true;
        }
        seatDeps = local.deps;
      }
      let raw: string;
      try {
        raw = await readBody(req, bodyCap);
      } catch (e) {
        // A body over the cap is a bounded, structured refusal (413), never an unbounded buffer and
        // never the generic 500 the outer handler would otherwise report (G18 US-G18.4).
        if (e instanceof BodyTooLargeError) {
          sendJson(res, 413, { ok: false, error: 'request_body_too_large', max: e.max, bytes: e.bytes });
          return true;
        }
        throw e;
      }
      // M01: resolve the served identity for THIS request (or refuse missing_subject). Done after the
      // body cap and method checks so a malformed request is answered the same way in either mode, but
      // BEFORE dispatch, so no verb ever runs under the shared fallback actor in served mode.
      if (served !== undefined) {
        const attested = servedRestDeps(req, res, served);
        if ('refused' in attested) return true;
        seatDeps = attested.deps;
      }
      // Unreachable (one branch above always seats or refuses), and fail-closed if that ever changes.
      if (seatDeps === undefined) throw new Error('rest face: no seat was resolved for this request');
      const input = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
      // D142: awaited, so a verb the host runs off the main thread (`bank_sync`) answers here too.
      // G24 K6b (US-G24.46): the seat origin minted for this request lives only for it; a copy of these deps kept past
      // the request is refused by every gated verb (`origin_retired`).
      let result: Awaited<ReturnType<typeof handleRestAsync>>;
      try {
        result = await handleRestAsync(action, input, seatDeps);
      } finally {
        retireOrigin(seatDeps.origin);
      }
      // The book's zone seam: an ok workspace call states the book's `time.zone` beside the body, never in it.
      sendJson(res, result.status, result.body, result.bookZone === undefined ? {} : { [BOOK_ZONE_HEADER]: result.bookZone });
      return true;
    },
  };

  /**
   * N02 (D183): the drop page's face (`drop-face.ts`): seated by the Studio key exactly like the REST
   * twins, before the body is read, and mounted only beside them in LOCAL mode. Not a registry verb, so no
   * MCP session reaches it.
   */
  const dropFace: LocalFace = {
    name: 'studio-drop',
    probePath: DROP_RESOLVE_PATH,
    matches: (pathname) => pathname.startsWith(DROP_FACE_PREFIX),
    async serve(req, res) {
      const op = pathnameOf(req).slice(DROP_FACE_PREFIX.length);
      if (req.method !== 'POST' || op === '') return false;
      const local = studioRestDeps(req, res);
      if ('refused' in local) {
        req.resume();
        return true;
      }
      let raw: string;
      try {
        raw = await readBody(req, bodyCap);
      } catch (e) {
        if (e instanceof BodyTooLargeError) {
          sendJson(res, 413, { ok: false, error: 'request_body_too_large', max: e.max, bytes: e.bytes });
          return true;
        }
        throw e;
      }
      const input = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
      let answer: ReturnType<typeof handleDropCall>;
      try {
        answer = handleDropCall(local.deps, op, input);
      } finally {
        retireOrigin(local.deps.origin);
      }
      sendJson(res, answer.status, answer.body);
      return true;
    },
  };

  /**
   * D213 R2: the one-time paste page (`paste-face.ts`). Seated by its single-use URL token, not the Studio key
   * (a browser opening a fresh link carries no key header), and mounted only where the drop face is: a host
   * that serves the Studio in LOCAL mode. The guard below runs in front of it like every face; the face adds
   * its own same-origin rule for the POST.
   */
  const pasteFace: LocalFace = {
    name: 'paste-page',
    probePath: PASTE_PROBE_PATH,
    matches: (pathname) => pathname.startsWith(PASTE_PATH_PREFIX),
    serve: (req, res) => servePastePage(deps, req, res, pathnameOf(req)),
  };

  // D166: the door is a face like the others, so the guard below runs in front of it too.
  const door = opts.studioDoor === undefined ? undefined : createStudioDoorHandler(opts.studioDoor);
  const doorFace: LocalFace | undefined =
    door === undefined
      ? undefined
      : {
          name: 'studio-door',
          probePath: STUDIO_REOPEN_PATH,
          matches: (pathname) => pathname.startsWith(STUDIO_DOOR_PREFIX),
          serve: (req, res) => door(req, res),
        };

  const faces: readonly LocalFace[] = [
    mcpFace,
    ...(opts.rest === true ? [restFace] : []),
    ...(opts.rest === true && (servedMode === undefined || !servedMode.enabled) ? [dropFace, pasteFace] : []),
    ...(doorFace !== undefined ? [doorFace] : []),
  ];

  return {
    faces,

    async handle(req, res, parsedBody) {
      const pathname = pathnameOf(req);
      // D263: liveness + a readable book, before the guard, the subject and the limiter: a monitor
      // needs no account, and the answer carries nothing but ok (healthz.ts).
      if (pathname === HEALTHZ_PATH) {
        serveHealthz(req, res, deps.store);
        return true;
      }
      const face = faces.find((f) => f.matches(pathname));
      if (face === undefined) return false;

      // THE guard, in front of every face, before a body is read or a verb is resolved. A rebound
      // page must never reach the registry (and through it post_entry / issue_invoice / send_invoice).
      const rejection = rejectNonLocal(req);
      if (rejection !== null) {
        sendJson(res, 403, { ok: false, error: rejection.error, message: rejection.detail });
        return true;
      }

      // D263: the per-IP bucket first (it charges callers who are not signed in too), then the
      // per-subject one once the proxy-attested subject is known. Both before a body is read.
      if (limiter.config.enabled) {
        const byIp = limiter.checkIp(clientIpOf(req, limiter.config, served));
        if (!byIp.ok) {
          sendRateLimited(req, res, byIp);
          return true;
        }
        const subject = servedMode !== undefined ? servedRateKey(deps.store, req.headers, servedMode) : null;
        if (subject !== null) {
          const bySubject = limiter.checkSubject(subject);
          if (!bySubject.ok) {
            sendRateLimited(req, res, bySubject);
            return true;
          }
        }
      }

      try {
        return await face.serve(req, res, parsedBody);
      } catch (cause) {
        // A bridge fault (bad JSON, a missing dist build) is reported as a readable Result, never as
        // a crash and never as a protocol error.
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: 'bridge_error', detail: String(cause) });
        } else {
          res.end();
        }
        return true;
      }
    },

    sessionCount: () => mcp.sessionCount(),
    closeAll: () => mcp.closeAll(),
  };
}
