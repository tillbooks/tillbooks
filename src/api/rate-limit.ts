/**
 * D263 Phase 1, internet hardening: rate limits on the HTTP API, per client IP and per subject.
 *
 * A served instance (recipe B, `ops/instance/`) faces the internet through Caddy. Nothing in front of
 * TILL limited how fast one caller could hit `/mcp` or `/api/*`, so one runaway agent loop, or one
 * scripted guess at bearer tokens, could take the book's single writer (D106) away from everyone else.
 *
 * TWO BUCKETS, CHECKED IN ORDER:
 *  1. **Per client IP**, before anything else is read: a caller who is not signed in still spends from
 *     this one, so a flood of unauthenticated requests stops here.
 *  2. **Per subject**, once the proxy-attested subject is known: one person's (or one agent token's)
 *     share, wherever they connect from.
 *
 * Each bucket is a token bucket: it holds up to `perMinute` requests and refills at `perMinute / 60` a
 * second, so a Studio screen that fires thirty reads at once passes and a loop that never stops is
 * slowed to the refill rate. A refused request gets `429` with `Retry-After` (whole seconds, RFC 9110
 * section 10.2.3) and a JSON Result naming which bucket ran dry.
 *
 * SETTINGS (D172), read from the environment and not from a workspace row, for the same reason served
 * mode is (`served-mode.ts`, "WHY ENV AND NOT TENANT DATA"): the limit sits in front of every workspace
 * on the instance and is decided before any workspace is known, so it is a property of the deployment.
 *  - `TILL_RATE_LIMIT_IP_PER_MIN`: default `DEFAULT_IP_PER_MIN`; `0` turns the IP bucket off.
 *  - `TILL_RATE_LIMIT_SUBJECT_PER_MIN`: default `DEFAULT_SUBJECT_PER_MIN`; `0` turns it off.
 *  - `TILL_RATE_LIMIT`: `on` (the default in served mode) or `off`. A local install (no served mode)
 *    is off unless this says `on`: a loopback desktop has one caller and nothing to protect from it.
 * A value that is not a whole number refuses to start (fail closed, the `resolveServedMode` rule): a
 * typo must never be read as "unlimited".
 *
 * WHERE THE IP COMES FROM. Behind Caddy every TCP peer is 127.0.0.1, so the socket address says
 * nothing. In served mode TILL reads ONE header, `till-client-ip` by default (`TILL_CLIENT_IP_HEADER`),
 * which the shipped Caddyfile strips from the client request and sets from `{remote_host}`. Outside
 * served mode the header is never read and the socket address is the key. A missing or malformed
 * header falls back to the socket address, never to "no limit".
 *
 * Memory is bounded: at most `MAX_TRACKED_KEYS` buckets per kind; a full bucket is the same as no
 * bucket, so the sweep drops those first, then the least recently used. An IPv6 caller is keyed on its
 * /64 (`ipBucketKey`). Residual, accepted: a caller holding more than `MAX_TRACKED_KEYS` distinct IPv4
 * addresses or /64 prefixes can push a throttled bucket out; the per-subject bucket still binds every
 * signed-in caller.
 */

import type { IncomingMessage } from 'node:http';

export const RATE_LIMIT_ENV = 'TILL_RATE_LIMIT';
export const IP_PER_MIN_ENV = 'TILL_RATE_LIMIT_IP_PER_MIN';
export const SUBJECT_PER_MIN_ENV = 'TILL_RATE_LIMIT_SUBJECT_PER_MIN';
export const CLIENT_IP_HEADER_ENV = 'TILL_CLIENT_IP_HEADER';

/** Per client IP: generous enough for an office of ten behind one NAT, each with the Studio open. */
export const DEFAULT_IP_PER_MIN = 1200;
/** Per subject: ten requests a second sustained, a burst of a full minute's worth. */
export const DEFAULT_SUBJECT_PER_MIN = 600;
export const DEFAULT_CLIENT_IP_HEADER = 'till-client-ip';
export const MAX_TRACKED_KEYS = 10_000;

export interface RateLimitConfig {
  readonly enabled: boolean;
  /** 0 = this bucket is off. */
  readonly ipPerMinute: number;
  /** 0 = this bucket is off. */
  readonly subjectPerMinute: number;
  /** Lowercased header name the proxy sets the client IP in; read only in served mode. */
  readonly clientIpHeader: string;
}

export const RATE_LIMIT_OFF: RateLimitConfig = {
  enabled: false,
  ipPerMinute: 0,
  subjectPerMinute: 0,
  clientIpHeader: DEFAULT_CLIENT_IP_HEADER,
};

function refusal(reason: string): string {
  return [
    `till: refusing to start, rate-limit configuration is invalid: ${reason}`,
    '',
    `${RATE_LIMIT_ENV} accepts "on" or "off". ${IP_PER_MIN_ENV} and ${SUBJECT_PER_MIN_ENV} accept a whole`,
    'number of requests per minute (0 turns that limit off). Leave them unset for the defaults.',
  ].join('\n');
}

function readPerMinute(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim() ?? '';
  if (raw === '') return fallback;
  if (!/^\d{1,9}$/.test(raw)) throw new Error(refusal(`${name}=${JSON.stringify(env[name])} is not a whole number`));
  return Number(raw);
}

/**
 * Resolve the limits from the environment, or THROW the refusal before anything binds.
 * `servedMode` decides the default for `TILL_RATE_LIMIT`: on when served, off on a local install.
 */
export function resolveRateLimit(env: NodeJS.ProcessEnv, servedMode: boolean): RateLimitConfig {
  const switchRaw = (env[RATE_LIMIT_ENV]?.trim() ?? '').toLowerCase();
  let enabled: boolean;
  if (switchRaw === '') enabled = servedMode;
  else if (switchRaw === 'on') enabled = true;
  else if (switchRaw === 'off') enabled = false;
  else throw new Error(refusal(`${RATE_LIMIT_ENV}=${JSON.stringify(env[RATE_LIMIT_ENV])} is not "on" or "off"`));
  const ipPerMinute = readPerMinute(env, IP_PER_MIN_ENV, DEFAULT_IP_PER_MIN);
  const subjectPerMinute = readPerMinute(env, SUBJECT_PER_MIN_ENV, DEFAULT_SUBJECT_PER_MIN);
  const headerRaw = env[CLIENT_IP_HEADER_ENV]?.trim().toLowerCase() ?? '';
  const clientIpHeader = headerRaw === '' ? DEFAULT_CLIENT_IP_HEADER : headerRaw;
  if (!/^[!#$%&'*+\-.^_`|~0-9a-z]+$/.test(clientIpHeader)) {
    throw new Error(refusal(`${CLIENT_IP_HEADER_ENV}=${JSON.stringify(env[CLIENT_IP_HEADER_ENV])} is not a valid header name`));
  }
  return { enabled, ipPerMinute, subjectPerMinute, clientIpHeader };
}

/** An IPv4 or IPv6 literal, loosely: digits, hex, dots and colons only. Anything else is not an IP. */
const IP_LITERAL = /^[0-9a-fA-F:.]{2,45}$/;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * The bucket key for an address. One IPv6 subscriber holds a whole /64 (RFC 6177 hands out /56 or
 * /48), so keying on the full address would hand anyone with IPv6 2^64 fresh buckets: an IPv6 address
 * is charged to its /64 prefix. An IPv4-mapped IPv6 address (`::ffff:203.0.113.7`) is its IPv4.
 */
export function ipBucketKey(ip: string): string {
  const lower = ip.toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (mapped !== null) return mapped[1] as string;
  if (IPV4.test(lower) || !lower.includes(':')) return lower;
  const [head = '', tail] = lower.split('::', 2) as [string, string | undefined];
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups
    .slice(0, 4)
    .map((g) => (g === '' ? '0' : g.replace(/^0+(?=.)/, '')))
    .join(':')}::/64`;
}

/**
 * The key the IP bucket is charged to. In served mode the proxy's header (one value, an IP literal);
 * otherwise, or when the header is absent or malformed, the TCP peer address.
 */
export function clientIpOf(req: Pick<IncomingMessage, 'headers' | 'socket'>, config: RateLimitConfig, served: boolean): string {
  if (served) {
    const value = req.headers[config.clientIpHeader];
    if (typeof value === 'string') {
      const ip = value.trim();
      if (IP_LITERAL.test(ip)) return ipBucketKey(ip);
    }
  }
  return ipBucketKey(req.socket?.remoteAddress ?? 'unknown');
}

interface Bucket {
  tokens: number;
  updatedMs: number;
}

/** One kind of bucket (all IPs, or all subjects), keyed by the caller. */
class BucketMap {
  private readonly buckets = new Map<string, Bucket>();
  constructor(
    private readonly perMinute: number,
    private readonly maxKeys: number,
  ) {}

  /** Take one token. Returns 0 when allowed, else the whole seconds until one token is back. */
  take(key: string, nowMs: number): number {
    if (this.perMinute <= 0) return 0;
    const ratePerMs = this.perMinute / 60_000;
    let bucket = this.buckets.get(key);
    if (bucket === undefined) {
      if (this.buckets.size >= this.maxKeys) this.sweep(nowMs);
      bucket = { tokens: this.perMinute, updatedMs: nowMs };
      this.buckets.set(key, bucket);
    } else {
      const elapsed = Math.max(0, nowMs - bucket.updatedMs);
      bucket.tokens = Math.min(this.perMinute, bucket.tokens + elapsed * ratePerMs);
      bucket.updatedMs = nowMs;
      // Re-insert so Map order is least-recently-used first, for the sweep.
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return 0;
    }
    return Math.max(1, Math.ceil((1 - bucket.tokens) / ratePerMs / 1000));
  }

  /**
   * Drop every bucket that has refilled (it equals a fresh one), then the least recently used until a
   * tenth of the cap is free. Amortised: a sweep runs once per `maxKeys / 10` new keys at most, so a
   * stream of fresh keys cannot buy a linear scan per request.
   */
  private sweep(nowMs: number): void {
    const ratePerMs = this.perMinute / 60_000;
    for (const [key, b] of this.buckets) {
      if (b.tokens + (nowMs - b.updatedMs) * ratePerMs >= this.perMinute) this.buckets.delete(key);
    }
    const target = Math.max(0, this.maxKeys - Math.max(1, Math.floor(this.maxKeys / 10)));
    while (this.buckets.size > target) {
      const oldest = this.buckets.keys().next();
      if (oldest.done === true) break;
      this.buckets.delete(oldest.value);
    }
  }

  size(): number {
    return this.buckets.size;
  }
}

export interface RateDecision {
  readonly ok: boolean;
  /** Which bucket refused; absent when allowed. */
  readonly limit?: 'ip' | 'subject';
  /** Whole seconds until a retry can pass; absent when allowed. */
  readonly retryAfterSeconds?: number;
}

export interface RateLimiter {
  readonly config: RateLimitConfig;
  checkIp(ip: string): RateDecision;
  checkSubject(subject: string): RateDecision;
  /** Tracked bucket counts (diagnostics and tests). */
  size(): { ip: number; subject: number };
}

export function createRateLimiter(
  config: RateLimitConfig,
  opts: { now?: () => number; maxKeys?: number } = {},
): RateLimiter {
  const now = opts.now ?? Date.now;
  const maxKeys = opts.maxKeys ?? MAX_TRACKED_KEYS;
  const ips = new BucketMap(config.enabled ? config.ipPerMinute : 0, maxKeys);
  const subjects = new BucketMap(config.enabled ? config.subjectPerMinute : 0, maxKeys);
  return {
    config,
    checkIp(ip) {
      const wait = ips.take(ip, now());
      return wait === 0 ? { ok: true } : { ok: false, limit: 'ip', retryAfterSeconds: wait };
    },
    checkSubject(subject) {
      const wait = subjects.take(subject.toLowerCase(), now());
      return wait === 0 ? { ok: true } : { ok: false, limit: 'subject', retryAfterSeconds: wait };
    },
    size: () => ({ ip: ips.size(), subject: subjects.size() }),
  };
}
