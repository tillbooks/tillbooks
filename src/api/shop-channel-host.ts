/**
 * P00 S1, THE SHIPPED HOST FOR THE SHOP CHANNEL (`ShopChannelPort`): a Shopify store's client credentials in
 * the macOS login Keychain, every request in a child process. The shape is D198's settlement feed host
 * (`settlement-feed-host.ts`), extended by the client credentials exchange and the staged upload.
 *
 * THE SECRET AND THE TOKEN NEVER TOUCH THE BOOK, A FILE, A LOG, A PROCESS ARGUMENT LIST, AN ERROR OR AN ANSWER.
 *  - Stored with `security -i`, the command read from STDIN, so the secret is not in `ps` output. Only values
 *    of a quoting-safe shape are admitted (letters, digits and `. _ ~ + / = -`), checked before the write.
 *  - Read with `security find-generic-password -w`: the value arrives on the child's stdout, into this
 *    process's memory only.
 *  - A call runs in a child `node` process that receives its whole job (client id, secret or cached token,
 *    query) as JSON on STDIN, with an environment of proxy and certificate settings only, and answers one JSON
 *    line on stdout; its stderr is discarded. The child exchanges the credentials at
 *    `POST https://<store>/admin/oauth/access_token` (`grant_type=client_credentials`) when no cached token is
 *    given, then POSTs the query to `https://<store>/admin/api/<version>/graphql.json` with
 *    `X-Shopify-Access-Token`. Redirects are refused, so neither the secret nor the token ever follows one.
 *  - The access token (24 hours, `expires_in`) is cached in THIS process's memory, keyed by locator AND store
 *    domain, so a token is only ever sent to the store that issued it. Within five minutes of its expiry it is
 *    renewed by a fresh exchange before the call; if that renewal fails the call fails closed
 *    (`credential_expired`), never with the stale token. It is dropped on `unauthorized` (the next call
 *    exchanges again), on a new or deleted credential.
 *  - A merchant with a legacy custom-app admin access token may store that instead: it is sent as is (no
 *    exchange, no expiry, no renewal) and is a secret exactly like the client secret.
 *  - The module ships no client id or secret of its own: every merchant connects their own app.
 *  - A stored credential is BOUND to the store it was given for (critic N1 F1): a call naming any other store
 *    answers `store_mismatch` before a child starts. The staged upload takes bytes only and reads no file
 *    (F3); its target must be a named public https host, never an IP literal or `localhost`.
 *
 * Residuals, as in D198: a base64 or double-encoded echo is not blanked; `spawnSync` blocks the calling
 * thread for the length of a call; any process of the same user can read the Keychain item through
 * `/usr/bin/security` (the guarantee covers the MCP doors, not other local programs).
 *  - Every string an answer carries is blanked of the secret and the token in every spelling an echo may use.
 *  - The store domain must be `<name>.myshopify.com`; anything else is refused BEFORE a process starts. The
 *    staged upload sends the file (and never the token) to exactly the https target `stagedUploadsCreate`
 *    returned, nowhere else.
 *
 * Service `till-shop-channel`, account = the engine's locator (`shp-<hex>`, minted at random by the engine).
 *
 * Only on macOS. Elsewhere `resolveShopChannelPort` answers undefined and the verbs say so
 * (`transport_missing`, `secret_store_unavailable`): no fallback to the environment or a file.
 * `TILL_SHOP_CHANNEL=off` switches the port off on a Mac too (a test host, a served install).
 */

import { spawnSync as nodeSpawnSync } from 'node:child_process';

import type {
  ShopChannelFailure,
  ShopChannelGraphqlAnswer,
  ShopChannelGraphqlRequest,
  ShopChannelPort,
  ShopChannelUploadAnswer,
  ShopChannelUploadRequest,
} from '../core/context.js';
import { textPattern } from '../core/text/pattern.js';

/** The Keychain service of the shop channels' client credentials. */
export const SHOP_KEYCHAIN_SERVICE = 'till-shop-channel';
/** The engine's locator: `shp-` and 8 to 64 lower-case hex digits. */
export const SHOP_LOCATOR_SHAPE = /^shp-[0-9a-f]{8,64}$/;
const STORE_DOMAIN_SHAPE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;
const API_VERSION_SHAPE = /^(?:\d{4}-\d{2}|unstable)$/;
// Kept small on purpose (critic N1 F4): the longest stored value, `cc:` + domain (77) + `:` + id (64) + `:` +
// secret (256), is 402 characters, far under the Keychain value cap of 700, itself far under the ~4096 bytes at
// which `security -i` splits a line.
const CLIENT_ID_SHAPE = /^[A-Za-z0-9_-]{8,64}$/;
const SECRET_SHAPE = /^[A-Za-z0-9._~+/=-]{16,256}$/;
const TOKEN_SHAPE = /^[A-Za-z0-9._~+/=-]{8,512}$/;
const MIME_SHAPE = /^[a-z0-9]+\/[a-z0-9][a-z0-9.+-]{0,126}$/i;
const FILENAME_SHAPE = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,199}$/;
const RESOURCE_SHAPE = /^[A-Z][A-Z0-9_]{1,40}$/;
const MAX_TIMEOUT_MS = 120_000;
const MAX_BYTES = 50_000_000;
/** A token without a stated lifetime is taken to live this long (Shopify states 86399 s). */
const DEFAULT_TOKEN_LIFE_S = 86_399;
/** A cached token this close to its expiry is renewed before the call, never sent. */
const RENEW_BEFORE_MS = 5 * 60 * 1000;
const TOKEN_ANSWER_CAP = 65_536;

/** A DNS label is at most 63 characters, so a store domain is at most 63 + `.myshopify.com`. */
const MAX_STORE_DOMAIN = 63 + '.myshopify.com'.length;

/** Only `<name>.myshopify.com`: the one host the credentials and the token may ever be sent to. */
export function shopDomainOk(domain: string): boolean {
  return typeof domain === 'string' && domain.length <= MAX_STORE_DOMAIN && STORE_DOMAIN_SHAPE.test(domain);
}

/** What the child takes on stdin. `token` absent: exchange the client credentials first. */
export interface ShopCallJob {
  tokenUrl: string;
  graphqlUrl: string;
  clientId: string;
  clientSecret: string;
  token?: string | undefined;
  query: string;
  variables: Record<string, unknown>;
  timeoutMs: number;
  maxBytes: number;
}

/**
 * What the child answers: `token` is the one it used, for the parent's in-memory cache only, and `expiresInS`
 * its lifetime when the child exchanged for it. A failure of the exchange itself says `stage: 'exchange'`.
 */
export type ShopCallAnswer =
  | { kind: 'response'; status: number; body: string; apiVersion: string | null; token: string; expiresInS?: number }
  | { kind: 'unauthorized'; stage?: 'exchange' }
  | { kind: 'throttled'; retryAfterMs: number; stage?: 'exchange' }
  | { kind: 'unreachable'; reason: string; stage?: 'exchange' };

/** The upload child's job: no secret and no token, only the staged target and the file. */
export interface ShopUploadJob {
  url: string;
  method: 'POST' | 'PUT';
  parameters: { name: string; value: string }[];
  bytesBase64: string;
  mimeType: string;
  filename: string;
  timeoutMs: number;
}

export type ShopUploadCallAnswer = { kind: 'uploaded'; status: number } | { kind: 'unreachable'; reason: string };

/** The child that calls Shopify: reads its job on stdin, prints one JSON line. No dependency beyond Node's fetch. */
const CALL_CHILD = `
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', async () => {
  const out = (o) => { process.stdout.write(JSON.stringify(o)); };
  let job;
  try { job = JSON.parse(input); } catch { out({ kind: 'unreachable', reason: 'bad job' }); return; }
  input = '';
  const readCapped = async (res, cap) => {
    const reader = res.body ? res.body.getReader() : null;
    const chunks = [];
    let size = 0;
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > cap) { try { await reader.cancel(); } catch {} return null; }
        chunks.push(value);
      }
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
  };
  const retryAfter = (res) => {
    const s = Number(res.headers.get('retry-after'));
    return Number.isFinite(s) && s > 0 ? Math.min(Math.round(s * 1000), 600000) : 1000;
  };
  let stage;
  try {
    let token = job.token;
    let expiresIn;
    if (typeof token !== 'string') {
      stage = 'exchange';
      const form = new URLSearchParams();
      form.set('grant_type', 'client_credentials');
      form.set('client_id', job.clientId);
      form.set('client_secret', job.clientSecret);
      const res = await fetch(job.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: form.toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(job.timeoutMs),
      });
      if (res.status === 429) { out({ kind: 'throttled', retryAfterMs: retryAfter(res), stage }); return; }
      if (res.status === 400 || res.status === 401 || res.status === 403) { out({ kind: 'unauthorized', stage }); return; }
      const text = await readCapped(res, ${TOKEN_ANSWER_CAP});
      if (res.status !== 200 || text === null) { out({ kind: 'unreachable', reason: 'the token exchange answered HTTP ' + res.status, stage }); return; }
      let parsed;
      try { parsed = JSON.parse(text); } catch { parsed = null; }
      if (!parsed || typeof parsed.access_token !== 'string' || parsed.access_token.length === 0) { out({ kind: 'unreachable', reason: 'the token exchange answered no token', stage }); return; }
      token = parsed.access_token;
      if (typeof parsed.expires_in === 'number' && Number.isFinite(parsed.expires_in) && parsed.expires_in > 0) expiresIn = parsed.expires_in;
    }
    stage = undefined;
    job.clientSecret = '';
    const res = await fetch(job.graphqlUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-shopify-access-token': token },
      body: JSON.stringify({ query: job.query, variables: job.variables || {} }),
      redirect: 'error',
      signal: AbortSignal.timeout(job.timeoutMs),
    });
    if (res.status === 401) { out({ kind: 'unauthorized' }); return; }
    if (res.status === 429) { out({ kind: 'throttled', retryAfterMs: retryAfter(res) }); return; }
    const body = await readCapped(res, job.maxBytes);
    if (body === null) { out({ kind: 'unreachable', reason: 'the answer is larger than ' + job.maxBytes + ' bytes' }); return; }
    const answer = { kind: 'response', status: res.status, body, apiVersion: res.headers.get('x-shopify-api-version'), token };
    if (expiresIn !== undefined) answer.expiresInS = expiresIn;
    out(answer);
  } catch (e) {
    const cause = e && e.cause && (e.cause.code || e.cause.name);
    const failure = { kind: 'unreachable', reason: String((e && e.name) || 'error') + (cause ? ': ' + String(cause) : '') };
    if (stage) failure.stage = stage;
    out(failure);
  }
});
`;

/** The child that uploads a file to a staged target: no secret and no token ever reach it. */
const UPLOAD_CHILD = `
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', async () => {
  const out = (o) => { process.stdout.write(JSON.stringify(o)); };
  let job;
  try { job = JSON.parse(input); } catch { out({ kind: 'unreachable', reason: 'bad job' }); return; }
  input = '';
  try {
    const bytes = Buffer.from(job.bytesBase64, 'base64');
    let init;
    if (job.method === 'PUT') {
      const headers = { 'content-type': job.mimeType };
      for (const p of job.parameters) headers[p.name] = p.value;
      init = { method: 'PUT', headers, body: bytes };
    } else {
      const form = new FormData();
      for (const p of job.parameters) form.append(p.name, p.value);
      form.append('file', new Blob([bytes], { type: job.mimeType }), job.filename);
      init = { method: 'POST', body: form };
    }
    const res = await fetch(job.url, { ...init, redirect: 'error', signal: AbortSignal.timeout(job.timeoutMs) });
    try { await res.arrayBuffer(); } catch {}
    out({ kind: 'uploaded', status: res.status });
  } catch (e) {
    const cause = e && e.cause && (e.cause.code || e.cause.name);
    out({ kind: 'unreachable', reason: String((e && e.name) || 'error') + (cause ? ': ' + String(cause) : '') });
  }
});
`;

/** The spawner, injectable so a suite can see exactly what a child is started with. */
export type ShopSpawn = typeof nodeSpawnSync;

function pickEnv(keys: string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of keys) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}

/**
 * The child needs nothing of this process's environment but the proxy and certificate settings, and
 * ELECTRON_RUN_AS_NODE: in the desktop app process.execPath is Electron, which runs the script as Node
 * only while that is set (the same variable src/api/node-child-env.ts carries; this module imports
 * nothing but node: modules, so it lists the key itself).
 */
const CHILD_ENV_KEYS = ['PATH', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'ELECTRON_RUN_AS_NODE'];

function runChild(script: string, input: string, timeoutMs: number, maxBuffer: number, spawn: ShopSpawn): { ok: true; stdout: string } | { ok: false; reason: string } {
  const r = spawn(process.execPath, ['--input-type=commonjs', '-e', script], {
    input,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer,
    // stderr discarded: a crashing child can never print its job anywhere.
    stdio: ['pipe', 'pipe', 'ignore'],
    env: pickEnv(CHILD_ENV_KEYS),
  });
  if (r.error !== undefined) {
    // Critic N1 m3: an answer past the buffer is too large, not late.
    const code = (r.error as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === 'ENOBUFS' ? 'the answer is too large' : code === 'ETIMEDOUT' ? 'the call did not finish in time' : 'the call failed' };
  }
  if (r.status !== 0) return { ok: false, reason: 'the call failed' };
  return { ok: true, stdout: typeof r.stdout === 'string' ? r.stdout : String(r.stdout ?? '') };
}

/** One Shopify call in one child process; the credentials (or the cached token) travel on its stdin. */
export function childShopCall(job: ShopCallJob, spawn: ShopSpawn = nodeSpawnSync): ShopCallAnswer {
  // Two requests at most (the exchange and the call), each bounded by `timeoutMs`. Critic N1 m3: the answer
  // is JSON, and JSON may write one byte of the body as six (`\u0000`), so the buffer allows for that.
  const r = runChild(CALL_CHILD, JSON.stringify(job), job.timeoutMs * 2 + 5_000, (job.maxBytes + TOKEN_ANSWER_CAP) * 6 + 65_536, spawn);
  // Critic N1 m1: a child that died or timed out while it had to exchange counts as an exchange failure, so a
  // renewal fails closed (`credential_expired`) and never reads as a plain outage.
  if (!r.ok) return job.token === undefined ? { kind: 'unreachable', reason: r.reason, stage: 'exchange' } : { kind: 'unreachable', reason: r.reason };
  try {
    const p = JSON.parse(r.stdout) as Record<string, unknown>;
    if (p['kind'] === 'response' && typeof p['status'] === 'number' && typeof p['body'] === 'string' && typeof p['token'] === 'string') {
      const apiVersion = typeof p['apiVersion'] === 'string' ? p['apiVersion'] : null;
      const answer: ShopCallAnswer = { kind: 'response', status: p['status'], body: p['body'], apiVersion, token: p['token'] };
      if (typeof p['expiresInS'] === 'number' && Number.isFinite(p['expiresInS']) && p['expiresInS'] > 0) answer.expiresInS = p['expiresInS'];
      return answer;
    }
    const stage = p['stage'] === 'exchange' ? ({ stage: 'exchange' } as const) : {};
    if (p['kind'] === 'unauthorized') return { kind: 'unauthorized', ...stage };
    if (p['kind'] === 'throttled' && typeof p['retryAfterMs'] === 'number') return { kind: 'throttled', retryAfterMs: p['retryAfterMs'], ...stage };
    if (p['kind'] === 'unreachable' && typeof p['reason'] === 'string') return { kind: 'unreachable', reason: p['reason'], ...stage };
  } catch {
    // fall through
  }
  return job.token === undefined
    ? { kind: 'unreachable', reason: 'the call answered nothing readable', stage: 'exchange' }
    : { kind: 'unreachable', reason: 'the call answered nothing readable' };
}

/** One upload to a staged target in one child process; the file travels on its stdin, no secret at all. */
export function childShopUpload(job: ShopUploadJob, spawn: ShopSpawn = nodeSpawnSync): ShopUploadCallAnswer {
  const r = runChild(UPLOAD_CHILD, JSON.stringify(job), job.timeoutMs + 5_000, 65_536, spawn);
  if (!r.ok) return { kind: 'unreachable', reason: r.reason };
  try {
    const p = JSON.parse(r.stdout) as Record<string, unknown>;
    if (p['kind'] === 'uploaded' && typeof p['status'] === 'number') return { kind: 'uploaded', status: p['status'] };
    if (p['kind'] === 'unreachable' && typeof p['reason'] === 'string') return { kind: 'unreachable', reason: p['reason'] };
  } catch {
    // fall through
  }
  return { kind: 'unreachable', reason: 'the upload answered nothing readable' };
}

/**
 * The body with every spelling of one secret an echo may use blanked: raw; JSON-escaped (`\/` for a slash,
 * any character as `\uXXXX`); percent-encoded in either hex case, `%2B` for `+`; and split by whitespace or a
 * line break inside it. D198's `blankToken` (`settlement-feed-host.ts`), carried here so this module imports
 * nothing but Node and types (P00 S1: no data path out, asserted by a static import scan).
 */
function blankOne(body: string, secret: string): string {
  if (secret.length === 0) return body;
  const esc = (x: string): string => x.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const spellings = (ch: string): string => {
    const code = ch.charCodeAt(0);
    const hex = code.toString(16).padStart(2, '0');
    const u = code.toString(16).padStart(4, '0');
    const forms = new Set<string>([esc(ch), `%${hex.toLowerCase()}`, `%${hex.toUpperCase()}`, `\\\\u${u}`]);
    if (ch === '/') forms.add('\\\\/');
    if (ch === '+') forms.add('%2[bB]');
    return `(?:${[...forms].join('|')})`;
  };
  return body.replace(textPattern([...secret].map(spellings).join('\\s*'), 'gi'), '[secret]');
}

/** The body with every spelling of each secret blanked (one `blankOne` per secret). */
export function blankSecrets(body: string, secrets: readonly (string | undefined)[]): string {
  let out = body;
  for (const s of secrets) if (typeof s === 'string' && s.length > 0) out = blankOne(out, s);
  return out;
}

/** Where the credentials live: the Keychain on the shipped host, a map in the suites. Values are opaque strings. */
export interface ShopSecretStore {
  readonly secretStore: string;
  put(locator: string, value: string): { ok: true } | { ok: false; reason: string };
  get(locator: string): string | null;
  del(locator: string): { ok: true } | { ok: false; reason: string };
}

/** The macOS login Keychain, service `till-shop-channel`, account = the locator. */
export function keychainShopSecretStore(spawnSync: ShopSpawn = nodeSpawnSync): ShopSecretStore {
  const get = (locator: string): string | null => {
    if (!SHOP_LOCATOR_SHAPE.test(locator)) return null;
    const r = spawnSync('security', ['find-generic-password', '-a', locator, '-s', SHOP_KEYCHAIN_SERVICE, '-w'], {
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (r.status !== 0) return null;
    const value = String(r.stdout ?? '').replace(/\n$/, '');
    return value.length > 0 ? value : null;
  };
  return {
    secretStore: 'keychain',
    get,
    put(locator, value) {
      // The value is `cc:<domain>:<id>:<secret>` or `at:<domain>:<token>`, all of quoting-safe shapes, checked
      // again here: nothing but these characters, and at most 700 of them, ever reaches `security -i`.
      if (!SHOP_LOCATOR_SHAPE.test(locator) || !/^[A-Za-z0-9._~+/=:-]{1,700}$/.test(value)) return { ok: false, reason: 'the credential or its locator has a shape the Keychain command cannot carry' };
      const r = spawnSync('security', ['-i'], {
        input: `add-generic-password -U -a "${locator}" -s "${SHOP_KEYCHAIN_SERVICE}" -l "TILL shop channel" -w "${value}"\n`,
        encoding: 'utf8',
        timeout: 10_000,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      if (r.status !== 0 || get(locator) !== value) return { ok: false, reason: 'the Keychain did not keep the credential (is the login Keychain unlocked?)' };
      return { ok: true };
    },
    del(locator) {
      if (!SHOP_LOCATOR_SHAPE.test(locator)) return { ok: false, reason: 'not a shop channel locator' };
      spawnSync('security', ['delete-generic-password', '-a', locator, '-s', SHOP_KEYCHAIN_SERVICE], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'ignore', 'ignore'] });
      return get(locator) === null ? { ok: true } : { ok: false, reason: 'the Keychain still holds the credential' };
    },
  };
}

/**
 * A stored credential, decoded: the merchant's own app's client credentials, or a legacy admin token, each
 * BOUND to the one store it was given for (critic N1 F1): a call for any other store is refused before a
 * child starts, so a secret or a token of one store never reaches another.
 */
type StoredCredential =
  | { kind: 'client_credentials'; storeDomain: string; clientId: string; clientSecret: string }
  | { kind: 'admin_token'; storeDomain: string; accessToken: string };

/**
 * The opaque Keychain value: `cc:<domain>:<clientId>:<clientSecret>` or `at:<domain>:<accessToken>`. No part
 * can carry a `:` (the domain, id and secret shapes all keep it out), so the split is unambiguous.
 */
function encodeCredential(c: StoredCredential): string {
  return c.kind === 'admin_token' ? `at:${c.storeDomain}:${c.accessToken}` : `cc:${c.storeDomain}:${c.clientId}:${c.clientSecret}`;
}

function decodeCredential(value: string | null): StoredCredential | null {
  if (value === null) return null;
  const parts = value.split(':');
  if (parts[0] === 'at' && parts.length === 3) {
    const [, storeDomain = '', accessToken = ''] = parts;
    return shopDomainOk(storeDomain) && SECRET_SHAPE.test(accessToken) ? { kind: 'admin_token', storeDomain, accessToken } : null;
  }
  if (parts[0] === 'cc' && parts.length === 4) {
    const [, storeDomain = '', clientId = '', clientSecret = ''] = parts;
    return shopDomainOk(storeDomain) && CLIENT_ID_SHAPE.test(clientId) && SECRET_SHAPE.test(clientSecret)
      ? { kind: 'client_credentials', storeDomain, clientId, clientSecret }
      : null;
  }
  return null;
}

/** The credential a caller handed in, checked; no `kind` means client credentials. `storeDomain` is required. */
function credentialOf(c: unknown): StoredCredential | { reason: string } {
  if (c === null || typeof c !== 'object') return { reason: 'no credential given' };
  const o = c as { kind?: unknown; storeDomain?: unknown; clientId?: unknown; clientSecret?: unknown; accessToken?: unknown };
  if (typeof o.storeDomain !== 'string' || !shopDomainOk(o.storeDomain)) return { reason: 'the credential names no <name>.myshopify.com store' };
  const storeDomain = o.storeDomain;
  if (o.kind === 'admin_token') {
    if (typeof o.accessToken !== 'string' || !SECRET_SHAPE.test(o.accessToken)) return { reason: 'the admin access token has a shape TILL does not accept' };
    return { kind: 'admin_token', storeDomain, accessToken: o.accessToken };
  }
  if (o.kind !== undefined && o.kind !== 'client_credentials') return { reason: 'not a credential kind TILL knows' };
  if (typeof o.clientId !== 'string' || !CLIENT_ID_SHAPE.test(o.clientId)) return { reason: 'the client id has a shape TILL does not accept' };
  if (typeof o.clientSecret !== 'string' || !SECRET_SHAPE.test(o.clientSecret)) return { reason: 'the client secret has a shape TILL does not accept' };
  return { kind: 'client_credentials', storeDomain, clientId: o.clientId, clientSecret: o.clientSecret };
}

/** The named answer for a call to a store the credential was not given for. */
const storeMismatch = (): { kind: 'store_mismatch' } => ({ kind: 'store_mismatch' });

const refused = (reason: string): { kind: 'refused'; reason: string } => ({ kind: 'refused', reason });

function boundsOk(timeoutMs: number, maxBytes: number): boolean {
  return (
    Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS && Number.isInteger(maxBytes) && maxBytes > 0 && maxBytes <= MAX_BYTES
  );
}

/** The request checks every call shares, before anything runs. */
function checkRequest(req: { locator: string; storeDomain: string; apiVersion: string; timeoutMs: number; maxBytes: number }): { kind: 'refused'; reason: string } | null {
  if (!shopDomainOk(req.storeDomain)) return refused('the store domain is not a <name>.myshopify.com domain');
  if (typeof req.locator !== 'string' || !SHOP_LOCATOR_SHAPE.test(req.locator)) return refused('not a shop channel locator');
  if (typeof req.apiVersion !== 'string' || !API_VERSION_SHAPE.test(req.apiVersion)) return refused('the API version is not YYYY-MM');
  if (!boundsOk(req.timeoutMs, req.maxBytes)) return refused('the timeout or the size cap is out of range');
  return null;
}

/** Every string a failure carries, blanked of the secrets (a reason could echo an address or a header). */
function blankFailure(f: ShopChannelFailure, secrets: readonly (string | undefined)[]): ShopChannelFailure {
  if (f.kind === 'unreachable' || f.kind === 'refused') return { kind: f.kind, reason: blankSecrets(f.reason, secrets) };
  return f;
}

const STAGED_UPLOAD_MUTATION = `mutation tillStagedUpload($input: [StagedUploadInput!]!) {
  stagedUploadsCreate(input: $input) {
    stagedTargets { url resourceUrl parameters { name value } }
    userErrors { field message }
  }
}`;

/**
 * Critic N1 hardening: a staged target must be a named public host. No IP literal (v4, or v6 in brackets; the
 * URL parser already turns decimal, hex and octal spellings of a v4 address into the dotted form) and no
 * `localhost`, so a forged staged answer cannot point the file at this machine or the local network.
 */
function publicHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  if (h.length === 0 || h.startsWith('[') || h.includes(':')) return false;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return false;
  if (h === 'localhost' || h.endsWith('.localhost')) return false;
  return h.includes('.');
}

/** The staged target, read from the `stagedUploadsCreate` answer, or the reason there is none. */
function stagedTargetOf(body: string): { url: string; resourceUrl: string; parameters: { name: string; value: string }[] } | { reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { reason: 'stagedUploadsCreate answered no JSON' };
  }
  const root = (parsed as { data?: { stagedUploadsCreate?: unknown } } | null)?.data?.stagedUploadsCreate as
    | { stagedTargets?: unknown; userErrors?: unknown }
    | null
    | undefined;
  const errors = (parsed as { errors?: unknown } | null)?.errors;
  if (root === null || root === undefined) return { reason: Array.isArray(errors) && errors.length > 0 ? 'stagedUploadsCreate answered errors' : 'stagedUploadsCreate answered no payload' };
  if (Array.isArray(root.userErrors) && root.userErrors.length > 0) {
    const messages = root.userErrors
      .map((e) => (e !== null && typeof e === 'object' && typeof (e as { message?: unknown }).message === 'string' ? (e as { message: string }).message : ''))
      .filter((m) => m.length > 0)
      .slice(0, 5)
      .join('; ');
    return { reason: `stagedUploadsCreate refused the file${messages.length > 0 ? `: ${messages.slice(0, 500)}` : ''}` };
  }
  const targets = Array.isArray(root.stagedTargets) ? root.stagedTargets : [];
  if (targets.length !== 1) return { reason: 'stagedUploadsCreate answered no single target' };
  const t = targets[0] as { url?: unknown; resourceUrl?: unknown; parameters?: unknown } | null;
  if (t === null || typeof t.url !== 'string' || typeof t.resourceUrl !== 'string') return { reason: 'the staged target has no address' };
  let target: URL;
  try {
    target = new URL(t.url);
  } catch {
    return { reason: 'the staged target is not an address' };
  }
  if (target.protocol !== 'https:' || target.username !== '' || target.password !== '') return { reason: 'the staged target is not a plain https address' };
  if (!publicHostname(target.hostname)) return { reason: 'the staged target is a local or literal address' };
  const parameters: { name: string; value: string }[] = [];
  if (Array.isArray(t.parameters)) {
    for (const p of t.parameters) {
      if (p === null || typeof p !== 'object') return { reason: 'the staged target has a malformed parameter' };
      const { name, value } = p as { name?: unknown; value?: unknown };
      if (typeof name !== 'string' || typeof value !== 'string' || name.length === 0) return { reason: 'the staged target has a malformed parameter' };
      parameters.push({ name, value });
    }
  }
  return { url: t.url, resourceUrl: t.resourceUrl, parameters };
}

/** A child failure without its internal `stage` marker, as the port answers it. */
function stripStage(f: Exclude<ShopCallAnswer, { kind: 'response' }>): ShopChannelFailure {
  if (f.kind === 'unauthorized') return { kind: 'unauthorized' };
  if (f.kind === 'throttled') return { kind: 'throttled', retryAfterMs: f.retryAfterMs };
  return { kind: 'unreachable', reason: f.reason };
}

/** The answer the caller sees: status, blanked body and version, and never the token. */
function responseOf(answer: Extract<ShopCallAnswer, { kind: 'response' }>, secrets: readonly (string | undefined)[]): ShopChannelGraphqlAnswer {
  // Critic r1 F6 of D198, carried over: an echo must never hand the secret or the token back.
  return {
    kind: 'response',
    status: answer.status,
    body: blankSecrets(answer.body, secrets),
    apiVersion: answer.apiVersion === null ? null : blankSecrets(answer.apiVersion, secrets),
  };
}

/**
 * The port over an injected secret store, call runner and upload runner. The shipped host passes the
 * Keychain and the child processes; the suites pass a map and recorders.
 */
export function createShopChannelPort(deps: {
  secretStore: ShopSecretStore;
  run?: (job: ShopCallJob) => ShopCallAnswer;
  upload?: (job: ShopUploadJob) => ShopUploadCallAnswer;
  now?: () => number;
  /**
   * E07: told the address right before a request starts (the store's API, or the staged upload target),
   * so the host can say on the standing indicator that this connection was used. The requests run in a
   * child, where the indicator's socket count cannot see them. Injected, because this module imports
   * nothing but Node and types; `outbound-host-ports.ts` passes it. Must not throw.
   */
  onRequest?: (address: string) => void;
}): ShopChannelPort {
  const store = deps.secretStore;
  const runJob = deps.run ?? ((job: ShopCallJob) => childShopCall(job));
  const uploadJob = deps.upload ?? ((job: ShopUploadJob) => childShopUpload(job));
  const onRequest = deps.onRequest;
  // Every request this port starts passes one of these two, so the note cannot be skipped by a new verb.
  const run = (job: ShopCallJob): ShopCallAnswer => {
    onRequest?.(job.graphqlUrl);
    return runJob(job);
  };
  const upload = (job: ShopUploadJob): ShopUploadCallAnswer => {
    onRequest?.(job.url);
    return uploadJob(job);
  };
  const now = deps.now ?? Date.now;
  // The token cache: this process's memory only, keyed by locator AND store, so a token only goes back to
  // the store that issued it. A legacy admin token is never cached: it is the stored secret itself.
  const tokens = new Map<string, { token: string; expiresAt: number }>();
  const cacheKey = (locator: string, domain: string): string => `${locator}\u0000${domain}`;
  const forget = (locator: string): void => {
    for (const k of [...tokens.keys()]) if (k.startsWith(`${locator}\u0000`)) tokens.delete(k);
  };

  const graphql = (req: ShopChannelGraphqlRequest): ShopChannelGraphqlAnswer => {
    const bad = checkRequest(req);
    if (bad !== null) return bad;
    if (typeof req.query !== 'string' || req.query.length === 0) return refused('the query is empty');
    const variables = req.variables ?? {};
    if (variables === null || typeof variables !== 'object' || Array.isArray(variables)) return refused('the variables are not an object');
    const credential = decodeCredential(store.get(req.locator));
    if (credential === null) return { kind: 'no_credential' };
    // Critic N1 F1: the credential goes only to the store it was given for, refused before a child starts.
    if (credential.storeDomain !== req.storeDomain) return storeMismatch();
    const urls = {
      tokenUrl: `https://${req.storeDomain}/admin/oauth/access_token`,
      graphqlUrl: `https://${req.storeDomain}/admin/api/${req.apiVersion}/graphql.json`,
    };
    const call = { query: req.query, variables: variables as Record<string, unknown>, timeoutMs: req.timeoutMs, maxBytes: req.maxBytes };

    // A legacy admin token: sent as is. No exchange, no expiry, no renewal; an `unauthorized` stays that.
    if (credential.kind === 'admin_token') {
      const answer = run({ ...urls, clientId: '', clientSecret: '', token: credential.accessToken, ...call });
      const secrets = [credential.accessToken, answer.kind === 'response' ? answer.token : undefined];
      if (answer.kind === 'unauthorized') return { kind: 'unauthorized' };
      if (answer.kind !== 'response') return blankFailure(stripStage(answer), secrets);
      return responseOf(answer, secrets);
    }

    // Client credentials: a cached token while it has more than five minutes left, else a (re)exchange.
    const key = cacheKey(req.locator, req.storeDomain);
    const cached = tokens.get(key);
    const fresh = cached !== undefined && now() < cached.expiresAt - RENEW_BEFORE_MS;
    const renewing = cached !== undefined && !fresh;
    if (renewing) tokens.delete(key);
    const token = fresh ? cached.token : undefined;
    const answer = run({
      ...urls,
      clientId: credential.clientId,
      // Least exposure: with a cached token the child never receives the secret at all.
      clientSecret: token !== undefined ? '' : credential.clientSecret,
      ...(token !== undefined ? { token } : {}),
      ...call,
    });
    const secrets = [credential.clientSecret, cached?.token, answer.kind === 'response' ? answer.token : undefined];
    // Fail closed: a renewal whose exchange failed answers `credential_expired`, never the stale token.
    if (renewing && answer.kind !== 'response' && answer.stage === 'exchange') return { kind: 'credential_expired' };
    if (answer.kind === 'unauthorized') {
      tokens.delete(key);
      return { kind: 'unauthorized' };
    }
    if (answer.kind !== 'response') return blankFailure(stripStage(answer), secrets);
    if (TOKEN_SHAPE.test(answer.token)) {
      if (answer.token !== token) tokens.set(key, { token: answer.token, expiresAt: now() + (answer.expiresInS ?? DEFAULT_TOKEN_LIFE_S) * 1000 });
    } else {
      tokens.delete(key);
    }
    return responseOf(answer, secrets);
  };

  return {
    secretStore: store.secretStore,
    storeCredential(locator, given) {
      if (typeof locator !== 'string' || !SHOP_LOCATOR_SHAPE.test(locator)) return { ok: false, reason: 'not a shop channel locator' };
      const credential = credentialOf(given);
      if ('reason' in credential) return { ok: false, reason: credential.reason };
      forget(locator);
      const r = store.put(locator, encodeCredential(credential));
      const secret = credential.kind === 'admin_token' ? credential.accessToken : credential.clientSecret;
      return r.ok ? { ok: true } : { ok: false, reason: blankSecrets(r.reason, [secret]) };
    },
    deleteCredential(locator) {
      if (typeof locator !== 'string' || !SHOP_LOCATOR_SHAPE.test(locator)) return { ok: false, reason: 'not a shop channel locator' };
      forget(locator);
      return store.del(locator);
    },
    hasCredential(locator) {
      if (typeof locator !== 'string' || !SHOP_LOCATOR_SHAPE.test(locator)) return false;
      return decodeCredential(store.get(locator)) !== null;
    },
    graphql,
    stagedUpload(req: ShopChannelUploadRequest): ShopChannelUploadAnswer {
      const bad = checkRequest(req);
      if (bad !== null) return bad;
      if (typeof req.mimeType !== 'string' || !MIME_SHAPE.test(req.mimeType)) return refused('the media type is not of the form type/subtype');
      if (typeof req.filename !== 'string' || !FILENAME_SHAPE.test(req.filename)) return refused('the file name has a shape TILL does not send');
      const resource = req.resource ?? 'IMAGE';
      if (!RESOURCE_SHAPE.test(resource)) return refused('the upload resource is not a Shopify resource name');
      const method = req.httpMethod ?? 'POST';
      if (method !== 'POST' && method !== 'PUT') return refused('the upload method is POST or PUT');
      // Critic N1 F3: bytes only (spec S1). The port never reads a file, so a path is refused, not followed.
      if ('bytesPath' in (req as object)) return refused('the port takes the file as bytes, never as a path');
      if (!(req.bytes instanceof Uint8Array)) return refused('the file is not given as bytes');
      if (req.bytes.byteLength > req.maxBytes) return refused(`the file is larger than ${req.maxBytes} bytes`);
      if (req.bytes.byteLength === 0) return refused('the file is empty');
      const credential = decodeCredential(store.get(req.locator));
      if (credential === null) return { kind: 'no_credential' };
      if (credential.storeDomain !== req.storeDomain) return storeMismatch();
      const bytes = Buffer.from(req.bytes.buffer, req.bytes.byteOffset, req.bytes.byteLength);
      const staged = graphql({
        locator: req.locator,
        storeDomain: req.storeDomain,
        apiVersion: req.apiVersion,
        query: STAGED_UPLOAD_MUTATION,
        variables: { input: [{ filename: req.filename, mimeType: req.mimeType, resource, httpMethod: method, fileSize: String(bytes.byteLength) }] },
        timeoutMs: req.timeoutMs,
        maxBytes: Math.min(req.maxBytes, 1_000_000),
      });
      if (staged.kind !== 'response') return staged;
      if (staged.status !== 200) return { kind: 'rejected', reason: `stagedUploadsCreate answered HTTP ${staged.status}` };
      const target = stagedTargetOf(staged.body);
      if ('reason' in target) return { kind: 'rejected', reason: target.reason };
      // The file goes to exactly the target Shopify named, and nothing but the target's own parameters goes with it.
      const sent = upload({
        url: target.url,
        method,
        parameters: target.parameters,
        bytesBase64: bytes.toString('base64'),
        mimeType: req.mimeType,
        filename: req.filename,
        timeoutMs: req.timeoutMs,
      });
      if (sent.kind === 'unreachable') return { kind: 'unreachable', reason: sent.reason };
      if (sent.status < 200 || sent.status > 299) return { kind: 'rejected', reason: `the upload target answered HTTP ${sent.status}` };
      return { kind: 'uploaded', resourceUrl: target.resourceUrl };
    },
  };
}

/** The macOS host port: Keychain plus child processes. */
export function keychainShopChannelPort(onRequest?: (address: string) => void): ShopChannelPort {
  return createShopChannelPort({ secretStore: keychainShopSecretStore(), ...(onRequest !== undefined ? { onRequest } : {}) });
}

/** The words that switch the port off (critic N1 m6), in any letter case and with surrounding blanks. */
const OFF_WORDS = new Set(['off', '0', 'false', 'no']);

/** The port this host wires, or undefined (not macOS, or `TILL_SHOP_CHANNEL` set to off, 0, false or no). */
export function resolveShopChannelPort(onRequest?: (address: string) => void): ShopChannelPort | undefined {
  if (OFF_WORDS.has(String(process.env['TILL_SHOP_CHANNEL'] ?? '').trim().toLowerCase())) return undefined;
  if (process.platform !== 'darwin') return undefined;
  return keychainShopChannelPort(onRequest);
}
