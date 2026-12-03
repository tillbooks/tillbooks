/**
 * D213 R2, THE ONE-TIME PASTE PAGE: `GET /till-secret/<workspaceId>/<token>` serves one plain form, `POST` to
 * the same path stores the pasted feed token in the Keychain (`redeemSettlementPaste`, `settlement/source.ts`).
 *
 * WHY NOT A VERB, AND WHY NOT THE STUDIO. A verb is an MCP tool too, and a token pasted through a tool call
 * is a token in a transcript. The page is plain HTML the engine serves itself: no Studio code, no script at
 * all, no external asset, one field and one button, in de-CH ("du").
 *
 * HOW IT IS SECURED:
 *  - Only on a host that serves the Studio in LOCAL mode (mounted beside the drop face), behind THE localhost
 *    guard (`local-guard.ts`: Host must be loopback, a foreign Origin is refused) like every face.
 *  - The URL token is the capability: 32 random bytes, stored hashed, single-use, short-lived
 *    (`secrets.paste_page_minutes`), found only under the workspace the path names.
 *  - The POST is same-origin only: Origin must be present and equal to `http://<Host>`, `Sec-Fetch-Site`
 *    (when the browser sends it) must be `same-origin`, the body must be `application/x-www-form-urlencoded`
 *    of at most `PASTE_BODY_MAX` bytes, and it must carry the form nonce the page rendered (derived from the
 *    URL token). A cross-site form cannot know the path, cannot forge Origin, and is refused before the body
 *    is read.
 *  - Every answer sets a strict CSP (`default-src 'none'`, the one inline style allowed by its hash, `form-action
 *    'self'`, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` (the URL
 *    never leaves in a Referer), `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
 *  - The pasted value is never echoed, logged or put in an answer; a refusal says only what went wrong.
 *
 * WHAT THE PAGE DOES NOT PROVE (security review, third round): that a PERSON pasted. The agent that asked for
 * the link holds its URL and can POST to it. The Studio's own credential cannot be checked here: it is a
 * per-tab request header (`x-till-studio-key`, a session token a Studio tab gets by redeeming a one-time
 * ticket or by signing a challenge with its paired device key, `app/src/lib/studio-key.ts`), sent only by
 * Studio code; a script-less page opened in a fresh tab carries none, and a cookie was rejected on purpose
 * (`up.ts`: cookies are not isolated by port). So the page is NOT owner-attested, and the engine treats it so:
 * a paste into a link an AGENT minted only fills a fresh Keychain item and touches no source. Its reference
 * reaches a pull only when a PERSON saves the source with it (no governed seat may save a source), within an
 * hour, once, for the address the link named (`pastedLocatorBoundTo`). A link a person asked for
 * (`requestSecret` from a person's seat, whose answer the agent never sees) records the reference itself.
 */

import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { describeSettlementPaste, redeemSettlementPaste } from '../core/settlement/source.js';
import { PASTE_PATH_PREFIX, pasteFormNonce, pasteSessionByToken, pastePageOn } from '../core/secrets/pasteSession.js';
import { describeShopPaste, redeemShopPaste, shopPasteLinkExists } from '../core/shop/verbs.js';
import { SchemaNewerThanRuntimeError } from '../core/store/generation.js';
import { isBusyError } from '../core/store/sqlite-store.js';
import type { Result } from '../core/result.js';
import { wiredContext, type ApiDeps } from './registry.js';

export { PASTE_PATH_PREFIX };
/** The largest form body the page accepts (a token is at most 512 characters). */
export const PASTE_BODY_MAX = 4096;
/**
 * P00 (D229): the shop's one-time paste links, `GET|POST /till-secret/shop/<workspaceId>/<token>`. The same page
 * rules as the settlement link (the guard, the CSP and headers, same-origin POST, the form nonce, single use,
 * expiry, the paste page setting); the merchant's client id and secret go to the shop channel port's
 * `storeCredential` through `redeemShopPaste`, never into an answer, a log or the book.
 */
export const SHOP_PASTE_PATH_PREFIX = `${PASTE_PATH_PREFIX}shop/`;
/** The probe path the guard test uses (any path under the prefix). */
export const PASTE_PROBE_PATH = `${PASTE_PATH_PREFIX}probe/probe`;

const STYLE = `body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem;color:#1d1d1b;background:#faf8f3}h1{font-size:1.25rem;font-weight:600}p{color:#55524a}form{display:flex;gap:.5rem}input{flex:1;font:inherit;padding:.5rem;border:1px solid #b8b2a3;border-radius:6px;background:#fff}button{font:inherit;padding:.5rem 1rem;border:0;border-radius:6px;background:#8a6d2f;color:#fff}.addr{font:600 1.05rem/1.4 ui-monospace,Menlo,monospace;color:inherit;word-break:break-all}.warn{font-weight:600;color:#9b2c1f}@media (prefers-color-scheme:dark){body{color:#ece9e1;background:#1b1a17}p{color:#b3ad9f}input{background:#26241f;color:#ece9e1;border-color:#4a463d}}`;
const STYLE_HASH = createHash('sha256').update(STYLE, 'utf8').digest('base64');
/** The page's Content-Security-Policy: nothing loads, nothing runs, the form posts only here. */
export const PASTE_CSP = `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;

function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="de-CH"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
}

/** What the page shows about one open link (`describeSettlementPaste`). */
export interface PasteView {
  system: string;
  processor: string;
  /** The full feed address (host and path) the token will be sent to. */
  address: string;
  askedBy: 'agent' | 'person';
  /** True when it is the address a person saved for the source, false when not, null when no source is saved. */
  savedMatches: boolean | null;
}

/**
 * The form, for one open link. Exported for the suites (no external reference, the CSP). Critic F2: the full
 * address stands out (it is printed as text, never a link), who asked for the link is named, and a warning
 * stands above the field when the address is not the one a person saved for the source.
 */
export function pasteFormHtml(view: PasteView, token: string): string {
  const warning =
    view.savedMatches === true
      ? ''
      : view.savedMatches === false
        ? '<p class="warn">Achtung: Das ist nicht die gespeicherte Adresse dieser Quelle. Füge den Token nur ein, wenn du dieser Adresse traust.</p>'
        : '<p class="warn">Achtung: Für diese Quelle ist noch keine Adresse gespeichert. Füge den Token nur ein, wenn du dieser Adresse traust.</p>';
  return page(
    'Token einfügen',
    `<h1>Token für ${esc(view.system)} / ${esc(view.processor)}</h1>` +
      `<p class="addr">${esc(view.address.replace(/^https?:\/\//, ''))}</p>` +
      `<p>Angefragt von: ${view.askedBy === 'agent' ? 'einem Agenten' : 'einer Person'}</p>` +
      warning +
      `<form method="post" autocomplete="off"><input type="hidden" name="nonce" value="${esc(pasteFormNonce(token))}">` +
      `<input type="password" name="secret" aria-label="Token" required minlength="16" maxlength="512" autocomplete="off" spellcheck="false" autofocus>` +
      `<button type="submit">Speichern</button></form>`,
  );
}

const MESSAGES: Readonly<Record<string, string>> = {
  paste_link_unknown: 'Diesen Link gibt es nicht.',
  paste_link_used: 'Dieser Link wurde schon benutzt. Lass dir einen neuen geben.',
  paste_link_expired: 'Dieser Link ist abgelaufen. Lass dir einen neuen geben.',
  paste_page_off: 'Die Einmal-Seite ist ausgeschaltet.',
  paste_form_invalid: 'Dieses Formular stammt nicht von dieser Seite.',
  invalid_input: 'Das sieht nicht wie ein Token aus (16 bis 512 Zeichen). Versuch es nochmals.',
  secret_store_unavailable: 'Auf diesem Computer gibt es keinen Schlüsselbund für den Token.',
  secret_store_failed: 'Der Schlüsselbund hat den Token nicht angenommen. Ist er entsperrt?',
  forbidden_origin: 'Dieses Formular wurde nicht von dieser Seite gesendet.',
  store_busy: 'TILL ist gerade beschäftigt. Versuch es gleich nochmals.',
};

function statusOf(result: Result): number {
  if (result.ok) return 200;
  switch (result.error) {
    case 'paste_link_unknown':
      return 404;
    case 'paste_link_used':
    case 'paste_link_expired':
      return 410;
    case 'paste_page_off':
    case 'paste_form_invalid':
    case 'forbidden_origin':
      return 403;
    case 'store_busy':
      return 503;
    default:
      return 422;
  }
}

function send(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': PASTE_CSP,
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(html);
}

function refusalPage(result: Result): string {
  const code = result.ok ? '' : result.error;
  return page('Token einfügen', `<h1>Nicht gespeichert</h1><p>${esc(MESSAGES[code] ?? 'Das hat nicht geklappt.')}</p>`);
}

/** `<workspaceId>/<token>` of a paste path, or null. A shop path (`shop/<workspaceId>/<token>`) is never one. */
export function parsePastePath(pathname: string): { workspaceId: string; token: string } | null {
  if (!pathname.startsWith(PASTE_PATH_PREFIX) || pathname.startsWith(SHOP_PASTE_PATH_PREFIX)) return null;
  const parts = pathname.slice(PASTE_PATH_PREFIX.length).split('/');
  if (parts.length !== 2 || parts[0] === '' || parts[1] === '') return null;
  let workspaceId: string;
  try {
    workspaceId = decodeURIComponent(parts[0] as string);
  } catch {
    return null;
  }
  return { workspaceId, token: parts[1] as string };
}

/** Same-origin only (module note). Null when the request may post. */
export function rejectCrossOriginPost(headers: IncomingMessage['headers']): string | null {
  const origin = headers.origin;
  const host = headers.host;
  if (typeof origin !== 'string' || typeof host !== 'string') return 'forbidden_origin';
  if (origin !== `http://${host}`) return 'forbidden_origin';
  const site = headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin') return 'forbidden_origin';
  const type = headers['content-type'];
  if (typeof type !== 'string' || type.split(';')[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded') return 'paste_form_invalid';
  return null;
}

function readBody(req: IncomingMessage, cap: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      if (over) return;
      total += c.length;
      if (total > cap) {
        over = true;
        resolve(null);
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

function guardedEngine(deps: ApiDeps, run: () => Result): Result {
  try {
    deps.store.assertGenerationKnown();
    return run();
  } catch (e) {
    if (e instanceof SchemaNewerThanRuntimeError) return { ok: false, error: 'schema_newer_than_runtime' } as Result;
    if (isBusyError(e)) return { ok: false, error: 'store_busy' } as Result;
    throw e;
  }
}

/**
 * Serve one paste-page request (the guard has passed). Resolves true when answered; false for a method this
 * face does not serve, so the host falls through.
 */
export async function servePastePage(deps: ApiDeps, req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
  if (req.method !== 'GET' && req.method !== 'POST') return false;
  // P00: the shop's own links live under their own prefix and never reach the settlement route below.
  if (pathname.startsWith(SHOP_PASTE_PATH_PREFIX)) return serveShopPastePage(deps, req, res, pathname);
  const parsed = parsePastePath(pathname);
  const row = parsed === null ? undefined : pasteSessionByToken(deps.store, parsed.workspaceId, parsed.token);
  if (parsed === null || row === undefined) {
    if (req.method === 'POST') req.resume();
    send(res, 404, refusalPage({ ok: false, error: 'paste_link_unknown' } as Result));
    return true;
  }
  // The page writes nothing in a person's name: the paste is recorded as the page, for whoever asked.
  const ctx = wiredContext({ ...deps, actor: 'paste_page' }, row.workspace_id);
  if (req.method === 'GET') {
    const view = guardedEngine(deps, () => describeSettlementPaste(ctx, parsed.token));
    if (!view.ok) {
      send(res, statusOf(view), refusalPage(view));
      return true;
    }
    send(res, 200, pasteFormHtml(view as unknown as PasteView, parsed.token));
    return true;
  }
  const cross = rejectCrossOriginPost(req.headers);
  if (cross !== null) {
    req.resume();
    const refused = { ok: false, error: cross } as Result;
    send(res, statusOf(refused), refusalPage(refused));
    return true;
  }
  const raw = await readBody(req, PASTE_BODY_MAX);
  if (raw === null) {
    send(res, 413, refusalPage({ ok: false, error: 'invalid_input' } as Result));
    return true;
  }
  const form = new URLSearchParams(raw);
  const answer = guardedEngine(deps, () => redeemSettlementPaste(ctx, parsed.token, { secret: form.get('secret') ?? undefined, nonce: form.get('nonce') ?? undefined }));
  if (!answer.ok) {
    send(res, statusOf(answer), refusalPage(answer));
    return true;
  }
  // A paste into a link an AGENT asked for only fills the Keychain item: a person still saves the source with
  // its reference (module note). The page says so in one line.
  const attached = (answer as unknown as { attached?: unknown }).attached === true;
  send(
    res,
    200,
    page(
      'Token gespeichert',
      attached
        ? '<h1>Gespeichert</h1><p>Der Token liegt im Schlüsselbund. Du kannst dieses Fenster schliessen.</p>'
        : '<h1>Gespeichert</h1><p>Der Token liegt im Schlüsselbund. Verwendet wird er erst, wenn du die Quelle damit speicherst.</p>',
    ),
  );
  return true;
}

// --- P00, the shop's paste page ------------------------------------------------------------------------

/** `<workspaceId>/<token>` of a shop paste path, or null. */
export function parseShopPastePath(pathname: string): { workspaceId: string; token: string } | null {
  if (!pathname.startsWith(SHOP_PASTE_PATH_PREFIX)) return null;
  const parts = pathname.slice(SHOP_PASTE_PATH_PREFIX.length).split('/');
  if (parts.length !== 2 || parts[0] === '' || parts[1] === '') return null;
  let workspaceId: string;
  try {
    workspaceId = decodeURIComponent(parts[0] as string);
  } catch {
    return null;
  }
  return { workspaceId, token: parts[1] as string };
}

/** The shop form: the store the credentials are for, the client id and secret of the merchant's own app. */
export function shopPasteFormHtml(storeDomain: string, token: string): string {
  return page(
    'Shop-Zugang einfügen',
    `<h1>Zugang für deinen Shopify-Shop</h1>` +
      `<p class="addr">${esc(storeDomain)}</p>` +
      `<p>Füge Client-ID und Secret der App ein, die du im Dev Dashboard von Shopify für diesen Shop erstellt hast, oder nur ein älteres Admin-Token. Niemand von TILL fragt dich je danach.</p>` +
      `<form method="post" autocomplete="off"><input type="hidden" name="nonce" value="${esc(pasteFormNonce(token))}">` +
      `<input type="text" name="clientId" aria-label="Client-ID" maxlength="64" autocomplete="off" spellcheck="false" autofocus>` +
      `<input type="password" name="clientSecret" aria-label="Secret" maxlength="256" autocomplete="off" spellcheck="false">` +
      `<input type="password" name="accessToken" aria-label="Admin-Token (älter, statt Client-ID und Secret)" maxlength="256" autocomplete="off" spellcheck="false">` +
      `<button type="submit">Speichern</button></form>`,
  );
}

const SHOP_MESSAGES: Readonly<Record<string, string>> = {
  ...MESSAGES,
  invalid_input: 'Füll entweder Client-ID und Secret aus oder nur das Admin-Token, nicht beides und nicht nichts.',
  secret_store_failed: 'Die Zugangsdaten wurden nicht gespeichert (Form falsch oder Schlüsselbund gesperrt). Versuch es nochmals.',
  secret_store_unavailable: 'Auf diesem Computer gibt es keinen Schlüsselbund für die Zugangsdaten.',
  transport_missing: 'Auf diesem Computer gibt es keinen Schlüsselbund für die Zugangsdaten.',
};

function shopRefusalPage(result: Result): string {
  const code = result.ok ? '' : result.error;
  return page('Shop-Zugang einfügen', `<h1>Nicht gespeichert</h1><p>${esc(SHOP_MESSAGES[code] ?? 'Das hat nicht geklappt.')}</p>`);
}

async function serveShopPastePage(deps: ApiDeps, req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
  const parsed = parseShopPastePath(pathname);
  if (parsed === null || !guardedExists(deps, parsed.workspaceId, parsed.token)) {
    if (req.method === 'POST') req.resume();
    send(res, 404, shopRefusalPage({ ok: false, error: 'paste_link_unknown' } as Result));
    return true;
  }
  const ctx = wiredContext({ ...deps, actor: 'paste_page' }, parsed.workspaceId);
  if (req.method === 'GET') {
    const view = guardedEngine(deps, () => describeShopPaste(ctx, parsed.token));
    if (!view.ok) {
      send(res, statusOf(view), shopRefusalPage(view));
      return true;
    }
    send(res, 200, shopPasteFormHtml((view as unknown as { storeDomain: string }).storeDomain, parsed.token));
    return true;
  }
  const cross = rejectCrossOriginPost(req.headers);
  if (cross !== null) {
    req.resume();
    const refused = { ok: false, error: cross } as Result;
    send(res, statusOf(refused), shopRefusalPage(refused));
    return true;
  }
  const raw = await readBody(req, PASTE_BODY_MAX);
  if (raw === null) {
    send(res, 413, shopRefusalPage({ ok: false, error: 'invalid_input' } as Result));
    return true;
  }
  const form = new URLSearchParams(raw);
  if (form.get('nonce') !== pasteFormNonce(parsed.token)) {
    send(res, 403, shopRefusalPage({ ok: false, error: 'paste_form_invalid' } as Result));
    return true;
  }
  if (!pastePageOn(ctx)) {
    send(res, 403, shopRefusalPage({ ok: false, error: 'paste_page_off' } as Result));
    return true;
  }
  const answer = guardedEngine(deps, () =>
    redeemShopPaste(ctx, parsed.token, {
      clientId: form.get('clientId') ?? undefined,
      clientSecret: form.get('clientSecret') ?? undefined,
      accessToken: form.get('accessToken') ?? undefined,
    }),
  );
  if (!answer.ok) {
    send(res, statusOf(answer), shopRefusalPage(answer));
    return true;
  }
  send(res, 200, page('Shop-Zugang gespeichert', '<h1>Gespeichert</h1><p>Die Zugangsdaten liegen im Schlüsselbund. Verbinde den Shop jetzt mit dem Token dieses Links; du kannst dieses Fenster schliessen.</p>'));
  return true;
}

function guardedExists(deps: ApiDeps, workspaceId: string, token: string): boolean {
  try {
    return shopPasteLinkExists(deps.store, workspaceId, token);
  } catch {
    return false;
  }
}
