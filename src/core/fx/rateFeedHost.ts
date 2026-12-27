/**
 * US-A22.9: the one place that asks the federal customs office (BAZG) for its published rates. The request runs in a
 * child `node` process, like the other connections a person sets up, and is noted for the standing indicator (E07) before
 * it starts. Only the public address and a day go out: nothing from the book, no name, no token.
 */

import { spawnSync } from 'node:child_process';

import { noteConnectionUse } from '../egress/connections.js';

/** Reads one published document. Throws on any failure. Injected, so no suite reaches the network. */
export interface RateFeedPort {
  get(url: string, timeoutMs: number): string;
}

const FETCH_CHILD = `
const [url, ms] = process.argv.slice(1);
fetch(url, { headers: { accept: 'application/xml, text/xml' }, redirect: 'error', signal: AbortSignal.timeout(Number(ms)) })
  .then(async (res) => { if (!res.ok) { process.exitCode = 2; return; } process.stdout.write(await res.text()); })
  .catch(() => { process.exitCode = 3; });
`;

/** The daily document is about 15 kilobytes. */
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;

export const publishedRateFeed: RateFeedPort = {
  get(url, timeoutMs) {
    noteConnectionUse('rates', url);
    const child = spawnSync(process.execPath, ['--input-type=commonjs', '-e', FETCH_CHILD, url, String(timeoutMs)], {
      encoding: 'utf8',
      timeout: timeoutMs + 2000,
      maxBuffer: MAX_ANSWER_BYTES,
      env: proxyEnv(),
    });
    if (child.error !== undefined) throw child.error;
    if (child.status !== 0) throw new Error(child.status === 2 ? 'the address answered with an error' : 'no answer');
    return child.stdout;
  },
};

function proxyEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  // ELECTRON_RUN_AS_NODE: in the desktop app the child is Electron, and only that variable makes it run the script.
  for (const k of ['ELECTRON_RUN_AS_NODE', 'PATH', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy', 'NODE_EXTRA_CA_CERTS']) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}
