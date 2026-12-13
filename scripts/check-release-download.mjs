#!/usr/bin/env node
/**
 * Does this version's download answer? Read-only: it sends HEAD requests and changes nothing.
 *
 *   node scripts/check-release-download.mjs 1.0.0-beta.8           the GitHub release's five links
 *   node scripts/check-release-download.mjs 1.0.0-beta.8 --pages   plus the live start pages and every
 *                                                                  release link they print
 *
 * Exit 0 when every link answers 200, 1 otherwise. The pre-push gate runs the first form when a push
 * moves the website to a new version; `node ops/release.mjs verify-download` is the second form. The
 * rules live in `scripts/lib/release-download.mjs`.
 */
import { START_PAGES, checkDownload, reportLines } from './lib/release-download.mjs';

const argv = process.argv.slice(2);
const version = argv.find((a) => !a.startsWith('--'));
if (!version || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error('usage: node scripts/check-release-download.mjs <version> [--pages]');
  process.exit(2);
}

const outcome = await checkDownload({ version, pages: argv.includes('--pages') ? START_PAGES : [] });
for (const line of reportLines(version, outcome)) console.log(line);
process.exitCode = outcome.bad > 0 ? 1 : 0;
