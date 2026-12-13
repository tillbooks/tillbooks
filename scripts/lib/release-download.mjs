/**
 * The download check, as pure rules (no git, no process state; the network only through an injected
 * `fetch`). Two callers share it, so there is one list of what a release must serve:
 *
 *   node ops/release.mjs verify-download <version>   the release checklist's last GITHUB step
 *   scripts/pre-push-gate.mjs                        the site flip: a push that moves the website to a
 *                                                    new version is refused while that version's
 *                                                    release does not answer 200
 *
 * Why (08.12.2026): 1.0.0-beta.8 reached npm, the website was moved to it (`PUBLISHED.version` in
 * `web/src/data/release.mjs`), and the GitHub release with `TILL-macos.dmg` did not exist yet. The
 * start page builds its Mac download from that version, so the button answered 404 for a day. A
 * checklist step after the fact did not stop it; the push that moves the version is the place that can.
 *
 * Setting (D172): `TILL_GATE_DOWNLOAD_CHECK`, default `block`. `warn` runs the check and lets the push
 * through with a warning, `off` skips it. Tested by `test/ops/release-download.test.mjs`.
 */

/** The public repository whose releases carry the downloads. Held equal to the manifest and the site by the test. */
export const PUBLIC_REPO = 'tillbooks/tillbooks';

/** The live pages that print the download: every GitHub release link on them must answer too. */
export const START_PAGES = Object.freeze(['https://tillbooks.ch/en/start/', 'https://tillbooks.ch/de/starten/']);

/** The file whose `PUBLISHED.version` the website's download links are built from. */
export const RELEASE_FILE = 'web/src/data/release.mjs';

/** The name of the setting, in one place so the messages and the docs cannot drift from the reader. */
export const DOWNLOAD_CHECK_SETTING = 'TILL_GATE_DOWNLOAD_CHECK';

/**
 * Everything a released version serves from its GitHub release: the release page, the Mac download and
 * the agent package, each file with its checksum.
 * @param {string} version
 * @param {string} [repo]
 * @returns {string[]}
 */
export function releaseLinks(version, repo = PUBLIC_REPO) {
  const base = `https://github.com/${repo}/releases`;
  const tag = `v${version}`;
  return [
    `${base}/tag/${tag}`,
    `${base}/download/${tag}/TILL-macos.dmg`,
    `${base}/download/${tag}/TILL-macos.dmg.sha256`,
    `${base}/download/${tag}/tillbooks-${version}.mcpb`,
    `${base}/download/${tag}/tillbooks-${version}.mcpb.sha256`,
  ];
}

/**
 * Every link to a GitHub release a page prints, in page order, each once.
 * @param {string} html
 * @returns {string[]}
 */
export function releaseLinksIn(html) {
  /** @type {Set<string>} */
  const links = new Set();
  for (const m of html.matchAll(/href="(https:\/\/github\.com\/[^"]*\/releases\/[^"]*)"/g)) {
    if (m[1]) links.add(m[1].replaceAll('&amp;', '&'));
  }
  return [...links];
}

/**
 * `PUBLISHED.version` as `web/src/data/release.mjs` declares it, read from the file's text (the gate
 * reads it out of a commit, where the module cannot be imported). Null when the text has no such line.
 * @param {string | null | undefined} source
 * @returns {string | null}
 */
export function publishedVersionIn(source) {
  const m = /export const PUBLISHED = Object\.freeze\(\{\s*version:\s*'([^']+)'/.exec(source ?? '');
  return m?.[1] ?? null;
}

/**
 * What a push does to the version the website links.
 *  - `none`: the release file is absent from the pushed commit, or the version did not move.
 *  - `flip`: the website moves to `version`; its release must answer before the push goes out.
 *  - `unreadable`: the file changed and no version can be read from it, so nothing can be proven.
 * A base that cannot be read (a first push, a rewritten branch) counts as a move: the check is one
 * request per link, and skipping it is how the 404 shipped.
 * @param {string | null} before the release file at the remote's commit, or null
 * @param {string | null} after the release file at the pushed commit, or null
 * @returns {{ kind: 'none' } | { kind: 'flip', version: string, from: string | null } | { kind: 'unreadable' }}
 */
export function siteFlip(before, after) {
  if (after === null || after === before) return { kind: 'none' };
  const version = publishedVersionIn(after);
  if (version === null) return { kind: 'unreadable' };
  const from = publishedVersionIn(before);
  return from === version ? { kind: 'none' } : { kind: 'flip', version, from };
}

/**
 * The setting: `block` (default) refuses the push, `warn` lets it through with a warning, `off` skips
 * the check. `0` reads as `off`, like the other gate switches. Anything else is the default.
 * @param {Record<string, string | undefined>} env
 * @returns {'block' | 'warn' | 'off'}
 */
export function downloadCheckMode(env) {
  const asked = (env[DOWNLOAD_CHECK_SETTING] ?? '').trim().toLowerCase();
  if (asked === 'off' || asked === '0') return 'off';
  if (asked === 'warn') return 'warn';
  return 'block';
}

/**
 * The status one link answers with, redirects followed. A request that fails is a result, not a throw.
 * @param {string} url
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<number | string>}
 */
export async function statusOf(url, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(url, { method: 'HEAD', redirect: 'follow' });
    return res.status;
  } catch (e) {
    const err = /** @type {{ cause?: { code?: string }, message?: string }} */ (e);
    return `error ${err.cause?.code ?? err.message ?? 'unknown'}`;
  }
}

/**
 * Checks a version's download. With `pages`, every GitHub release link those pages print is checked as
 * well, and so are the pages themselves. Only a 200 is good: a redirect is followed first, and a 404,
 * a 5xx or a failed request all mean a visitor does not get the file.
 * @param {{ version: string, repo?: string, pages?: readonly string[], fetchImpl?: typeof fetch }} options
 * @returns {Promise<{ results: { url: string, status: number | string, ok: boolean }[], bad: number, unread: string[] }>}
 */
export async function checkDownload({ version, repo = PUBLIC_REPO, pages = [], fetchImpl = fetch }) {
  const urls = new Set(releaseLinks(version, repo));
  /** @type {string[]} */
  const unread = [];
  for (const page of pages) {
    urls.add(page);
    try {
      const html = await (await fetchImpl(page, { redirect: 'follow' })).text();
      for (const link of releaseLinksIn(html)) urls.add(link);
    } catch {
      unread.push(page);
    }
  }
  const results = [];
  for (const url of urls) {
    const status = await statusOf(url, fetchImpl);
    results.push({ url, status, ok: status === 200 });
  }
  return { results, bad: results.filter((r) => !r.ok).length, unread };
}

/**
 * The report both callers print.
 * @param {string} version
 * @param {Awaited<ReturnType<typeof checkDownload>>} outcome
 * @returns {string[]}
 */
export function reportLines(version, outcome) {
  const lines = ['', `download check - ${version}`, '─'.repeat(52)];
  for (const page of outcome.unread) lines.push(`  could not read ${page}`);
  for (const r of outcome.results) lines.push(`  ${r.ok ? 'ok ' : 'BAD'} ${r.status}  ${r.url}`);
  lines.push('');
  lines.push(
    outcome.bad > 0
      ? `${outcome.bad} link(s) do not answer 200: the download is broken`
      : `all ${outcome.results.length} links answer 200`,
  );
  return lines;
}
