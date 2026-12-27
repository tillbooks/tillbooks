/**
 * The tool and verb counts that stand in PLAIN TEXT, outside a FACT marker (22.12.2026).
 *
 * The README, the registry entry, the mcpb manifest and two docs pages say "N tools" (what `till mcp` lists by default)
 * and "N verbs", "all N" or "N in all" (what `call_tool` reaches). A JSON string or a page's front matter cannot carry a
 * FACT marker, so nothing set these numbers after a merge: two lanes that each added verbs left them stale, and a full
 * gate of 80 minutes ended on it. One list and one pair of patterns, read by `scripts/fix-facts.mjs` (sets the numbers)
 * and `test/web/positioning-claims.test.mjs` (asserts them), so the two cannot disagree.
 */

/** "N tools", "N MCP tools", "N everyday tools": the default list. */
export const LISTED = /\b(\d[\d']*)(?=\s+(?:everyday\s+)?(?:MCP\s+)?tools\b)/g;
/** "all N", "N in all", "N verbs": the registry. */
export const ALL = /(?<=\ball\s+)(\d[\d']*)\b|\b(\d[\d']*)(?=\s+in all\b)|\b(\d[\d']*)(?=\s+(?:MCP\s+)?verbs\b)/g;

/** Every file that states both counts in plain text. @type {readonly string[]} */
export const PLAIN_COUNT_FILES = [
  'README.md',
  'package.json',
  'server.json',
  'packaging/mcpb/manifest.json',
  'site-docs/mcp/run-inside-agent.mdx',
  'site-docs/mcp/tool-profiles.mdx',
];

/** @param {string} t */
const toNumber = (t) => Number(t.replace(/'/g, ''));
/** @param {string} text @returns {number[]} */
export const listedCounts = (text) => [...text.matchAll(LISTED)].map((m) => toNumber(m[0]));
/** @param {string} text @returns {number[]} */
export const verbCounts = (text) => [...text.matchAll(ALL)].map((m) => toNumber(m[0]));

/**
 * `text` with its counts set. Only a number that is wrong is written, so a correct one keeps its own spelling (1'226).
 * @param {string} text @param {{ verbs: number, listed: number }} counts
 */
export function setPlainCounts(text, { verbs, listed }) {
  const set = (/** @type {number} */ n) => (/** @type {string} */ was) => (toNumber(was) === n ? was : String(n));
  return text.replace(ALL, set(verbs)).replace(LISTED, set(listed));
}
