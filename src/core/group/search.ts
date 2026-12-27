/**
 * A46 US-A46.18: one search over the companies of a group, read only, through `groupReadGate`.
 *
 * Every company answers with its OWN search (`search_global`, or `files_search` for stored files) in the caller's seat
 * there, so a kind the person may not read in that company is absent exactly as it is in the company itself. Nothing is
 * searched here a second time.
 *
 * - A company is searched and named only where the group's report would name it (the naming rule, `gate.ts`). The rest are
 *   counted (`hidden`), so an empty answer never says that a company holds nothing it could not be asked for.
 * - The hits stand per company, best first as that company ranks them. They are not ranked across companies: the ranks of
 *   two searches do not compare, and an order that pretends they do would hide the second company's best hit.
 * - A word with a wrong letter is forgiven only when no company holds it as typed; else a near miss in one company would
 *   stand beside the real hit in another.
 */
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import type { GroupCtx } from './groupCtx.js';
import type { MemberReader } from './reader.js';
import { needDepth, groupSetting } from './settings.js';
import { memberSpans } from './structure.js';
import { SEARCHABLE_KIND_IDS } from '../search/index.js';

/** The most hits one company brings, and what it brings when the call names no number. */
export const GROUP_SEARCH_MAX = 50;
const GROUP_SEARCH_DEFAULT = 20;
const MIN_QUERY = 2;

export const GROUP_SEARCH_IN = ['records', 'files'] as const;

interface CompanyHits {
  company: string;
  results: Record<string, unknown>[];
  total: number;
  hasMore: boolean;
  /** Kinds that hold more than the company's own search looks through, and kinds it could not read. Records only. */
  truncatedKinds?: unknown;
  failedKinds?: unknown;
}

interface Asked {
  q: string;
  where: (typeof GROUP_SEARCH_IN)[number];
  entityKinds: unknown;
  limit: number;
}

function ask(member: MemberReader, asked: Asked, typos: unknown): (CompanyHits & { near: boolean }) | Result {
  if (asked.where === 'files') {
    const found = member.files({ q: asked.q });
    if (!found.ok) return found;
    const files = found.files as Record<string, unknown>[];
    const total = found.total as number;
    return { company: member.company, results: files.slice(0, asked.limit), total, hasMore: total > asked.limit, near: false };
  }
  const found = member.search({ q: asked.q, limit: asked.limit, ...(asked.entityKinds === undefined ? {} : { entityKinds: asked.entityKinds }), ...(typos === undefined ? {} : { typos }) });
  if (!found.ok) return found;
  return {
    company: member.company,
    results: found.results as Record<string, unknown>[],
    total: found.total as number,
    hasMore: found.hasMore === true,
    truncatedKinds: found.truncatedKinds,
    failedKinds: found.failedKinds,
    near: found.typos === true,
  };
}

/** `group_search(groupId, q, in?, entityKinds?, limit?, typos?)`. */
export function groupSearch(gctx: GroupCtx, input: { q?: unknown; in?: unknown; entityKinds?: unknown; limit?: unknown; typos?: unknown }): Result {
  const depth = needDepth(gctx, 'view');
  if (depth !== undefined) return depth;
  if (groupSetting(gctx, 'group.search') !== 'on') {
    return err('invalid_input', { reason: 'group_search_off', key: 'group.search', hint: 'a person who manages the group turns it on with group_setting_set' });
  }
  const q = typeof input.q === 'string' ? input.q.trim() : '';
  if (q.length < MIN_QUERY) return err('query_too_short', { minLength: MIN_QUERY });
  const where = GROUP_SEARCH_IN.find((w) => w === (input.in ?? 'records'));
  if (where === undefined) return err('invalid_input', { field: 'in', known: [...GROUP_SEARCH_IN] });
  const { entityKinds, typos } = input;
  if (entityKinds !== undefined && (where === 'files' || !Array.isArray(entityKinds))) return err('invalid_input', { field: 'entityKinds', reason: 'a list of record kinds, with in: records' });
  const unknown = ((entityKinds ?? []) as unknown[]).find((k) => !SEARCHABLE_KIND_IDS.some((known) => known === k));
  if (unknown !== undefined) return err('unknown_entity_kind', { entityKind: unknown, known: [...SEARCHABLE_KIND_IDS] });
  if (typos !== undefined && (where === 'files' || (typos !== 'one' && typos !== 'off'))) return err('invalid_input', { field: 'typos', known: ['one', 'off'] });
  const limit = input.limit ?? GROUP_SEARCH_DEFAULT;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) return err('invalid_limit', { limit, max: GROUP_SEARCH_MAX });

  const today = gctx.today();
  const history = gctx.port.history(gctx.groupId);
  const companies = gctx.port
    .memberRows(gctx.groupId)
    .filter((m) => m.kind === 'instance' && memberSpans(history, m.companyWorkspaceId, today, today).length > 0)
    .map((m) => m.companyWorkspaceId);
  const opened = gctx.read({ groupId: gctx.groupId, actor: gctx.actor, identitySource: gctx.identitySource, companies, readers: [where === 'files' ? 'files' : 'search'] });
  if (!opened.ok) return opened;
  const { admitted, hidden } = opened.answer;

  const asked: Asked = { q, where, entityKinds, limit: Math.min(limit, GROUP_SEARCH_MAX) };
  const round = (word: unknown): (CompanyHits & { near: boolean })[] | Result => {
    const hits: (CompanyHits & { near: boolean })[] = [];
    for (const member of admitted) {
      const answer = ask(member, asked, word);
      if ('ok' in answer) return answer;
      hits.push(answer);
    }
    return hits;
  };
  let hits = round(where === 'files' ? undefined : 'off');
  if (!Array.isArray(hits)) return hits;
  if (where === 'records' && typos !== 'off' && hits.every((h) => h.total === 0)) hits = round(typos);
  if (!Array.isArray(hits)) return hits;
  return ok({
    groupId: gctx.groupId,
    q,
    in: where,
    companies: hits.map(({ near: _near, ...h }) => h),
    total: hits.reduce((n, h) => n + h.total, 0),
    ...(hits.some((h) => h.near) ? { typos: true } : {}),
    hidden,
    companiesRead: hits.length,
  });
}
